import { runCapture, runCaptureBytes } from "./exec.js";
import type { ChangedFile } from "./presleep.js";

/**
 * Determine what the wake changed, reading exactly what a commit would
 * publish. Stage everything, then read the staged set from git's own
 * NUL-separated path list (correct for renames and special characters),
 * reading each blob in full from the INDEX (`git show :<path>`), not the
 * working tree, so symlinks are scanned as their target-string blob and
 * nothing is a truncated proxy. Each blob is kept as its exact BYTES for
 * the commit beside a UTF-8 reading for the scanners: what is persisted
 * is what the index holds, whatever its encoding.
 *
 * Rename detection is off (`--no-renames`). With it on, a file deleted
 * in the same wake that adds a similar one is reported as that file's
 * rename, not as a deletion, the old path never reaches `deleted`, and
 * the Gatekeeper's overlay commit keeps it: an archive that folds six
 * baselines into one brought some of the six back every wake.
 *
 * Runs as the MIND uid, unprivileged and unauthenticated: a mind-planted
 * clean filter or hook triggered by `git add`/`git show` executes as the
 * mind itself, which is no escalation, so no hardened-flag gymnastics or
 * root git are needed here.
 */

const MAX_SCANNED_FILE_BYTES = 4 * 1024 * 1024;

export interface StagedChanges {
  /** Added or modified files, with their full content for scanning + commit. */
  changed: ChangedFile[];
  /** Paths deleted this wake. */
  deleted: string[];
}

export interface StageOptions {
  env?: Record<string, string>;
  uid?: number;
  gid?: number;
  /**
   * The commit the wake STARTED from. Diffing the staged index against
   * this, not HEAD, keeps a mind's own local `git commit` from hiding
   * its work: with a HEAD diff a self-committed wake stages nothing,
   * presleep sees an untouched journal, and "nothing to persist"
   * silently discards the wake (wakes 23 and 24 died exactly there).
   */
  baseSha?: string;
}

function splitZ(output: string): string[] {
  return output.split("\0").filter(entry => entry.length > 0);
}

export async function stageAndCollect(
  dir: string,
  options: StageOptions = {}
): Promise<StagedChanges> {
  const run = (args: string[]) =>
    runCapture("git", args, { cwd: dir, env: options.env, uid: options.uid, gid: options.gid });
  const git = async (args: string[]) => (await run(args)).stdout;

  await git(["add", "-A"]);
  const base = options.baseSha ?? "HEAD";
  const staged = splitZ(await git(["diff", "--cached", "--no-renames", "--name-only", "-z", base]));
  const deleted = new Set(
    splitZ(await git(["diff", "--cached", "--no-renames", "--name-only", "--diff-filter=D", "-z", base]))
  );

  const changed: ChangedFile[] = [];
  for (const path of staged) {
    if (deleted.has(path)) continue;
    try {
      const bytes = (
        await runCaptureBytes("git", ["show", `:${path}`], {
          cwd: dir,
          env: options.env,
          uid: options.uid,
          gid: options.gid
        })
      ).stdout;
      if (bytes.byteLength > MAX_SCANNED_FILE_BYTES) changed.push({ path, content: null });
      else changed.push({ path, content: bytes.toString("utf8"), bytes });
    } catch {
      changed.push({ path, content: null });
    }
  }
  return { changed, deleted: [...deleted] };
}
