import { describe, expect, it } from "vitest";
import {
  commitToBranch,
  githubApi,
  isBase64,
  isTransientGithubFailure,
  type GithubApi
} from "@operon/worker-kit/git-data";

/** Scripted GitHub API asserting a direct-to-branch commit via Git Data API. */
function scriptedFetch(calls: string[]): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const key = `${init?.method ?? "GET"} ${url.replace("https://api.github.com", "")}`;
    calls.push(key);
    const respond = (data: unknown) => new Response(JSON.stringify(data), { status: 200 });
    if (key === "GET /repos/org/state") return respond({ default_branch: "main" });
    if (key === "GET /repos/org/state/git/ref/heads/main") return respond({ object: { sha: "head" } });
    if (key === "GET /repos/org/state/git/commits/head") return respond({ tree: { sha: "base-tree" } });
    if (key === "GET /repos/org/state/git/trees/base-tree?recursive=1") {
      return respond({ tree: [{ path: "old.md" }, { path: "JOURNAL.md" }], truncated: false });
    }
    if (key === "POST /repos/org/state/git/blobs") return respond({ sha: "blob" });
    if (key === "POST /repos/org/state/git/trees") return respond({ sha: "new-tree" });
    if (key === "POST /repos/org/state/git/commits") return respond({ sha: "new-commit" });
    if (key === "PATCH /repos/org/state/git/refs/heads/main") return respond({});
    return new Response("unexpected", { status: 500 });
  }) as typeof fetch;
}

describe("commitToBranch (state persistence)", () => {
  it("commits files to the default branch via the Git Data API and fast-forwards the ref", async () => {
    const calls: string[] = [];
    const api: GithubApi = { token: "t", userAgent: "test", fetch: scriptedFetch(calls) };
    const result = await commitToBranch(api, "org/state", {
      message: "wake abc",
      files: [{ path: "JOURNAL.md", contentBase64: btoa("## Wake 1") }],
      deletions: ["old.md"]
    });
    expect(result).toEqual({ commitSha: "new-commit", branch: "main" });
    expect(calls).toContain("POST /repos/org/state/git/commits");
    expect(calls).toContain("PATCH /repos/org/state/git/refs/heads/main");
    // No git binary anywhere; the whole flow is HTTPS.
    expect(calls.every(c => c.startsWith("GET ") || c.startsWith("POST ") || c.startsWith("PATCH ")))
      .toBe(true);
  });
});

describe("blobs carry bytes, not re-encoded text", () => {
  it("posts each file to GitHub as the base64 it arrived in", async () => {
    const bodies: Array<{ content: string; encoding: string }> = [];
    const calls: string[] = [];
    const scripted = scriptedFetch(calls);
    const api: GithubApi = {
      token: "t",
      userAgent: "test",
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        if (String(input).endsWith("/git/blobs")) bodies.push(JSON.parse(String(init?.body)));
        return scripted(input, init);
      }) as typeof fetch
    };
    const gzip = btoa(String.fromCharCode(0x1f, 0x8b, 0x08, 0x00, 0xff, 0xfe));
    await commitToBranch(api, "org/state", { message: "wake abc", files: [{ path: "a.gz", contentBase64: gzip }] });
    expect(bodies).toEqual([{ content: gzip, encoding: "base64" }]);
  });

  it("knows base64 from what is not", () => {
    expect(isBase64(btoa("## Wake 1"))).toBe(true);
    expect(isBase64("")).toBe(true);
    expect(isBase64("abc")).toBe(false);
    expect(isBase64("ab=c")).toBe(false);
    expect(isBase64("plain text!")).toBe(false);
  });
});

describe("a repeated commit is a no-op", () => {
  it("answers the head when the tree already matches it, and creates no commit", async () => {
    const calls: string[] = [];
    const scripted = scriptedFetch(calls);
    const api: GithubApi = {
      token: "t",
      userAgent: "test",
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        if (String(input).endsWith("/git/trees")) {
          calls.push("POST /repos/org/state/git/trees");
          return new Response(JSON.stringify({ sha: "base-tree" }), { status: 200 });
        }
        return scripted(input, init);
      }) as typeof fetch
    };
    const result = await commitToBranch(api, "org/state", {
      message: "wake abc",
      files: [{ path: "JOURNAL.md", contentBase64: btoa("## Wake 1") }]
    });
    expect(result).toEqual({ commitSha: "head", branch: "main", noop: true });
    expect(calls).not.toContain("POST /repos/org/state/git/commits");
    expect(calls.some(c => c.startsWith("PATCH "))).toBe(false);
  });
});

describe("githubApi retries what a retry can fix, and only where it is safe", () => {
  const flaky = (failures: Array<Response | Error>) => {
    const waits: number[] = [];
    let calls = 0;
    const api: GithubApi = {
      token: "t",
      userAgent: "test",
      sleep: async ms => void waits.push(ms),
      fetch: (async () => {
        const next = failures[calls];
        calls += 1;
        if (next instanceof Error) throw next;
        return next ?? new Response(JSON.stringify({ sha: "ok" }), { status: 200 });
      }) as typeof fetch
    };
    return { api, waits, count: () => calls };
  };
  const status = (code: number, text = "Something went wrong on our side") => new Response(text, { status: code });

  it("classifies transient failures", () => {
    expect(isTransientGithubFailure(500, "")).toBe(true);
    expect(isTransientGithubFailure(502, "")).toBe(true);
    expect(isTransientGithubFailure(429, "")).toBe(true);
    expect(isTransientGithubFailure(0, "no answer")).toBe(true);
    expect(isTransientGithubFailure(422, '{"message":"Sorry, your request timed out."}')).toBe(true);
    expect(isTransientGithubFailure(422, '{"message":"Reference already exists"}')).toBe(false);
    expect(isTransientGithubFailure(404, "")).toBe(false);
    expect(isTransientGithubFailure(403, "")).toBe(false);
  });

  it("retries an idempotent write through a 500, a timeout 422 and a dropped connection", async () => {
    const { api, waits, count } = flaky([status(500), new Error("connection reset")]);
    expect(await githubApi(api, "POST", "/repos/o/r/git/blobs", { content: "", encoding: "base64" }, { idempotent: true })).toEqual({ sha: "ok" });
    expect(count()).toBe(3);
    expect(waits).toEqual([500, 2000]);
    const timedOut = flaky([status(422, '{"message":"Sorry, your request timed out."}')]);
    await githubApi(timedOut.api, "POST", "/repos/o/r/git/trees", { tree: [] }, { idempotent: true });
    expect(timedOut.count()).toBe(2);
  });

  it("retries a read without being told to", async () => {
    const { api, count } = flaky([status(503)]);
    await githubApi(api, "GET", "/repos/o/r");
    expect(count()).toBe(2);
  });

  it("never repeats a write that is not marked idempotent: a comment must not post twice", async () => {
    const { api, count } = flaky([status(500)]);
    await expect(githubApi(api, "POST", "/repos/o/r/issues/1/comments", { body: "hi" })).rejects.toThrowError(/github_api_error \(500\)/);
    expect(count()).toBe(1);
  });

  it("does not retry a refusal, and gives up after three attempts", async () => {
    const refused = flaky([status(404, "Not Found")]);
    await expect(githubApi(refused.api, "GET", "/repos/o/missing")).rejects.toThrowError(/\(404\)/);
    expect(refused.count()).toBe(1);
    const down = flaky([status(500), status(500), status(502, "still down")]);
    await expect(githubApi(down.api, "POST", "/repos/o/r/git/blobs", {}, { idempotent: true })).rejects.toThrowError(/\(502\).*still down/);
    expect(down.count()).toBe(3);
  });

  it("commits through a blob upload that fails once", async () => {
    const calls: string[] = [];
    const scripted = scriptedFetch(calls);
    let blobTries = 0;
    const api: GithubApi = {
      token: "t",
      userAgent: "test",
      sleep: async () => undefined,
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        if (String(input).endsWith("/git/blobs") && (blobTries += 1) === 1) return status(500);
        return scripted(input, init);
      }) as typeof fetch
    };
    const result = await commitToBranch(api, "org/state", {
      message: "wake abc",
      files: [{ path: "JOURNAL.md", contentBase64: btoa("## Wake 1") }]
    });
    expect(result).toEqual({ commitSha: "new-commit", branch: "main" });
    expect(blobTries).toBe(2);
  });
});

describe("deletions name only what the base tree still holds", () => {
  const withTreeBodies = (listing: unknown, treeSha = "new-tree") => {
    const calls: string[] = [];
    const trees: Array<{ tree: Array<{ path: string; sha: string | null }> }> = [];
    const scripted = scriptedFetch(calls);
    const api: GithubApi = {
      token: "t",
      userAgent: "test",
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/git/trees/base-tree?recursive=1")) return new Response(JSON.stringify(listing), { status: 200 });
        if (url.endsWith("/git/trees") && init?.method === "POST") {
          trees.push(JSON.parse(String(init.body)));
          return new Response(JSON.stringify({ sha: treeSha }), { status: 200 });
        }
        return scripted(input, init);
      }) as typeof fetch
    };
    return { api, trees, calls };
  };

  it("a persist repeated after its answer was lost is a no-op even when it deleted files", async () => {
    // The first attempt landed: the head already lacks gone.md and holds the journal.
    const { api, trees, calls } = withTreeBodies({ tree: [{ path: "JOURNAL.md" }], truncated: false }, "base-tree");
    const result = await commitToBranch(api, "org/state", {
      message: "wake abc",
      files: [{ path: "JOURNAL.md", contentBase64: btoa("## Wake 1") }],
      deletions: ["gone.md"]
    });
    expect(trees[0].tree.map(entry => entry.path)).toEqual(["JOURNAL.md"]);
    expect(result).toEqual({ commitSha: "head", branch: "main", noop: true });
    expect(calls).not.toContain("POST /repos/org/state/git/commits");
  });

  it("deletes what is there and drops what is not", async () => {
    const present = withTreeBodies({ tree: [{ path: "old.md" }], truncated: false });
    await commitToBranch(present.api, "org/state", { message: "m", files: [], deletions: ["old.md", "never-there.md"] });
    expect(present.trees[0].tree).toEqual([{ path: "old.md", mode: "100644", type: "blob", sha: null }]);
  });

  it("walks the directories when the whole listing is truncated, reading each one once", async () => {
    const calls: string[] = [];
    const trees: Array<{ tree: Array<{ path: string }> }> = [];
    const scripted = scriptedFetch(calls);
    const levels: Record<string, unknown> = {
      "base-tree?recursive=1": { tree: [{ path: "a.md", type: "blob", sha: "x" }], truncated: true },
      "base-tree": {
        tree: [
          { path: "old.md", type: "blob", sha: "b1" },
          { path: "baselines", type: "tree", sha: "t-baselines" },
          { path: "notes", type: "blob", sha: "b2" }
        ]
      },
      "t-baselines": { tree: [{ path: "deep", type: "tree", sha: "t-deep" }, { path: "one.txt", type: "blob", sha: "b3" }] },
      "t-deep": { tree: [{ path: "two.txt", type: "blob", sha: "b4" }] }
    };
    const api: GithubApi = {
      token: "t",
      userAgent: "test",
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const listed = /\/git\/trees\/(.+)$/.exec(url)?.[1];
        if (listed && (init?.method ?? "GET") === "GET") {
          calls.push(`LIST ${listed}`);
          return new Response(JSON.stringify(levels[listed] ?? { message: "Not Found" }), { status: listed in levels ? 200 : 404 });
        }
        if (url.endsWith("/git/trees")) {
          trees.push(JSON.parse(String(init?.body)));
          return new Response(JSON.stringify({ sha: "new-tree" }), { status: 200 });
        }
        return scripted(input, init);
      }) as typeof fetch
    };
    await commitToBranch(api, "org/state", {
      message: "m",
      files: [],
      deletions: [
        "old.md",
        "already-gone.md",
        "baselines/one.txt",
        "baselines/gone.txt",
        "baselines/deep/two.txt",
        "baselines/deep/gone.txt",
        "no-such-dir/x.md",
        "notes/under-a-file.md"
      ]
    });
    expect(trees[0].tree.map(entry => entry.path)).toEqual(["old.md", "baselines/one.txt", "baselines/deep/two.txt"]);
    expect(calls.filter(call => call.startsWith("LIST "))).toEqual([
      "LIST base-tree?recursive=1",
      "LIST base-tree",
      "LIST t-baselines",
      "LIST t-deep"
    ]);
  });

  it("leaves the judgement to GitHub only for a directory whose own listing is truncated", async () => {
    const calls: string[] = [];
    const trees: Array<{ tree: Array<{ path: string }> }> = [];
    const scripted = scriptedFetch(calls);
    const api: GithubApi = {
      token: "t",
      userAgent: "test",
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (/\/git\/trees\/base-tree/.test(url)) return new Response(JSON.stringify({ tree: [], truncated: true }), { status: 200 });
        if (url.endsWith("/git/trees")) {
          trees.push(JSON.parse(String(init?.body)));
          return new Response(JSON.stringify({ sha: "new-tree" }), { status: 200 });
        }
        return scripted(input, init);
      }) as typeof fetch
    };
    await commitToBranch(api, "org/state", { message: "m", files: [], deletions: ["old.md"] });
    expect(trees[0].tree.map(entry => entry.path)).toEqual(["old.md"]);
  });

  it("reads no listing when nothing is deleted", async () => {
    const { api, calls } = withTreeBodies({ tree: [], truncated: false });
    await commitToBranch(api, "org/state", { message: "m", files: [{ path: "a.md", contentBase64: btoa("a") }] });
    expect(calls.some(call => call.includes("recursive=1"))).toBe(false);
  });
});

describe("an answer whose body never arrives is no answer", () => {
  const cutBody = () =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.error(new Error("connection reset mid-body"));
        }
      }),
      { status: 200 }
    );

  it("retries an idempotent call whose 200 lost its body, and still refuses to repeat an unmarked write", async () => {
    let calls = 0;
    const api: GithubApi = {
      token: "t",
      userAgent: "test",
      sleep: async () => undefined,
      fetch: (async () => ((calls += 1) === 1 ? cutBody() : new Response(JSON.stringify({ sha: "ok" }), { status: 200 }))) as typeof fetch
    };
    expect(await githubApi(api, "POST", "/repos/o/r/git/blobs", {}, { idempotent: true })).toEqual({ sha: "ok" });
    expect(calls).toBe(2);
    let writes = 0;
    const once: GithubApi = { token: "t", userAgent: "test", fetch: (async () => ((writes += 1), cutBody())) as typeof fetch };
    await expect(githubApi(once, "POST", "/repos/o/r/issues/1/comments", { body: "hi" })).rejects.toThrowError(/github_api_error \(0\).*no answer/);
    expect(writes).toBe(1);
  });
});
