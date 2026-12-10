import type { StagedChanges } from "./staging.js";

/**
 * The persist request and its retry, kept pure so both are testable
 * without a container (the entrypoint supplies the fetch and the clock).
 */

/**
 * The JSON body for the github Gatekeeper's /commit, or null when the
 * wake changed nothing. Each file travels as its exact bytes, base64:
 * the bytes read from the index when there are any, else the scanned
 * text (a caller that built the change set by hand, tests included).
 */
export function persistBody(agentId: string, wakeId: string, changes: StagedChanges): string | null {
  const files = changes.changed
    .filter(file => file.bytes !== undefined || typeof file.content === "string")
    .map(file => ({
      path: file.path,
      contentBase64: (file.bytes ?? Buffer.from(file.content as string, "utf8")).toString("base64")
    }));
  if (files.length === 0 && changes.deleted.length === 0) return null;
  return JSON.stringify({ agentId, message: `wake ${wakeId}`, files, deletions: changes.deleted });
}

/** Waits before the second and third attempt. */
export const PERSIST_RETRY_DELAYS_MS = [5_000, 20_000];

export interface PersistRetryDeps {
  log(line: string): void;
  sleep?(ms: number): Promise<void>;
  delaysMs?: number[];
}

/**
 * Send the persist, retrying what a retry can fix: no answer at all, or
 * a 5xx (the Gatekeeper answers 502 when GitHub fails it). A 4xx is the
 * Gatekeeper refusing THIS request (bad token, invalid file, unknown
 * agent) and repeats identically, so it fails at once. The last failure
 * is thrown as persist_failed with the status and the answer's head,
 * exactly as a single attempt always did.
 */
export async function persistWithRetry(
  send: () => Promise<Response>,
  deps: PersistRetryDeps
): Promise<void> {
  const delays = deps.delaysMs ?? PERSIST_RETRY_DELAYS_MS;
  const sleep = deps.sleep ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)));
  for (let attempt = 0; ; attempt += 1) {
    let failure: string;
    let retryable: boolean;
    try {
      const response = await send();
      if (response.ok) return;
      failure = `${response.status} ${(await response.text()).slice(0, 300)}`;
      retryable = response.status >= 500;
    } catch (error) {
      failure = `unreachable ${String(error instanceof Error ? error.message : error).slice(0, 300)}`;
      retryable = true;
    }
    const delay = delays[attempt];
    if (!retryable || delay === undefined) throw new Error(`persist_failed: ${failure}`);
    deps.log(`persist attempt ${attempt + 1} failed (${failure.slice(0, 160)}); retrying in ${delay / 1000}s`);
    await sleep(delay);
  }
}
