import { CommandError } from "./exec.js";

/**
 * The wake-start clone's retry, kept pure so it is testable without a
 * container (the entrypoint supplies the git run and the clock).
 */

/**
 * Waits before the second, third and fourth attempt. A 429 from GitHub is
 * a rate limit, which clears slower than a dropped connection, so these
 * grow longer than the persist's. Together they stay well inside the
 * wake's wrap-up margin (WRAP_UP_MARGIN_MINUTES).
 */
export const CLONE_RETRY_DELAYS_MS = [10_000, 30_000, 60_000];

/** How git words a failure that another attempt can fix. */
const TRANSIENT_CLONE_ERRORS = [
  /returned error: (?:429|5\d\d)\b/i,
  /\bHTTP (?:429|5\d\d)\b/i,
  /could not resolve host/i,
  /failed to connect to/i,
  /connection (?:reset|refused|timed out)/i,
  /recv failure|send failure/i,
  // Debian's git speaks TLS through GnuTLS, which words a dropped
  // connection its own way. A failed certificate check reads "server
  // certificate verification failed" and stays out.
  /GnuTLS (?:recv|send) error/i,
  /gnutls_handshake\(\) failed: (?:The TLS connection was non-properly terminated|Error in the pull function)/i,
  /operation timed out/i,
  /empty reply from server/i,
  /early EOF/i,
  /unexpected disconnect/i,
  /the remote end hung up unexpectedly/i
];

/**
 * True when git failed on something that passes: a 429, a 5xx, or a lost
 * connection. Everything else (a 401, 403 or 404, a bad ref, a full disk)
 * repeats identically. A clone killed by its own timeout has no exit code
 * and is not retried: it has already spent its share of the wake.
 */
export function isTransientCloneFailure(error: unknown): boolean {
  if (!(error instanceof CommandError) || error.exitCode === null) return false;
  return TRANSIENT_CLONE_ERRORS.some(pattern => pattern.test(error.stderr));
}

export interface CloneRetryDeps {
  log(line: string): void;
  /** Empty the target directory: git refuses to clone into leftovers. */
  reset(): Promise<void>;
  sleep?(ms: number): Promise<void>;
  delaysMs?: number[];
}

/**
 * Run the clone, retrying a transient failure. Nothing has happened yet
 * when the clone runs, so repeating it has no second effect. The last
 * failure is rethrown untouched, exactly as a single attempt threw it.
 */
export async function cloneWithRetry(clone: () => Promise<unknown>, deps: CloneRetryDeps): Promise<void> {
  const delays = deps.delaysMs ?? CLONE_RETRY_DELAYS_MS;
  const sleep = deps.sleep ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)));
  for (let attempt = 0; ; attempt += 1) {
    try {
      await clone();
      return;
    } catch (error) {
      const delay = delays[attempt];
      if (delay === undefined || !isTransientCloneFailure(error)) throw error;
      const reason = (error as CommandError).stderr.trim().split("\n").at(-1) ?? "";
      deps.log(`clone attempt ${attempt + 1} failed (${reason.slice(0, 200)}); retrying in ${delay / 1000}s`);
      await sleep(delay);
      await deps.reset();
    }
  }
}
