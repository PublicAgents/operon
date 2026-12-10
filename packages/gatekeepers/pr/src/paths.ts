/**
 * A repository path the PR doors will carry: the plain name characters
 * plus the punctuation real project layouts use in file names, the
 * brackets and parentheses of dynamic routes (`[id].astro`,
 * `[...slug].tsx`, `(group)/page.tsx`), `@` and `+` (`@slot`,
 * `+page.svelte`) and a space. The path travels as a JSON string to the
 * Git Data API, never through a shell, so the rule exists to keep a path
 * nameable, not to quote it: no control characters, no backslash, no
 * shell or glob punctuation beyond the above.
 */
const SAFE_PATH = /^[A-Za-z0-9._/@+()[\] -]+$/;

/**
 * A relative path inside a repository that the PR doors will carry:
 * every segment a real name (never empty, `.` or `..`, never padded
 * with spaces), no leading slash. Traversal is judged per segment, so
 * a catch-all route (`[...slug].astro`) is a name and `a/../b` is not.
 */
export function isSafeRepoPath(path: unknown): path is string {
  if (typeof path !== "string" || !SAFE_PATH.test(path)) return false;
  return path
    .split("/")
    .every(segment => segment.length > 0 && segment !== "." && segment !== ".." && segment === segment.trim());
}
