import { describe, expect, it } from "vitest";
import { CommandError, headAndTail, runCapture, runCaptureBytes } from "./exec.js";

describe("a failed command's words", () => {
  it("keeps the head and the tail of a long output: the error line comes last", () => {
    const banner = "OpenAI Codex v0.153.0\n" + "warning: something long and repeated\n".repeat(40);
    const text = banner + "ERROR: stream error: unexpected status 401 Unauthorized";
    const shown = headAndTail(text);
    expect(shown).toContain("OpenAI Codex v0.153.0");
    expect(shown).toContain("chars elided");
    expect(shown).toContain("unexpected status 401 Unauthorized");
    expect(headAndTail("short")).toBe("short");
    const error = new CommandError("codex", 1, text);
    expect(error.message).toContain("unexpected status 401 Unauthorized");
    expect(error.message).toMatch(/^command_failed: codex exited 1: /);
  });
});

describe("captured output is decoded once, never chunk by chunk", () => {
  // An em dash (E2 80 94) laid across every 16 KiB and 64 KiB boundary:
  // a per-chunk decode turns each into three U+FFFD, whatever size the
  // pipe happens to deliver its chunks in.
  const script = `
    const out = Buffer.alloc(200_000, 0x61);
    for (let at = 16384; at < out.length; at += 16384) Buffer.from("\u2014").copy(out, at - 1);
    process.stdout.write(out);
  `;

  it("keeps a multi-byte character that straddles a pipe chunk boundary", async () => {
    const { stdout } = await runCapture(process.execPath, ["-e", script]);
    expect(stdout).not.toContain("\uFFFD");
    expect(stdout.split("\u2014").length - 1).toBe(12);
    expect(Buffer.byteLength(stdout, "utf8")).toBe(200_000);
  });

  it("returns binary output byte for byte", async () => {
    const binary = "process.stdout.write(Buffer.from(Array.from({ length: 70000 }, (_, i) => (i * 7 + 3) % 256)))";
    const { stdout } = await runCaptureBytes(process.execPath, ["-e", binary]);
    expect(stdout.byteLength).toBe(70_000);
    expect([...stdout.subarray(0, 4)]).toEqual([3, 10, 17, 24]);
    expect(stdout[69_999]).toBe((69_999 * 7 + 3) % 256);
  });

  it("still reports a failed command with both streams", async () => {
    await expect(
      runCaptureBytes(process.execPath, ["-e", "console.log('said'); console.error('why'); process.exit(3)"])
    ).rejects.toMatchObject({ name: "CommandError", exitCode: 3, stderr: "why\n", stdout: "said\n" });
  });
});
