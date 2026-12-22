import { describe, expect, it } from "vitest";
import { cloneWithRetry, CLONE_RETRY_DELAYS_MS, isTransientCloneFailure } from "./clone.js";
import { CommandError } from "./exec.js";

const gitError = (last: string, exitCode: number | null = 128) =>
  new CommandError("git", exitCode, `Cloning into '/tmp/operon-wake/state'...\n${last}\n`);
const httpError = (status: number) =>
  gitError(`fatal: unable to access 'https://github.com/o/r.git/': The requested URL returned error: ${status}`);

describe("isTransientCloneFailure", () => {
  it("is true for a rate limit, a server error and a lost connection", () => {
    for (const error of [
      httpError(429),
      httpError(500),
      httpError(521),
      gitError("error: RPC failed; HTTP 429 curl 22"),
      gitError("fatal: unable to access 'x': Could not resolve host: github.com"),
      gitError("fatal: unable to access 'x': Recv failure: Connection reset by peer"),
      gitError("error: RPC failed\nfatal: early EOF"),
      gitError("fatal: unable to access 'x': GnuTLS recv error (-110): The TLS connection was non-properly terminated."),
      gitError("fatal: unable to access 'x': gnutls_handshake() failed: The TLS connection was non-properly terminated.")
    ]) {
      expect(isTransientCloneFailure(error), error.message).toBe(true);
    }
  });

  it("is false for a refusal, a local failure, a timeout kill and a foreign error", () => {
    for (const error of [
      httpError(401),
      httpError(403),
      httpError(404),
      gitError("remote: Repository not found."),
      gitError("fatal: unable to access 'x': server certificate verification failed. CAfile: none CRLfile: none"),
      gitError("fatal: unable to access 'x': gnutls_handshake() failed: Handshake failed"),
      gitError("fatal: write error: No space left on device"),
      gitError("fatal: early EOF", null),
      new Error("The requested URL returned error: 429")
    ]) {
      expect(isTransientCloneFailure(error), error.message).toBe(false);
    }
  });
});

describe("cloneWithRetry", () => {
  const harness = (...outcomes: Array<Error | "ok">) => {
    const steps: string[] = [];
    const lines: string[] = [];
    let calls = 0;
    const clone = async () => {
      steps.push("clone");
      const outcome = outcomes[calls];
      calls += 1;
      if (outcome instanceof Error) throw outcome;
    };
    const deps = {
      log: (line: string) => void lines.push(line),
      reset: async () => void steps.push("reset"),
      sleep: async (ms: number) => void steps.push(`sleep ${ms}`)
    };
    return { steps, lines, clone, deps };
  };

  it("runs once when the clone lands", async () => {
    const { steps, lines, clone, deps } = harness("ok");
    await cloneWithRetry(clone, deps);
    expect(steps).toEqual(["clone"]);
    expect(lines).toEqual([]);
  });

  it("waits, empties the target and tries again on a 429, saying why", async () => {
    const { steps, lines, clone, deps } = harness(httpError(429), httpError(521), "ok");
    await cloneWithRetry(clone, deps);
    expect(steps).toEqual(["clone", "sleep 10000", "reset", "clone", "sleep 30000", "reset", "clone"]);
    expect(lines[0]).toMatch(/^clone attempt 1 failed \(fatal: .*error: 429\); retrying in 10s$/);
    expect(lines[1]).toMatch(/^clone attempt 2 failed \(fatal: .*error: 521\); retrying in 30s$/);
  });

  it("fails at once on a refusal", async () => {
    const refusal = httpError(404);
    const { steps, clone, deps } = harness(refusal);
    await expect(cloneWithRetry(clone, deps)).rejects.toBe(refusal);
    expect(steps).toEqual(["clone"]);
  });

  it("gives up after the last delay with the last failure, untouched", async () => {
    const last = httpError(503);
    const { steps, clone, deps } = harness(httpError(429), httpError(429), httpError(429), last);
    await expect(cloneWithRetry(clone, deps)).rejects.toBe(last);
    expect(steps.filter(step => step === "clone")).toHaveLength(CLONE_RETRY_DELAYS_MS.length + 1);
  });
});
