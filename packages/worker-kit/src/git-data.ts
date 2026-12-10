/**
 * Commit and pull-request creation through the GitHub Git Data API only:
 * no git binary, no local checkout, no repo config to execute. Both the
 * github Gatekeeper (state persistence) and the PR Gatekeeper (fork PRs)
 * build on this. The caller supplies an authenticated fetch (App
 * installation token or PAT); the credential never leaves the Worker.
 */

export interface GitFile {
  path: string;
  /** The file's exact bytes, base64-encoded. Any encoding, binary included. */
  contentBase64: string;
}

export interface GithubApi {
  token: string;
  fetch?: typeof fetch;
  userAgent: string;
  /** Test seam for the retry waits; default: a real timer. */
  sleep?: (ms: number) => Promise<void>;
}

/** Standard base64 with padding: what a blob's content must be. */
export function isBase64(value: string): boolean {
  return value.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(value);
}

export class GitDataError extends Error {
  constructor(
    readonly status: number,
    detail: string
  ) {
    super(`github_api_error (${status}): ${detail}`);
    this.name = "GitDataError";
  }
}

/** Waits before the second and third attempt of a retried call. */
export const GITHUB_RETRY_DELAYS_MS = [500, 2_000];

/**
 * A failure another attempt can fix: GitHub's 5xx, a rate-limit 429, the
 * 422 it answers when its own backend timed out building a large tree
 * ("Sorry, your request timed out"), or no answer at all (status 0).
 */
export function isTransientGithubFailure(status: number, body: string): boolean {
  if (status === 0 || status >= 500 || status === 429) return true;
  return status === 422 && /request timed out/i.test(body);
}

export interface GithubCallOptions {
  /**
   * The call may be repeated without a second effect: a blob, tree or
   * commit is addressed by its content, a ref update names its target.
   * Only such calls (and every GET) are retried on a transient failure.
   * A comment, an issue or a pull request must never set this: a retry
   * after a lost answer would create it twice.
   */
  idempotent?: boolean;
}

export async function githubApi(
  api: GithubApi,
  method: string,
  path: string,
  body?: unknown,
  options: GithubCallOptions = {}
): Promise<unknown> {
  const doFetch = api.fetch ?? fetch;
  const sleep = api.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const mayRetry = method === "GET" || options.idempotent === true;
  for (let attempt = 0; ; attempt += 1) {
    let status: number;
    let text: string;
    try {
      const response = await doFetch(`https://api.github.com${path}`, {
        method,
        headers: {
          authorization: `Bearer ${api.token}`,
          accept: "application/vnd.github+json",
          "user-agent": api.userAgent,
          "x-github-api-version": "2022-11-28",
          ...(body ? { "content-type": "application/json" } : {})
        },
        ...(body ? { body: JSON.stringify(body) } : {})
      });
      // The status counts only once the whole answer is in hand: headers
      // that arrive before the body is lost are still no answer.
      const answer = await response.text();
      if (response.ok) return answer.length ? JSON.parse(answer) : {};
      status = response.status;
      text = answer;
    } catch (error) {
      status = 0;
      text = `no answer: ${String(error instanceof Error ? error.message : error)}`;
    }
    const delay = GITHUB_RETRY_DELAYS_MS[attempt];
    if (!mayRetry || delay === undefined || !isTransientGithubFailure(status, text)) {
      throw new GitDataError(status, `${method} ${path}: ${text.slice(0, 300)}`);
    }
    await sleep(delay);
  }
}

/** Create blobs for each file and a tree overlaying them on a base tree. */
/** A submodule pointer: a gitlink tree entry advancing path to sha. */
export interface GitLink {
  path: string;
  sha: string;
}

interface TreeListing {
  tree?: Array<{ path: string; type: string; sha: string }>;
  truncated?: boolean;
}

/**
 * The paths among `paths` that the tree holds. One recursive listing
 * answers for an ordinary repository. GitHub truncates that listing for
 * a very large one, and a truncated listing cannot prove a path absent,
 * so then each path is resolved by walking its directories one level at
 * a time (a single level is listed whole), every directory read once.
 */
async function presentIn(api: GithubApi, ownerRepo: string, treeSha: string, paths: string[]): Promise<string[]> {
  if (paths.length === 0) return [];
  const list = (sha: string, recursive: boolean) =>
    githubApi(api, "GET", `/repos/${ownerRepo}/git/trees/${sha}${recursive ? "?recursive=1" : ""}`) as Promise<TreeListing>;
  const whole = await list(treeSha, true);
  if (!whole.truncated && Array.isArray(whole.tree)) {
    const held = new Set(whole.tree.map(entry => entry.path));
    return paths.filter(path => held.has(path));
  }

  // Directory path ("" is the root) to its entries by name; null when
  // the directory does not exist, undefined when its own listing could
  // not be read whole (then GitHub is left to judge the path).
  const levels = new Map<string, Promise<Map<string, { type: string; sha: string }> | null | undefined>>();
  const level = (dir: string): Promise<Map<string, { type: string; sha: string }> | null | undefined> => {
    const known = levels.get(dir);
    if (known) return known;
    const reading = (async () => {
      let sha = treeSha;
      if (dir !== "") {
        const cut = dir.lastIndexOf("/");
        const parent = await level(cut === -1 ? "" : dir.slice(0, cut));
        if (!parent) return parent;
        const entry = parent.get(cut === -1 ? dir : dir.slice(cut + 1));
        if (!entry || entry.type !== "tree") return null;
        sha = entry.sha;
      }
      const listing = await list(sha, false);
      if (listing.truncated || !Array.isArray(listing.tree)) return undefined;
      return new Map(listing.tree.map(entry => [entry.path, { type: entry.type, sha: entry.sha }]));
    })();
    levels.set(dir, reading);
    return reading;
  };
  const present: string[] = [];
  for (const path of paths) {
    const cut = path.lastIndexOf("/");
    const entries = await level(cut === -1 ? "" : path.slice(0, cut));
    if (entries === undefined || entries?.has(cut === -1 ? path : path.slice(cut + 1))) present.push(path);
  }
  return present;
}

export async function buildTree(
  api: GithubApi,
  ownerRepo: string,
  baseTreeSha: string,
  files: GitFile[],
  deletions: string[] = [],
  gitlinks: GitLink[] = []
): Promise<string> {
  const tree: Array<Record<string, unknown>> = [];
  for (const file of files) {
    // The bytes go to GitHub as they came: base64 in, base64 on. Decoding
    // them to text here rewrote every file that was not valid UTF-8 (a
    // gzip, an image) into replacement characters.
    const blob = (await githubApi(
      api,
      "POST",
      `/repos/${ownerRepo}/git/blobs`,
      { content: file.contentBase64, encoding: "base64" },
      { idempotent: true }
    )) as { sha: string };
    tree.push({ path: file.path, mode: "100644", type: "blob", sha: blob.sha });
  }
  // A submodule bump is a commit-typed entry (gitlink): no blob exists;
  // the sha references a commit in the submodule's own repository.
  for (const link of gitlinks) {
    tree.push({ path: link.path, mode: "160000", type: "commit", sha: link.sha });
  }
  // A tree entry with sha:null deletes that path relative to base_tree.
  // GitHub refuses the whole tree when such a path is not in the base, so
  // only paths the base still holds are named: a persist repeated after
  // its first answer was lost finds its deletions already made.
  for (const path of await presentIn(api, ownerRepo, baseTreeSha, deletions)) {
    tree.push({ path, mode: "100644", type: "blob", sha: null });
  }
  const created = (await githubApi(
    api,
    "POST",
    `/repos/${ownerRepo}/git/trees`,
    { base_tree: baseTreeSha, tree },
    { idempotent: true }
  )) as { sha: string };
  return created.sha;
}

export interface CommitResult {
  commitSha: string;
  branch: string;
  /** True when the tree already matched the branch head: nothing was committed. */
  noop?: true;
}

/**
 * Commit files directly to a branch of a repo (fast-forward update of the
 * ref). Used for state persistence: the Gatekeeper is the only writer of
 * an agent's state branch, and wakes are serialized per agent, so a plain
 * ref update is safe.
 */
export async function commitToBranch(
  api: GithubApi,
  ownerRepo: string,
  opts: { branch?: string; message: string; files: GitFile[]; deletions?: string[] }
): Promise<CommitResult> {
  const repo = (await githubApi(api, "GET", `/repos/${ownerRepo}`)) as { default_branch: string };
  const branch = opts.branch ?? repo.default_branch;
  const ref = (await githubApi(api, "GET", `/repos/${ownerRepo}/git/ref/heads/${branch}`)) as {
    object: { sha: string };
  };
  const headSha = ref.object.sha;
  const headCommit = (await githubApi(api, "GET", `/repos/${ownerRepo}/git/commits/${headSha}`)) as {
    tree: { sha: string };
  };
  const treeSha = await buildTree(api, ownerRepo, headCommit.tree.sha, opts.files, opts.deletions ?? []);
  // The same tree as the head: these changes are already on the branch
  // (a caller repeating a commit whose answer it never received). An
  // empty commit would only add noise, so the head is the answer.
  if (treeSha === headCommit.tree.sha) return { commitSha: headSha, branch, noop: true };
  const commit = (await githubApi(
    api,
    "POST",
    `/repos/${ownerRepo}/git/commits`,
    { message: opts.message, tree: treeSha, parents: [headSha] },
    { idempotent: true }
  )) as { sha: string };
  await githubApi(
    api,
    "PATCH",
    `/repos/${ownerRepo}/git/refs/heads/${branch}`,
    { sha: commit.sha, force: false },
    { idempotent: true }
  );
  return { commitSha: commit.sha, branch };
}
