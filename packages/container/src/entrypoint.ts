import { budgetLine, readMcpBudgets, type McpBudgetView } from "./mcp-budget.js";
import { ackMcpResults, pullMcpResults, writeResultFiles } from "./mcp-results.js";
import { existsSync } from "node:fs";
import { mkdir, writeFile, copyFile, readFile, chmod, rm } from "node:fs/promises";
import { chromeMajorFrom, LOCAL_BROWSER_EXECUTABLE, LOCAL_BROWSER_OUTPUT_DIR, mcpStagingLines, mergedMcpConfig } from "./mcp-config.js";
import { dirname, join } from "node:path";
import { cloneWithRetry } from "./clone.js";
import { readWakeConfig, type WakeConfig } from "./config.js";
import { assertEnvClean, getAdapter, type HarnessAdapter, type StagedHarness } from "./adapters/index.js";
import { CommandError, headAndTail, runCapture, runStreaming } from "./exec.js";
import { runGitleaksOnFiles } from "./gitleaks.js";
import { sanitizeInboxFiles, sanitizeTranscript, type InboundMessage } from "./inbox.js";
import { excludeChassisWritten, verifyPresleep, type PresleepFailure } from "./presleep.js";
import { persistBody, persistWithRetry } from "./persist.js";
import { stageAndCollect, type StagedChanges } from "./staging.js";
import { TranscriptShipper } from "./transcript.js";
import { Porch } from "./porch.js";
import { EgressProxy, directHostsFrom, proxySessionEnv, usesProxy } from "./egress-proxy.js";
import type { AskLimits } from "./skills.js";
import { newAsks, type AskDelivered } from "./asks-delivery.js";
import { gitCredentialEnv, githubRepoUrl, hardenedGitFlags } from "./git-cred.js";
import { CredentialWatch } from "./credential-watch.js";
import { describeUsage, type WakeUsage } from "./usage.js";

/**
 * One wake, start to finish. Every failure path still notifies: silence is
 * the one prohibited outcome (chassis spec 5.2).
 *
 * Exit codes: 0 clean; 1 wake failed (session error or journal untouched);
 * 2 presleep found a secret and the push was withheld.
 */

const WORKDIR = "/tmp/operon-wake";
const STATE_DIR = join(WORKDIR, "state");

/**
 * The privilege split: the entrypoint (and its porch) run as root and hold
 * the tokens; the mind session runs as the unprivileged "mind" user (fixed
 * uid in the Dockerfile). Same-uid isolation is not isolation: a same-uid
 * session could read the supervisor's /proc environment and argv. Outside
 * the image (local dev, tests) there is no root and no mind user, so the
 * split degrades to same-uid with a logged warning.
 */
const MIND_UID = 1001;
const MIND_GID = 1001;

function canDropPrivileges(): boolean {
  return typeof process.getuid === "function" && process.getuid() === 0;
}

function mindSpawnIds(): { uid?: number; gid?: number } {
  if (canDropPrivileges()) return { uid: MIND_UID, gid: MIND_GID };
  return {};
}

async function chownToMind(path: string): Promise<void> {
  if (!canDropPrivileges()) return;
  await runCapture("chown", ["-R", `${MIND_UID}:${MIND_GID}`, path]);
}

/**
 * Minutes reserved between the session's end and the wake's hard wall, for
 * presleep verification, commit, push, and notify. The session budget is
 * the wall minus this, so a wake that runs long is stopped while its work
 * can still be verified and pushed, instead of dying at the wall with
 * everything unpushed.
 */
const WRAP_UP_MARGIN_MINUTES = 10;
const MIN_SESSION_MINUTES = 5;

function sessionBudgetMinutes(maxWakeMinutes: number): number {
  return Math.max(MIN_SESSION_MINUTES, maxWakeMinutes - WRAP_UP_MARGIN_MINUTES);
}

/**
 * The stamp a journal entry must carry to count as THIS wake's entry:
 * the journal guard checks for it verbatim, so the prompt and the
 * guard must agree on the exact string.
 */
export function wakeStamp(wakeId: string): string {
  return `wake ${wakeId.slice(0, 8)}`;
}

function wakePrompt(budgetMinutes: number, stamp: string): string {
  return (
    "Read CHARTER.md and the rest of this repository: it is your memory, and this is one wake of your life. " +
    `You have about ${budgetMinutes} minutes in this session; pace your work so you append your journal entry to JOURNAL.md before the time is up, because an unjournaled wake did not happen as far as your memory is concerned. ` +
    `Include the exact text "${stamp}" in that entry's markdown heading line (a line starting with #): it is this wake's stamp, and the chassis verifies it before letting the session end. ` +
    "Your doors to the world are the operon CLI: run operon --help FIRST, every wake, because the guide is rendered live by the chassis and changes as your doors do; what it says supersedes anything your notes remember about the CLI. " +
    "New input does not only arrive at wake start: operon pull fetches email, DMs, and operator messages that arrive MID-WAKE (a verification link or an operator answer is one pull away, not one wake away). " +
    "A wake is a SINGLE uninterrupted turn: you cannot sleep and resume, and there is no later continuation of THIS session. If you background a wait or a sleep intending to come back, the session simply ends while you are away and everything after it is lost. So never defer your journal entry to after a sleep or a timer: if something is not ready yet (a rate limit, a cooldown, a scheduled time), record where it stands in your journal and leave it for a FUTURE wake to pick up. ALWAYS write your JOURNAL.md entry before you stop, sleep, or wait on anything. " +
    "Act as you see fit, and when your journal entry is written, stop."
  );
}

/**
 * Everything the entrypoint says is teed into the wake transcript once a
 * shipper exists (set in main); the container's own stdout is unchanged.
 */
let transcriptTee: ((text: string) => void) | null = null;
let activeShipper: TranscriptShipper | null = null;

function log(message: string): void {
  const line = `[operon] ${new Date().toISOString()} ${message}`;
  console.log(line);
  transcriptTee?.(`${line}\n`);
}

// As PID 1, node ignores SIGTERM by kernel default while children in the
// process group still receive it: a platform stop would kill the session
// silently under us. Logging the signal makes a platform-initiated stop
// distinguishable from a harness crash in the wake log; the session's
// nonzero exit then flows through the normal failure path and notify.
process.on("SIGTERM", () => {
  log("SIGTERM received: the platform is stopping this container");
});

/** Minimal child env: the mind session sees its credential and nothing else of ours. */
function sessionBaseEnv(): Record<string, string> {
  const passthrough = ["PATH", "HOME", "TERM", "LANG"];
  const env: Record<string, string> = {};
  for (const name of passthrough) {
    const value = process.env[name];
    if (value) env[name] = value;
  }
  // Node uses its own CA bundle, not the system store, so the egress
  // audit's TLS interception (spec 0004 section 8) is only trusted by the
  // mind's node processes when this points at the platform CA. Set only
  // when the CA is actually present (below); harmless otherwise.
  if (process.env.NODE_EXTRA_CA_CERTS) env.NODE_EXTRA_CA_CERTS = process.env.NODE_EXTRA_CA_CERTS;
  return env;
}

/** The CA the container platform uses to intercept (and audit) egress. */
const CONTAINERS_CA = "/etc/cloudflare/certs/cloudflare-containers-ca.crt";

/**
 * Trust the platform's egress-interception CA so HTTPS keeps working while
 * every request is audited (spec 0004 section 8). The cert is placed by
 * the platform at container start, so this runs at startup, not build:
 * added to the system store for curl/git, and exposed via
 * NODE_EXTRA_CA_CERTS for node. Best-effort: if the CA is absent (no
 * interception configured) the container runs exactly as before.
 */
async function trustEgressCa(): Promise<void> {
  if (!existsSync(CONTAINERS_CA)) return;
  try {
    await mkdir("/usr/local/share/ca-certificates", { recursive: true });
    await copyFile(CONTAINERS_CA, "/usr/local/share/ca-certificates/cloudflare-containers-ca.crt");
    // NODE_EXTRA_CA_CERTS trusts the CA for node directly (no rebuild of a
    // store needed); set it unconditionally so node clients are covered.
    process.env.NODE_EXTRA_CA_CERTS = CONTAINERS_CA;
    // The system store (curl, git) needs update-ca-certificates to
    // succeed; only claim it is trusted for those clients if it did.
    try {
      await runCapture("update-ca-certificates", [], {});
      log("egress audit: interception CA trusted (system store + node)");
    } catch (error) {
      log(
        "egress audit: node trusts the interception CA, but update-ca-certificates " +
          `failed, so curl/git may not: ${String(error).slice(0, 160)}`
      );
    }
  } catch (error) {
    log(`egress audit: could not trust the interception CA: ${String(error).slice(0, 200)}`);
  }
}

function mindHome(): string {
  return canDropPrivileges() ? "/home/mind" : (process.env.HOME ?? "/tmp");
}

/**
 * Stage the harness's home for this wake (spec 0010 §2): the adapter
 * says which files, flags, and environment make the session see exactly
 * what the chassis hands it (settings, hooks, the MCP config, a file
 * credential); this writes them under the mind's home, NOT in the state
 * repo (`git add -A` stages everything in the worktree, so a config
 * file there is committed into the agent's memory every wake). Every
 * file is the mind's, mode 0600, in a 0700 directory.
 */
async function stageHarness(
  adapter: HarnessAdapter,
  config: WakeConfig,
  porchUrl: string,
  proxyUrl?: string,
  budgets?: { refresh(): Promise<McpBudgetView[]> }
): Promise<StagedHarness> {
  const hasBrowser = Boolean(config.webUrl && config.webToken);
  for (const line of mcpStagingLines(config.mcpServers, hasBrowser, config.localBrowser)) log(line);
  // The registry duty (spec 0013), named at wake start. The chassis does
  // not know the agent's chosen handle or whether an entry exists, so
  // it names the site and nothing more.
  log(config.registry ? `registry: ${config.registry.site} (${config.registry.repo})` : "registry: off");
  // The metered servers' remaining figures (spec 0014 §2), so the
  // first thing the mind reads is a number it can plan against.
  if (budgets && config.mcpServers.some(server => server.type === "http")) log(budgetLine(await budgets.refresh()));
  let chromeMajor: number | undefined;
  if (config.localBrowser) {
    // Screenshots and downloads land here, outside the state repo,
    // owned by the mind (the browser runs as the mind).
    await mkdir(LOCAL_BROWSER_OUTPUT_DIR, { recursive: true });
    await chownToMind(LOCAL_BROWSER_OUTPUT_DIR);
    // The installed Chrome's major, so the user agent the browser sends
    // (a desktop Chrome on a Mac) carries a version that exists.
    try {
      const { stdout } = await runCapture(LOCAL_BROWSER_EXECUTABLE, ["--version"], { timeoutMs: 15_000 });
      chromeMajor = chromeMajorFrom(stdout);
    } catch (error) {
      log(`local browser: could not read Chrome's version (${String(error).slice(0, 120)}); its own user agent stands`);
    }
  }
  const mcp =
    hasBrowser || config.localBrowser || config.mcpServers.length > 0
      ? mergedMcpConfig(config.mcpServers, {
          ...(hasBrowser ? { porchUrl } : {}),
          ...(config.mcpToken ? { nonce: config.mcpToken } : {}),
          ...(config.localBrowser
            ? { localBrowser: { ...(proxyUrl ? { proxyUrl } : {}), ...(chromeMajor !== undefined ? { chromeMajor } : {}) } }
            : {})
        })
      : undefined;
  const staged = adapter.stage({
    home: mindHome(),
    credential: config.mindCredential,
    ...(mcp ? { mcp } : {}),
    // Telemetry (spec 0011) rides the porch's relay to the chronicle
    // door; without that door there is nowhere to export to.
    ...(config.chronicleUrl && config.chronicleToken ? { telemetry: { endpoint: `${porchUrl}/otel` } } : {}),
    hooks: {
      pullHook: "node /opt/operon/pull-hook.js",
      journalGuard: "node /opt/operon/journal-guard.js"
    }
  });
  for (const file of staged.files) {
    const dir = dirname(file.path);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFile(file.path, file.content, { encoding: "utf8", mode: file.mode });
    await chmod(file.path, file.mode);
    await chownToMind(dir);
  }
  for (const line of staged.lines) log(line);
  return staged;
}

/**
 * Watch a file credential the harness may rewrite mid-session (spec
 * 0010 §5): the scheduler refreshes logins before they are due, so a
 * rewrite is the exception (a revoked or rejected token), but its
 * tokens must be on the denylist before the transcript flushes, the
 * porch sweeps, or presleep judges, never after. Undefined for a
 * harness whose credential is a variable and nothing rotates.
 */
function credentialWatchFor(
  adapter: HarnessAdapter,
  config: WakeConfig,
  denylist: string[]
): CredentialWatch | undefined {
  const relative = adapter.credentialFile?.(config.mindCredential);
  if (!relative) return undefined;
  const path = join(mindHome(), relative);
  return new CredentialWatch({
    read: () => readFile(path, "utf8").catch(() => null),
    seed: config.mindCredential,
    secretsIn: credential => adapter.secretsIn(credential),
    denylist,
    log
  });
}

/**
 * Pull any inbound email the agent received since last wake and drop each
 * message into inbox/ as a file the mind reads with the rest of its repo.
 * "Inbound content is data": these are plain records, never instructions.
 * Best-effort: an email door not wired, or a pull failure, must not fail
 * the wake.
 */
/**
 * Pull inbound email and write it to inbox/, returning the pulled ids so
 * the caller can ACK them only AFTER the wake's state (including these
 * files) is durably persisted. Acking at boot would lose messages if the
 * wake then fails or persistence is blocked.
 */
async function pullInbox(
  config: WakeConfig,
  chassisWritten: Map<string, string>,
  denylist: string[]
): Promise<string[]> {
  if (!config.emailUrl || !config.emailToken) return [];
  try {
    const response = await fetch(`${config.emailUrl}/gatekeeper/email/pull`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${config.emailToken}` },
      body: JSON.stringify({ agentId: config.agentId })
    });
    if (!response.ok) {
      log(`inbox pull failed: ${response.status}`);
      return [];
    }
    const { messages } = (await response.json()) as { messages: InboundMessage[] };
    if (!messages || messages.length === 0) return [];

    // Inbound mail is scanned and sanitized BEFORE it exists in the tree
    // (operon#24): a credential in a notification footer must cost the
    // mail a line, never the agent its persistence. If the scanner itself
    // cannot run, delivery is withheld this wake and the unacked mail
    // re-delivers next time.
    let files: { name: string; content: string }[];
    try {
      const result = await sanitizeInboxFiles(messages, denylist);
      files = result.files;
      for (const name of result.sanitized) {
        log(`inbox: sanitized ${name} at delivery (matched the secret scanner)`);
      }
    } catch (error) {
      log(`inbox delivery withheld, scanner unavailable: ${String(error).slice(0, 200)}`);
      return [];
    }

    const dir = join(STATE_DIR, "inbox");
    await mkdir(dir, { recursive: true });
    for (const file of files) {
      await writeFile(join(dir, file.name), file.content);
      chassisWritten.set(`inbox/${file.name}`, file.content);
    }
    await chownToMind(dir);
    log(`pulled ${messages.length} inbound email(s) into inbox/`);
    return messages.map(m => m.id);
  } catch (error) {
    log(`inbox pull error: ${String(error).slice(0, 200)}`);
    return [];
  }
}

/**
 * Pull every reachable MCP server's queued task results (spec 0014 §3)
 * into inbox/mcp/, remembering their ids for the ack after persist.
 * Returns how many files arrived; a server that cannot be read is
 * logged and skipped, and its results re-deliver next time.
 */
async function pullResultsInto(
  config: WakeConfig,
  chassisWritten: Map<string, string>,
  denylist: string[],
  acked: Map<string, Set<string>>
): Promise<number> {
  if (!config.mcpServers.some(server => server.type === "http")) return 0;
  const pulled = await pullMcpResults(config.mcpServers, config.mcpToken, denylist);
  for (const error of pulled.errors) log(`mcp results pull failed: ${error}`);
  for (const path of pulled.sanitized) log(`mcp results: sanitized ${path} at delivery (matched the secret scanner)`);
  if (pulled.files.length === 0) return 0;
  await writeResultFiles(STATE_DIR, pulled.files);
  for (const file of pulled.files) chassisWritten.set(file.path, file.content);
  await chownToMind(join(STATE_DIR, "inbox", "mcp"));
  for (const [server, ids] of pulled.ids) {
    const set = acked.get(server) ?? new Set<string>();
    for (const id of ids) set.add(id);
    acked.set(server, set);
  }
  log(`${pulled.files.length} task result(s) landed in inbox/mcp/`);
  return pulled.files.length;
}

/**
 * Ack pulled inbox messages: only called after the wake's state is durably
 * persisted, so the DO forgets a message only once it is committed to the
 * state repo. An interrupted or blocked wake re-delivers them next time
 * (writing the same inbox file again is idempotent).
 */
async function ackInbox(config: WakeConfig, ids: string[]): Promise<void> {
  if (!config.emailUrl || !config.emailToken || ids.length === 0) return;
  await fetch(`${config.emailUrl}/gatekeeper/email/ack`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${config.emailToken}` },
    body: JSON.stringify({ agentId: config.agentId, ids })
  }).catch(() => undefined);
}

/**
 * Pull inbound X DMs into inbox/ beside the mail, same doctrine
 * throughout: data not instructions, sanitized at delivery, acked only
 * after the wake's state persists so nothing is lost to a dead wake.
 * Best-effort: no X doors, or a pull failure, must not fail the wake.
 */
async function pullXDms(
  config: WakeConfig,
  chassisWritten: Map<string, string>,
  denylist: string[]
): Promise<string | null> {
  if (!config.xUrl || !config.xToken) return null;
  try {
    const response = await fetch(`${config.xUrl}/gatekeeper/x/dm/pull`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${config.xToken}` },
      body: "{}"
    });
    if (!response.ok) {
      log(`x dm pull failed: ${response.status}`);
      return null;
    }
    const { messages, upTo } = (await response.json()) as {
      messages: InboundMessage[];
      upTo: string | null;
    };
    if (!messages || messages.length === 0) return null;

    let files: { name: string; content: string }[];
    try {
      const result = await sanitizeInboxFiles(messages, denylist);
      files = result.files;
      for (const name of result.sanitized) {
        log(`x dm: sanitized ${name} at delivery (matched the secret scanner)`);
      }
    } catch (error) {
      log(`x dm delivery withheld, scanner unavailable: ${String(error).slice(0, 200)}`);
      return null;
    }
    const dir = join(STATE_DIR, "inbox");
    await mkdir(dir, { recursive: true });
    for (const file of files) {
      await writeFile(join(dir, file.name), file.content);
      chassisWritten.set(`inbox/${file.name}`, file.content);
    }
    await chownToMind(dir);
    log(`pulled ${messages.length} X DM(s) into inbox/`);
    return upTo;
  } catch (error) {
    log(`x dm pull error: ${String(error).slice(0, 200)}`);
    return null;
  }
}

/** Advance the DM cursor; only after the wake's state is persisted. */
async function ackXDms(config: WakeConfig, upTo: string | null): Promise<void> {
  if (!config.xUrl || !config.xToken || upTo === null) return;
  await fetch(`${config.xUrl}/gatekeeper/x/dm/ack`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${config.xToken}` },
    body: JSON.stringify({ upTo })
  }).catch(() => undefined);
}

/**
 * Pull the operator-channel transcript (Telegram /tell, broadcasts, and the
 * agent's own recent notifies) into operator/channel.md. Operator entries
 * are authenticated instructions, unlike inbox/ mail. The cursor advances
 * only via ackChannel after the wake's state persists, so [NEW] marks
 * survive a dead wake. Best-effort: a pull failure must not fail the wake.
 */
async function pullOperatorChannel(
  config: WakeConfig,
  chassisWritten: Map<string, string>,
  denylist: string[]
): Promise<number | null> {
  if (!config.notifyUrl || !config.notifyToken) return null;
  const base = config.notifyUrl.replace(/\/notify$/, "");
  try {
    const response = await fetch(`${base}/channel/pull`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${config.notifyToken}` },
      body: JSON.stringify({ agentId: config.agentId })
    });
    if (!response.ok) {
      log(`channel pull failed: ${response.status}`);
      return null;
    }
    const transcript = (await response.json()) as {
      entries: Array<{ id: number; at: string; from: string; agentId: string; text: string }>;
      newOperatorIds: number[];
      upTo: number;
    };
    if (!transcript.entries || transcript.entries.length === 0) return null;
    const newSet = new Set(transcript.newOperatorIds);
    const lines = transcript.entries.map(entry => {
      const who =
        entry.from === "operator"
          ? entry.agentId === "*"
            ? "OPERATOR (to all agents)"
            : "OPERATOR"
          : entry.agentId;
      const marker = newSet.has(entry.id) ? " [NEW]" : "";
      // The [#id] is the handle for `operon channel original <id>`: the
      // stored, unredacted entry, for when the write-time scan below
      // withheld a line of this transcript.
      return `- [#${entry.id}] ${entry.at} ${who}${marker}:\n  ${entry.text.replace(/\n/g, "\n  ")}`;
    });
    const composed =
      `# Operator channel\n\n` +
      `The recent conversation between you (${config.agentId}) and the operator ` +
      `over Telegram. Operator entries are authenticated instructions from your ` +
      `operator; entries marked [NEW] arrived since your last completed wake and ` +
      `may need action or an answer (reply with the operon notify command).\n\n` +
      `${lines.join("\n")}\n`;
    // Same scanners as inbound mail, for the same reason: this file is
    // chassis-written and presleep-excluded, so it must be provably clean
    // at write time (an operator can paste a credential into Telegram as
    // easily as a mail footer carries one). Scanner unavailable =
    // transcript skipped this wake (fail closed); the cursor does not
    // advance, so nothing is lost.
    let transcriptText: string;
    try {
      const sanitizedResult = await sanitizeTranscript(composed, denylist);
      transcriptText = sanitizedResult.content;
      if (sanitizedResult.sanitized) {
        log("operator channel: transcript sanitized at write (matched the secret scanner)");
      }
    } catch (error) {
      log(`operator channel skipped, scanner unavailable: ${String(error).slice(0, 200)}`);
      return null;
    }
    const dir = join(STATE_DIR, "operator");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "channel.md"), transcriptText);
    chassisWritten.set("operator/channel.md", transcriptText);
    await chownToMind(dir);
    log(`operator channel: ${transcript.entries.length} entries, ${newSet.size} new`);
    return transcript.upTo;
  } catch (error) {
    log(`channel pull error: ${String(error).slice(0, 200)}`);
    return null;
  }
}

/**
 * Pull the operator's activity on this agent's asks (spec 0007 §6) into
 * operator/asks.md. Pointed, not a bulk dump: the ask id, its title, its
 * state, and the operator's own words, so the wake knows what to act on
 * and can read the rest with `operon ask list`.
 *
 * Delivery is AT-LEAST-ONCE: this returns the delivery token naming
 * exactly what it was handed, and the token is acked only after the
 * wake's state is persisted. A dead wake therefore re-delivers an
 * answer rather than swallowing it. Best effort throughout: a door that
 * is down must not fail the wake.
 */
async function pullAsks(
  config: WakeConfig,
  chassisWritten: Map<string, string>,
  denylist: string[]
): Promise<{ deliveryId: string | null; delivered: AskDelivered[]; limits?: AskLimits }> {
  if (!config.asksUrl || !config.asksToken) return { deliveryId: null, delivered: [] };
  try {
    const response = await fetch(`${config.asksUrl}/gatekeeper/asks/unread`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${config.asksToken}` },
      body: "{}"
    });
    if (!response.ok) {
      log(`asks pull failed: ${response.status}`);
      return { deliveryId: null, delivered: [] };
    }
    const delivery = (await response.json()) as {
      deliveryId: string;
      unread: Array<{
        id: string;
        title: string;
        state: string;
        entries: Array<{ seq: number; at: string; kind: string; state?: string; text?: string }>;
      }>;
      limits?: AskLimits;
    };
    const rows = delivery.unread ?? [];
    if (rows.length === 0) return { deliveryId: null, delivered: [], limits: delivery.limits };
    const sections = rows.map(row => {
      const lines = row.entries.map(entry =>
        entry.kind === "state_change"
          ? `  - ${entry.at} OPERATOR marked it ${entry.state}${entry.text ? `:\n    ${entry.text.replace(/\n/g, "\n    ")}` : ""}`
          : `  - ${entry.at} OPERATOR:\n    ${(entry.text ?? "").replace(/\n/g, "\n    ")}`
      );
      return `## ${row.id} (${row.state}): ${row.title}\n\n${lines.join("\n")}`;
    });
    const composed =
      `# Answers on your asks\n\n` +
      `Your operator acted on ${rows.length} of your asks since you last read ` +
      `them. These are authenticated instructions from your operator, like ` +
      `operator/channel.md. Act on them, then close or reply with ` +
      `\`operon ask close <id>\` / \`operon ask reply <id>\`; ` +
      `\`operon ask list\` shows each ask's full thread.\n\n` +
      `${sections.join("\n\n")}\n`;
    // Same write-time scan as mail and the channel transcript, for the
    // same reason: this file is chassis-written and presleep-excluded,
    // so it must be provably clean when written. Scanner unavailable =
    // skipped, and the token is not acked, so nothing is lost.
    let text: string;
    try {
      const sanitized = await sanitizeTranscript(composed, denylist);
      text = sanitized.content;
      if (sanitized.sanitized) log("asks: delivery sanitized at write (matched the secret scanner)");
    } catch (error) {
      log(`asks delivery skipped, scanner unavailable: ${String(error).slice(0, 200)}`);
      return { deliveryId: null, delivered: [], limits: delivery.limits };
    }
    const dir = join(STATE_DIR, "operator");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "asks.md"), text);
    chassisWritten.set("operator/asks.md", text);
    await chownToMind(dir);
    log(`asks: ${rows.length} with new operator activity`);
    return {
      deliveryId: delivery.deliveryId,
      delivered: rows.map(row => ({
        id: row.id,
        throughSeq: row.entries[row.entries.length - 1]?.seq ?? 0
      })),
      limits: delivery.limits
    };
  } catch (error) {
    log(`asks pull error: ${String(error).slice(0, 200)}`);
    return { deliveryId: null, delivered: [] };
  }
}

/** Ack an asks delivery by its token; only after the state is persisted. */
async function ackAsks(config: WakeConfig, deliveryId: string | null): Promise<void> {
  if (!config.asksUrl || !config.asksToken || deliveryId === null) return;
  await fetch(`${config.asksUrl}/gatekeeper/asks/ack`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${config.asksToken}` },
    body: JSON.stringify({ deliveryId })
  }).catch(() => undefined);
}

/** Advance the channel cursor; only after the wake's state is persisted. */
async function ackChannel(config: WakeConfig, upTo: number | null): Promise<void> {
  if (!config.notifyUrl || !config.notifyToken || upTo === null) return;
  const base = config.notifyUrl.replace(/\/notify$/, "");
  await fetch(`${base}/channel/ack`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${config.notifyToken}` },
    body: JSON.stringify({ agentId: config.agentId, upTo })
  }).catch(() => undefined);
}

async function cloneState(config: WakeConfig): Promise<string> {
  await mkdir(WORKDIR, { recursive: true });
  // The ONE authenticated git op: a clone into an empty directory, run as
  // ROOT with a SHORT-LIVED READ-ONLY token in the git child's env (never
  // argv, never .git/config, and root's env is unreadable by the mind).
  // Safe precisely because the directory is empty at clone time: there is
  // no mind-controlled config, hook, or filter to abuse. Nothing is pushed
  // with this token; persistence goes through the Gatekeeper. A retry
  // empties the directory first, so that property holds on every attempt.
  await cloneWithRetry(
    () =>
      runCapture(
        "git",
        [...hardenedGitFlags(), "clone", githubRepoUrl(config.stateRepo), STATE_DIR],
        { env: gitCredentialEnv(sessionBaseEnv(), config.githubToken), timeoutMs: 5 * 60 * 1000 }
      ),
    { log, reset: () => rm(STATE_DIR, { recursive: true, force: true }) }
  );
  // Identity for any commits the mind chooses to make locally; harmless to
  // set as root on the fresh clone before it is handed over.
  await runCapture("git", [...hardenedGitFlags(), "config", "user.name", config.agentId], {
    cwd: STATE_DIR
  });
  await runCapture(
    "git",
    [...hardenedGitFlags(), "config", "user.email", `${config.agentId}@operon.invalid`],
    { cwd: STATE_DIR }
  );
  // The wake-start commit: presleep staging diffs against THIS, not HEAD,
  // so a mind that commits locally cannot hide its work from persistence.
  // Read BEFORE the chown below: after it the repo belongs to the mind
  // uid and a root git refuses it as dubious ownership (exit 128).
  const { stdout } = await runCapture("git", [...hardenedGitFlags(), "rev-parse", "HEAD"], {
    cwd: STATE_DIR
  });
  await chownToMind(WORKDIR);
  return stdout.trim();
}

interface VerifiedModel {
  /** The model the session should actually run on. */
  model: string;
  /** What the probe reported. */
  answer: string;
  /** True when the pinned model failed and the fallback answered instead. */
  degraded: boolean;
}

/**
 * A second probe after a short pause, only after a FAST failure: a
 * backend that answered an error within a minute is asked once more
 * before the wake is given up. A probe that ran long (a hang, a
 * timeout) is not repeated: the wake's hard wall is the session's, and
 * a second five-minute wait would be spent from it.
 */
const PROBE_RETRY_DELAY_MS = 15_000;
const PROBE_FAST_FAILURE_MS = 60_000;
/** The retry gets one minute, not the probe's five: verification never spends more of the wall than that. */
const PROBE_RETRY_TIMEOUT_MS = 60_000;
const PROBE_TIMEOUT_MS = 5 * 60 * 1000;

async function probeTwice(
  adapter: HarnessAdapter,
  model: string,
  credential: string,
  staged: StagedHarness
): Promise<string> {
  const startedAt = Date.now();
  try {
    return await probe(adapter, model, credential, staged);
  } catch (first) {
    // The record carries the harness's own last words in full: a wake
    // that fails before its session must be diagnosable from its log.
    if (first instanceof CommandError) {
      // Both streams: Claude Code prints its warnings on stderr and its
      // verdict on stdout, and a probe that showed only the warnings
      // hid a week of failures behind a model-window notice.
      const said = [
        first.stderr.trim() ? `--- stderr ---\n${headAndTail(first.stderr.trim(), 500, 1500)}` : "",
        first.stdout.trim() ? `--- stdout ---\n${headAndTail(first.stdout.trim(), 500, 1500)}` : ""
      ]
        .filter(Boolean)
        .join("\n");
      log(`model probe of ${model} failed (exit ${first.exitCode ?? "by signal"}); the harness said:\n${said}`);
    } else {
      log(`model probe of ${model} failed: ${String(first).slice(0, 500)}`);
    }
    if (Date.now() - startedAt > PROBE_FAST_FAILURE_MS) throw first;
    log(`retrying the probe once in ${PROBE_RETRY_DELAY_MS / 1000}s (${PROBE_RETRY_TIMEOUT_MS / 1000}s to answer)`);
    await new Promise(resolve => setTimeout(resolve, PROBE_RETRY_DELAY_MS));
    return await probe(adapter, model, credential, staged, PROBE_RETRY_TIMEOUT_MS);
  }
}

async function probe(
  adapter: HarnessAdapter,
  model: string,
  credential: string,
  staged: StagedHarness,
  timeoutMs = PROBE_TIMEOUT_MS
): Promise<string> {
  const spec = adapter.probe(model, credential);
  const ids = mindSpawnIds();
  const { stdout } = await runCapture(spec.command, spec.args, {
    cwd: STATE_DIR,
    env: {
      ...sessionBaseEnv(),
      ...staged.env,
      ...spec.env,
      ...("uid" in ids ? { HOME: "/home/mind" } : {})
    },
    timeoutMs,
    ...ids
  });
  return stdout.trim().slice(0, 200);
}

/**
 * Verify the pinned model answers; if it does not and a fallback is
 * pinned, verify the fallback and run the wake degraded on it. A degraded
 * wake beats a missed wake, and the degradation is stamped into the log
 * and the end-of-wake summary rather than happening silently.
 */
async function verifyModel(
  adapter: HarnessAdapter,
  config: WakeConfig,
  staged: StagedHarness
): Promise<VerifiedModel> {
  try {
    const answer = await probeTwice(adapter, config.model, config.mindCredential, staged);
    log(`model probe answered: ${answer}`);
    return { model: config.model, answer, degraded: false };
  } catch (primaryError) {
    if (!config.fallbackModel) {
      throw new Error(`model_probe_failed: ${String(primaryError)}`, {
        cause: primaryError
      });
    }
    log(
      `pinned model ${config.model} failed to answer (${String(primaryError).slice(0, 300)}); probing fallback ${config.fallbackModel}`
    );
    try {
      const answer = await probeTwice(adapter, config.fallbackModel, config.mindCredential, staged);
      log(`fallback model probe answered: ${answer} (wake runs DEGRADED)`);
      return { model: config.fallbackModel, answer, degraded: true };
    } catch (fallbackError) {
      throw new Error(
        `model_probe_failed: pinned ${config.model}: ${String(primaryError).slice(0, 300)}; fallback ${config.fallbackModel}: ${String(fallbackError).slice(0, 300)}`,
        { cause: fallbackError }
      );
    }
  }
}

/**
 * Every secret the container itself holds, auto-added to the sweep: the
 * operator's list covers what the operator knows about, this covers what
 * the wake was given. Neither should ever appear in state or a publish.
 */
function autoDenylist(adapter: HarnessAdapter, config: WakeConfig): string[] {
  return [
    ...config.secretDenylist,
    // The credential and, for a file credential, every token inside it
    // (spec 0010 §5): a JWT must never ride a transcript or a commit.
    ...adapter.secretsIn(config.mindCredential),
    config.githubToken,
    ...(config.notifyToken ? [config.notifyToken] : []),
    ...(config.publishToken ? [config.publishToken] : []),
    ...(config.persistToken ? [config.persistToken] : []),
    ...(config.prToken ? [config.prToken] : []),
    ...(config.emailToken ? [config.emailToken] : []),
    ...(config.tillToken ? [config.tillToken] : []),
    ...(config.spendToken ? [config.spendToken] : []),
    ...(config.vaultToken ? [config.vaultToken] : []),
    ...(config.chronicleToken ? [config.chronicleToken] : []),
    ...(config.xToken ? [config.xToken] : [])
  ];
}

/**
 * Pull every vaulted value for this agent into the wake's denylist: what
 * makes "a vaulted secret can never land in the repo or leave through a
 * door" mechanical. Values live only in this process's memory (the mind
 * retrieves one through the porch when it needs to USE it). If the vault
 * is wired but unreachable, the caller closes the vault doors for the
 * wake: values that cannot join the sweep must not be retrievable either.
 */
async function pullVaultValues(config: WakeConfig): Promise<{ values: string[]; ok: boolean }> {
  if (!config.vaultUrl || !config.vaultToken) return { values: [], ok: true };
  try {
    const response = await fetch(`${config.vaultUrl}/gatekeeper/vault/all`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${config.vaultToken}` },
      body: "{}"
    });
    if (!response.ok) throw new Error(`vault answered ${response.status}`);
    const { secrets } = (await response.json()) as {
      secrets: Array<{ label: string; value: string }>;
    };
    return { values: (secrets ?? []).map(secret => secret.value), ok: true };
  } catch (error) {
    log(`vault pull failed: ${String(error).slice(0, 200)}`);
    return { values: [], ok: false };
  }
}

async function runSession(
  adapter: HarnessAdapter,
  config: WakeConfig,
  model: string,
  degraded: boolean,
  porchUrl: string,
  staged: StagedHarness,
  proxy?: { url: string; direct: string[] }
): Promise<{ exit: number; usage: WakeUsage | undefined }> {
  const budgetMinutes = sessionBudgetMinutes(config.maxWakeMinutes);
  const spec = adapter.session(
    wakePrompt(budgetMinutes, wakeStamp(config.wakeId)),
    model,
    config.mindCredential,
    // When already running on the fallback there is nothing further to
    // fall back to; passing it again would be a lie in the flags.
    degraded ? undefined : config.fallbackModel
  );
  // The timeout enforces the budget the prompt promised: past it the
  // session receives SIGTERM while the entrypoint still has the wrap-up
  // margin to verify, push, and notify, so the wake's work survives even
  // when the mind ran long. OPERON_PORCH is a loopback address, not a
  // credential: the session's env still contains only its own mind
  // credential; every other token stays behind the porch.
  //
  // The home was staged before the probe (stageHarness, spec 0010): the
  // settings, the hooks, the MCP config, a file credential. The
  // journal guard's baseline is laid here, as the session begins:
  // JOURNAL.md as it is now, so the Stop hook can tell an appended
  // entry (wake-start content preserved, new bytes around it) from an
  // untouched journal or a rewrite masquerading as one (wake 23 stopped
  // cleanly with its journal unwritten).
  try {
    await writeFile("/tmp/operon-journal-stamp", wakeStamp(config.wakeId), "utf8");
    try {
      await copyFile(join(STATE_DIR, "JOURNAL.md"), "/tmp/operon-journal-baseline.md");
    } catch {
      // No journal file yet (a brand-new agent): the guard yields on
      // a missing baseline, and presleep still judges the wake.
    }
  } catch (error) {
    log(`could not stage the journal guard's baseline: ${String(error).slice(0, 200)}`);
  }

  const ids = mindSpawnIds();
  if (!("uid" in ids)) {
    log("WARNING: not running as root; the session shares the supervisor's uid (dev mode only)");
  }
  // The usage in the harness's stream (spec 0011 §2), folded as it
  // passes: whole lines only, and the accumulator keeps sums rather
  // than lines, so a wake of any length is counted in full.
  const usage = adapter.usageAccumulator();
  let carry = "";
  const retain = (text: string) => {
    const combined = carry + text;
    const lines = combined.split("\n");
    carry = lines.pop() ?? "";
    for (const line of lines) usage.add(line);
  };
  const exit = await runStreaming(spec.command, [...spec.args, ...staged.args, ...config.harnessExtraArgs], {
    cwd: STATE_DIR,
    env: {
      ...sessionBaseEnv(),
      ...staged.env,
      ...spec.env,
      OPERON_PORCH: porchUrl,
      // The pull hook tells the mind how much of its budget remains and
      // warns when the journal deadline nears (the prompt's promise made
      // checkable mid-wake). Epoch ms; not a credential.
      OPERON_SESSION_DEADLINE: String(Date.now() + budgetMinutes * 60_000),
      // The session's outbound HTTP rides the deployment's proxies when
      // configured: a loopback address (the forwarder, root-run, holds the
      // upstream credentials and routes per host), not a credential.
      ...(proxy ? proxySessionEnv(proxy.url, proxy.direct) : {}),
      ...("uid" in ids ? { HOME: "/home/mind" } : {})
    },
    timeoutMs: budgetMinutes * 60_000,
    onOutput: text => {
      transcriptTee?.(text);
      retain(text);
    },
    ...ids
  });
  if (carry) usage.add(carry);
  return { exit, usage: usage.finish() };
}

/**
 * Record what the wake spent through the chronicle door (spec 0011
 * §2). Best-effort: the figure also rides the summary, so a missed row
 * is a gap in the ledger, not a lost number.
 */
async function recordUsage(config: WakeConfig, harness: string, usage: WakeUsage | undefined, model: string): Promise<void> {
  if (!usage) {
    log("usage: the harness stream carried no usage figures");
    return;
  }
  log(`usage: ${describeUsage(usage)}`);
  if (!config.chronicleUrl || !config.chronicleToken) return;
  try {
    const response = await fetch(`${config.chronicleUrl}/chronicle/wake-usage`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${config.chronicleToken}` },
      body: JSON.stringify({
        wakeId: config.wakeId,
        agentId: config.agentId,
        harness,
        model: usage.model ?? model,
        usage
      })
    });
    if (!response.ok) log(`usage: chronicle refused the record: ${response.status}`);
  } catch (error) {
    log(`usage: could not record: ${String(error).slice(0, 160)}`);
  }
}

/**
 * Persist the wake's changes by handing the file DATA to the github
 * Gatekeeper, which commits them to the state repo via the Git Data API.
 * No push token and no credentialed git run in this container.
 *
 * The files travel as their exact bytes (base64), never as re-encoded
 * text. A refusal that names an upstream fault (the Gatekeeper's 5xx,
 * which is how a GitHub 500 or timeout arrives, or no answer at all) is
 * retried: the container is the only copy of the wake's work, and one
 * bad minute at GitHub used to cost the whole wake. A retry is safe
 * because the Gatekeeper's commit is a no-op when the tree already
 * matches the branch head.
 */
async function persistState(
  config: WakeConfig,
  changes: StagedChanges
): Promise<void> {
  if (!config.persistUrl || !config.persistToken) {
    throw new Error("persist_not_wired: OPERON_PERSIST_URL/TOKEN missing");
  }
  const body = persistBody(config.agentId, config.wakeId, changes);
  if (!body) {
    log("nothing to persist");
    return;
  }
  const url = config.persistUrl;
  const token = config.persistToken;
  await persistWithRetry(
    () =>
      fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body
      }),
    { log }
  );
  log("state persisted through the github Gatekeeper");
}

async function notify(config: WakeConfig, text: string): Promise<void> {
  if (!config.notifyUrl || !config.notifyToken) return;
  try {
    const response = await fetch(config.notifyUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${config.notifyToken}`
      },
      body: JSON.stringify({ text })
    });
    if (!response.ok) log(`notify failed: ${response.status}`);
  } catch (error) {
    log(`notify failed: ${String(error)}`);
  }
}

async function main(): Promise<number> {
  const config = readWakeConfig(process.env);
  const label = `[${config.agentId}] wake ${config.wakeId} (${config.trigger})`;
  // Before any network use, trust the egress-audit interception CA so the
  // clone, npm, and the mind's own requests keep working under audit.
  await trustEgressCa();
  const adapter = getAdapter(config.harness);
  assertEnvClean(adapter, process.env);

  log(`${label}: cloning ${config.stateRepo}`);
  const baseSha = await cloneState(config);
  // Files the CHASSIS writes into the tree this wake, by path and exact
  // content: the presleep gitleaks pass excludes any staged file still
  // byte-identical to what the chassis wrote (operon#24), so delivered
  // mail and transcripts can never cost the agent its persistence. A file
  // the mind MODIFIES stops matching and is judged in full.
  const chassisWritten = new Map<string, string>();

  // ONE denylist array for the whole wake, shared by reference: the
  // delivery scan, the porch's outbound sweeps, and the presleep gate all
  // see the same list, and a value vaulted DURING the session (the porch
  // pushes it) is swept from that moment on.
  const vault = await pullVaultValues(config);
  if (!vault.ok) {
    log("vault unreachable: vault doors closed this wake, vaulted values missing from the sweep");
    config.vaultUrl = undefined;
    config.vaultToken = undefined;
  }
  const denylist = [...autoDenylist(adapter, config), ...vault.values];
  // Consulted before every transcript flush, porch request, and
  // presleep: a token the harness rotates mid-session joins the list
  // before anything scans against it.
  const credentialWatch = credentialWatchFor(adapter, config, denylist);

  // The wake transcript: everything said from here on (entrypoint lines
  // and the session's own output) ships to the chronicle in redacted
  // chunks, tailable live and mirrored durably. Created only after the
  // denylist is assembled, because the denylist IS the redaction.
  if (config.chronicleUrl && config.chronicleToken) {
    activeShipper = new TranscriptShipper({
      url: config.chronicleUrl,
      token: config.chronicleToken,
      wakeId: config.wakeId,
      agentId: config.agentId,
      denylist,
      log: message => console.log(`[operon] ${message}`),
      beforeFlush: async () => {
        await credentialWatch?.refresh();
      }
    });
    transcriptTee = text => activeShipper?.write(text);
    activeShipper.ready();
    log(`${label}: transcript shipping to the chronicle`);
  }

  // Delivery bookkeeping shared between the wake-start pulls and any
  // mid-wake `operon pull` (the porch's pullFresh below): acks always
  // happen once, after persist, over everything delivered this wake.
  const ackState = {
    inboxIds: new Set<string>(),
    dmUpTo: null as string | null,
    channelUpTo: null as number | null,
    // The LATEST asks delivery token. Each delivery names every unread
    // entry at the time it was handed out, so a later token covers an
    // earlier one and acking the latest is exactly right; acking an
    // older one after it would move nothing backwards either.
    asksDelivery: null as string | null,
    // Task results per MCP server (spec 0014 §3), acked like mail.
    mcpResults: new Map<string, Set<string>>()
  };
  for (const id of await pullInbox(config, chassisWritten, denylist)) {
    ackState.inboxIds.add(id);
  }
  await pullResultsInto(config, chassisWritten, denylist, ackState.mcpResults);
  ackState.dmUpTo = await pullXDms(config, chassisWritten, denylist);
  ackState.channelUpTo = await pullOperatorChannel(config, chassisWritten, denylist);
  const asksAtStart = await pullAsks(config, chassisWritten, denylist);
  if (asksAtStart.deliveryId) ackState.asksDelivery = asksAtStart.deliveryId;
  // What the mind has already been shown (see asks-delivery.ts). Seeded
  // with the wake-start delivery, which is not news that arrived "while
  // you worked".
  const shownAsks = new Map<string, number>();
  newAsks(asksAtStart.delivered, shownAsks);

  // The porch opens before the session and closes after it: the wake's
  // doors exist exactly while a mind is awake to use them.
  // The metered MCP servers' budgets (spec 0014 §2): read once at wake
  // start for the capabilities and the help, and again on demand.
  const budgetCache: { views: McpBudgetView[] } = { views: [] };
  const mcpBudgets = {
    current: () => budgetCache.views,
    refresh: async () => {
      budgetCache.views = await readMcpBudgets(config.mcpServers, config.mcpToken);
      return budgetCache.views;
    }
  };
  const porch = new Porch({
    config,
    stateDir: STATE_DIR,
    denylist,
    mcpBudgets,
    refreshDenylist: async () => {
      await credentialWatch?.refresh();
    },
    log,
    // This colony's real ask ceilings, straight from the Gatekeeper that
    // enforces them, so `operon --help` states numbers rather than
    // guesses at them (undefined when that door is closed).
    askLimits: asksAtStart.limits,
    // Mid-wake input refresh (operon pull): the same pulls and the same
    // ack bookkeeping as wake start. Unacked messages re-deliver (the
    // door forgets nothing until the post-persist ack), so re-writing an
    // inbox file is idempotent and only genuinely NEW ids count.
    // Concurrent pulls SHARE one run; its freshness lands in the
    // unannounced buffer and is DRAINED at response time by the porch,
    // only for a caller that is still connected. One delivery is
    // announced exactly once, to whoever can actually hear it: not
    // twice to overlapping callers, and not into the void when the
    // initiator (say, the hook hitting its timeout) aborted.
    pullFresh() {
      if (!inFlightPull) {
        inFlightPull = doPullFresh().finally(() => {
          inFlightPull = null;
        });
      }
      return inFlightPull;
    },
    drainAnnouncements() {
      const out = { ...unannounced, asks: [...unannounced.asks] };
      unannounced.mail = 0;
      unannounced.results = 0;
      unannounced.dms = 0;
      unannounced.channel = false;
      unannounced.asks.clear();
      return out;
    },
    recreditAnnouncements(counts) {
      unannounced.mail += counts.mail;
      unannounced.results += counts.results ?? 0;
      unannounced.dms += counts.dms;
      unannounced.channel = unannounced.channel || counts.channel;
      for (const id of counts.asks) unannounced.asks.add(id);
    }
  });
  let inFlightPull: Promise<void> | null = null;
  // Asks are buffered as IDS, not a count: several operator actions on
  // one ask while nobody was listening are still one ask to mention.
  const unannounced = { mail: 0, results: 0, dms: 0, channel: false, asks: new Set<string>() };
  async function doPullFresh(): Promise<void> {
    const before = ackState.inboxIds.size;
    for (const id of await pullInbox(config, chassisWritten, denylist)) {
      ackState.inboxIds.add(id);
    }
    unannounced.mail += ackState.inboxIds.size - before;
    unannounced.results += await pullResultsInto(config, chassisWritten, denylist, ackState.mcpResults);
    const dmBefore = ackState.dmUpTo;
    const dmUpTo = await pullXDms(config, chassisWritten, denylist);
    if (dmUpTo !== null) {
      ackState.dmUpTo = dmUpTo;
      if (dmUpTo !== dmBefore) unannounced.dms += 1;
    }
    const channelUpTo = await pullOperatorChannel(config, chassisWritten, denylist);
    if (
      channelUpTo !== null &&
      (ackState.channelUpTo === null || channelUpTo > ackState.channelUpTo)
    ) {
      ackState.channelUpTo = channelUpTo;
      unannounced.channel = true;
    }
    const asks = await pullAsks(config, chassisWritten, denylist);
    if (asks.deliveryId) ackState.asksDelivery = asks.deliveryId;
    for (const id of newAsks(asks.delivered, shownAsks)) unannounced.asks.add(id);
  }
  const porchUrl = await porch.start();
  log(`${label}: porch open at ${porchUrl}`);
  // The outbound proxy forwarder (spec 0004 section 8) lives exactly as
  // long as the porch does: it exists for the session's traffic only.
  let egressProxy: EgressProxy | null = null;
  let proxy: { url: string; direct: string[] } | undefined;
  if (usesProxy(config.egressProxy) || config.egressBlocklist.length > 0) {
    // The chassis's own hosts are derived from THIS config, never listed:
    // a door added later is direct without anyone remembering to say so.
    const direct = directHostsFrom(config);
    egressProxy = new EgressProxy({
      routes: config.egressProxy,
      direct,
      blocked: config.egressBlocklist,
      agentId: config.agentId,
      wakeId: config.wakeId,
      log
    });
    proxy = { url: await egressProxy.start(), direct };
    log(`${label}: outbound proxy forwarder at ${proxy.url}`);
  }

  // The harness home is staged before the probe: a file credential
  // (Codex's login) is what the probe signs in with (spec 0010 §4).
  let probedModel: string;
  let sessionExit: number;
  let usage: WakeUsage | undefined;
  try {
    const staged = await stageHarness(adapter, config, porchUrl, proxy?.url, mcpBudgets);
    const verified = await verifyModel(adapter, config, staged);
    probedModel = verified.degraded
      ? `${verified.answer} (DEGRADED: pinned ${config.model} unavailable)`
      : verified.answer;
    log(`${label}: session starting (harness ${adapter.id}, model ${verified.model})`);
    const session = await runSession(adapter, config, verified.model, verified.degraded, porchUrl, staged, proxy);
    sessionExit = session.exit;
    usage = session.usage;
    await recordUsage(config, adapter.id, usage, verified.model);
  } finally {
    await porch.close();
    await egressProxy?.close();
  }
  log(`${label}: session exited ${sessionExit}`);
  await credentialWatch?.refresh();
  if (credentialWatch?.rewritten) {
    log(
      `mind credential: ${adapter.id} rewrote its login in-container; the rewrite does not carry over ` +
        "(the scheduler refreshes logins itself), so if the next wake fails to sign in, authorize the account again"
    );
  }

  // Change detection runs as the mind uid: a filter it triggers executes
  // unprivileged, so this needs no root and no clean mirror.
  const changes = await stageAndCollect(STATE_DIR, {
    env: { ...sessionBaseEnv(), HOME: mindHome() },
    ...mindSpawnIds(),
    baseSha
  });
  const verification = verifyPresleep(changes.changed, denylist);

  // Generic layer: gitleaks catches secrets nobody listed, judged over the
  // AGENT-introduced changes only (chassis-delivered files were scanned at
  // delivery; unchanged history was scanned when it was pushed). A scanner
  // error fails closed as unscannable: an unscanned push must not happen.
  let gitleaksFailures: PresleepFailure[];
  try {
    const agentIntroduced = excludeChassisWritten(changes.changed, chassisWritten);
    gitleaksFailures = (await runGitleaksOnFiles(agentIntroduced)).map(finding => ({
      code: "secret_found" as const,
      detail: `gitleaks ${finding.ruleId} in ${finding.file}:${finding.startLine}`
    }));
  } catch (error) {
    gitleaksFailures = [
      {
        code: "unscannable",
        detail: `gitleaks failed to run: ${String(error).slice(0, 300)}`
      }
    ];
  }
  verification.failures.push(...gitleaksFailures);
  if (gitleaksFailures.length > 0) {
    verification.ok = false;
    verification.blockPush = true;
  }

  for (const failure of verification.failures) {
    log(`presleep ${failure.code}: ${failure.detail}`);
  }

  if (verification.blockPush) {
    await notify(
      config,
      `${label}: PERSIST WITHHELD, presleep blocked it (${verification.failures
        .map(f => f.code)
        .join(", ")}). Harness ${adapter.id}, model ${probedModel}; ${describeUsage(usage)}. Investigate the container log; nothing was persisted.`
    );
    return 2;
  }

  await persistState(config, changes);
  // Inbox and channel are acked only now, after the state is durably
  // persisted: a wake that failed or was blocked re-delivers both.
  await ackInbox(config, [...ackState.inboxIds]);
  await ackMcpResults(
    config.mcpServers,
    config.mcpToken,
    new Map([...ackState.mcpResults].map(([server, ids]) => [server, [...ids]]))
  );
  await ackXDms(config, ackState.dmUpTo);
  await ackChannel(config, ackState.channelUpTo);
  await ackAsks(config, ackState.asksDelivery);

  const failed = sessionExit !== 0 || !verification.ok;
  const summary = failed
    ? `${label}: finished with problems (session exit ${sessionExit}${
        verification.ok ? "" : `; ${verification.failures.map(f => f.code).join(", ")}`
      }). Harness ${adapter.id}, model ${probedModel}; ${describeUsage(usage)}.`
    : `${label}: completed. Harness ${adapter.id}, model ${probedModel}; ${describeUsage(usage)}.`;
  await notify(config, summary);
  return failed ? 1 : 0;
}

main()
  .then(async code => {
    await activeShipper?.close();
    process.exit(code);
  })
  .catch(async error => {
    const detail = error instanceof CommandError ? error.message : String(error);
    log(`wake failed: ${detail}`);
    // Best-effort notify even when config itself failed to parse.
    try {
      const config = readWakeConfig(process.env);
      await notify(config, `[${config.agentId}] wake ${config.wakeId} crashed: ${detail.slice(0, 500)}`);
    } catch {
      // Config unreadable; the scheduler's monitor() rejection still records the failure.
    }
    await activeShipper?.close().catch(() => undefined);
    process.exit(1);
  });
