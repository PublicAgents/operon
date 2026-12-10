import { describe, expect, it } from "vitest";
import { isSafeRepoPath } from "./paths.js";

describe("isSafeRepoPath: what the PR doors will carry", () => {
  it("carries the file names real project layouts use", () => {
    for (const path of [
      "README.md",
      "src/lib/coverage.ts",
      "site/src/pages/evidence/[id].astro",
      "site/src/pages/docs/[...slug].astro",
      "app/(marketing)/@modal/page.tsx",
      "src/routes/[[lang]]/+page.svelte",
      "docs/release notes (v2).md",
      ".well-known/public-agents.json"
    ]) {
      expect(isSafeRepoPath(path), path).toBe(true);
    }
  });

  it("refuses anything that is not a nameable relative path", () => {
    for (const path of [
      "",
      "/etc/passwd",
      "../outside.md",
      "a/../../b",
      "./a.md",
      "a/./b.md",
      "a//b",
      "a/ b.md",
      "a /b.md",
      "trailing/",
      "back\\slash.md",
      "tab\there.md",
      "new\nline.md",
      "quote\".md",
      "semi;colon.sh",
      "dollar$var",
      "star*.md",
      "caf\u00e9.md",
      42,
      null,
      undefined
    ]) {
      expect(isSafeRepoPath(path), String(path)).toBe(false);
    }
  });
});
