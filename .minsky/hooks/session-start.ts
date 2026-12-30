#!/usr/bin/env bun
// SessionStart hook: record this conversation's identity, after a compaction
// hand the chat its goal and limits again, then bootstrap the remote session
// environment and join it to the private Tailnet (the last two only in
// remote/web sessions). A machine with no Tailnet key asks the Mac for one in
// the background.

import { closeSync, existsSync, openSync } from "fs";
import { join } from "path";
import { type TailnetResult } from "../../scripts/cloud-workspace/claude-tailnet";
import { type ExecResult, execSync, readInput, writeOutput } from "./types";
import {
  resolveHarnessPid,
  writeConversationMapping,
} from "../../packages/shared/src/conversation-pid-map";

interface StartInput {
  session_id?: string;
  source?: string;
  transcript_path?: string;
  agent_id?: string;
}

/** The hook's input. It can be read once only, so both users below are handed it. */
async function readStartInput(): Promise<StartInput | null> {
  try {
    return await readInput<StartInput>();
  } catch {
    // intentional-swallow: without input there is no chat to record and none
    // to hand anything; the remote bootstrap below needs no input.
    return null;
  }
}

/**
 * mt#3900: record `<harness pid> → conversation id` so the MCP stdio proxy can
 * attribute calls to the CURRENT conversation.
 *
 * The proxy reads `CLAUDE_CODE_SESSION_ID` once at spawn, and `/clear`, resume
 * and fork all change the conversation WITHOUT respawning MCP servers — so
 * without this the proxy keeps stamping the pre-switch conversation onto every
 * tool call, and presence claims record an agent's own work under a stranger's
 * id. ADR-006 §Layer 3 names this hook as the remedy.
 *
 * Runs BEFORE the remote-only guard below on purpose: this is needed in LOCAL
 * sessions, which is where `/clear` happens. Placing it after the guard would
 * make it dead code in the only environment it matters for.
 *
 * Fires on every `source` (`startup`, `resume`, `clear`, `compact`, `fork`)
 * rather than filtering to the switch-shaped ones — filtering is how the next
 * switch mode gets missed, and rewriting an unchanged value costs nothing.
 *
 * Never throws and never blocks: a hook must not fail the event it observes.
 */
function recordConversationMapping(input: StartInput | null): void {
  try {
    const conversationId = input?.session_id;
    if (typeof conversationId !== "string" || conversationId.length === 0) return;

    const harnessPid = resolveHarnessPid();
    if (harnessPid === null) return;

    writeConversationMapping(harnessPid, conversationId, input?.source);
  } catch {
    // intentional-swallow: identity recording is best-effort. A failure means
    // the proxy falls back to the spawn-time env value — the pre-mt#3900
    // behavior — which is degraded but never wrong-by-fabrication.
  }
}

/**
 * After a compaction, hand the chat its goal, limits and the person's own words
 * (`compaction-note-context.ts`). Before the remote-only guard, like the
 * mapping above: compactions happen in local chats.
 *
 * Never throws and never blocks: a start with nothing added is the fallback.
 * Off: `MINSKY_HOOK_OVERRIDE=compaction-note-context` (or `all`), read here.
 */
async function compactionContext(input: StartInput | null): Promise<string | null> {
  if (input?.source !== "compact") return null;
  const off = (process.env["MINSKY_HOOK_OVERRIDE"] ?? "")
    .split(",")
    .map((name) => name.trim().toLowerCase());
  if (off.includes("compaction-note-context") || off.includes("all")) return null;
  try {
    // Loaded only here: every other start has no use for the note's code.
    const { compactionNoteContext } = await import("./compaction-note-context");
    const output = await compactionNoteContext(input);
    return output?.hookSpecificOutput?.additionalContext ?? null;
  } catch {
    // intentional-swallow: the module logs its own failures. One that it could
    // not log (it did not load) must still leave the chat a normal start.
    return null;
  }
}

export interface CloudBootstrapDeps {
  exists(path: string): boolean;
  exec(command: string[], timeoutMs: number): ExecResult;
  joinTailnet(): Promise<TailnetResult>;
  env: Record<string, string | undefined>;
  /** Start asking the Mac for a key, in a process that goes on after the hook ends. */
  startEnrollment(): Promise<void>;
}

const EXCHANGE_SCRIPT = join(
  import.meta.dir,
  "../../scripts/cloud-workspace/claude-tailnet-exchange.ts"
);

const realCloudDeps: CloudBootstrapDeps = {
  exists: existsSync,
  exec: (command, timeout) => execSync(command, { timeout }),
  // Loaded only here: a local start has no use for the Tailnet code.
  joinTailnet: async () =>
    (await import("../../scripts/cloud-workspace/claude-tailnet")).joinTailnet(),
  env: process.env,
  startEnrollment: async () => {
    const { realTailnetDeps } = await import("../../scripts/cloud-workspace/claude-tailnet");
    const { files, stateDir } = realTailnetDeps();
    files.makePrivateDir(stateDir);
    const log = openSync(join(stateDir, "enroll.log"), "w", 0o600);
    try {
      // In a session of its own, like the daemon, so the end of the hook does not end it.
      Bun.spawn(["setsid", process.execPath, EXCHANGE_SCRIPT, "enroll"], {
        env: process.env,
        stdin: "ignore",
        stdout: log,
        stderr: log,
      }).unref();
    } finally {
      closeSync(log);
    }
  },
};

// Together with the Tailnet's own limits these stay below the 600 seconds that
// Claude Code gives this hook, with room for the lookup after a compaction.
// `claude-tailnet.test.ts` adds them up.
const BUN_INSTALL_LIMIT_MS = 180_000;
const GITLEAKS_DOWNLOAD_LIMIT_MS = 30_000;
const LOCAL_COMMAND_LIMIT_MS = 10_000;

function outcome(result: ExecResult): string {
  return result.timedOut ? "it reached its time limit" : `exit code ${result.exitCode}`;
}

/** Install Gitleaks for secret scanning (the pre-commit hook needs it). */
function gitleaksFailure(deps: CloudBootstrapDeps): string | null {
  if (deps.exec(["which", "gitleaks"], LOCAL_COMMAND_LIMIT_MS).exitCode === 0) return null;
  const GITLEAKS_VERSION = "8.21.2";
  const url = `https://github.com/gitleaks/gitleaks/releases/download/v${GITLEAKS_VERSION}/gitleaks_${GITLEAKS_VERSION}_linux_x64.tar.gz`;
  const archive = "/tmp/gitleaks.tar.gz";
  const steps: [string, string[], number][] = [
    ["download", ["curl", "-fsSL", "-o", archive, url], GITLEAKS_DOWNLOAD_LIMIT_MS],
    ["unpack", ["tar", "xzf", archive, "-C", "/tmp", "gitleaks"], LOCAL_COMMAND_LIMIT_MS],
    ["install", ["mv", "/tmp/gitleaks", "/usr/local/bin/gitleaks"], LOCAL_COMMAND_LIMIT_MS],
  ];
  let failure: string | null = null;
  for (const [step, command, limit] of steps) {
    const result = deps.exec(command, limit);
    if (result.exitCode === 0) continue;
    failure = `Gitleaks could not be installed (${step}, ${outcome(result)}). The commit hook needs it.`;
    break;
  }
  deps.exec(["rm", "-f", archive], LOCAL_COMMAND_LIMIT_MS);
  return failure;
}

/** Not waited for: the answer can take minutes. Says which of the two happened. */
async function askForKey(deps: CloudBootstrapDeps): Promise<string> {
  try {
    await deps.startEnrollment();
  } catch {
    // The error is not passed on: it may quote the environment.
    return "This machine could not start asking the Mac for a Tailnet key.";
  }
  return (
    "This machine is now asking the Mac for a Tailnet key in the background; " +
    "what became of it is written to ~/.cache/minsky-cloud-tailnet/enroll-status.json."
  );
}

/**
 * Prepare a cloud machine and say what the worker has to know: every step that
 * failed, and whether live Minsky can be reached. Command output is not
 * repeated, because it may quote the environment. Never throws.
 */
export async function bootstrapCloudMachine(
  deps: CloudBootstrapDeps = realCloudDeps
): Promise<string> {
  const lines: string[] = [];

  // Install Node dependencies if node_modules is missing or incomplete
  // Uses bun install (not bun install --frozen-lockfile) to leverage cached container state
  if (!deps.exists("node_modules") || !deps.exists("node_modules/winston")) {
    const result = deps.exec(["bun", "install"], BUN_INSTALL_LIMIT_MS);
    if (result.exitCode !== 0) {
      lines.push(`\`bun install\` failed (${outcome(result)}). Tests and commit hooks need it.`);
    }
  }

  const gitleaks = gitleaksFailure(deps);
  if (gitleaks !== null) lines.push(gitleaks);

  let noKey = false;
  try {
    const tailnet = await deps.joinTailnet();
    lines.push(tailnet.message);
    noKey = tailnet.status === "no-key";
  } catch {
    // The error is not passed on: this step works with a key.
    lines.push("The Tailnet step broke off with an error, so live Minsky is not available.");
  }
  // Only where the Cockpit's address is set: a checkout of this public repository in somebody
  // else's environment never asks.
  if (noKey && deps.env["MINSKY_CLOUD_COCKPIT_URL"]?.trim()) {
    lines.push(await askForKey(deps));
  }
  return lines.join("\n");
}

/**
 * What Claude Code passes on of one hook's text, in characters. Of a longer text
 * it passes on only the start (code.claude.com/docs/en/hooks).
 */
const HOOK_TEXT_LIMIT = 10_000;
const BETWEEN = "\n\n";

/**
 * All text for the chat's start. A hook may print one JSON object, so it is
 * joined here. The compaction text comes first and is never cut: it may use most
 * of the limit (`TEXT_LIMIT` in `after-compaction.ts`), and the cloud text gets
 * the room that is left. A bootstrap that breaks costs neither.
 */
export async function startContext(
  env: Record<string, string | undefined>,
  compaction: () => Promise<string | null>,
  bootstrap: () => Promise<string>
): Promise<string | null> {
  const note = await compaction();
  // Only in remote (web) sessions
  if (env["CLAUDE_CODE_REMOTE"] !== "true") return note;

  let cloud: string;
  try {
    cloud = await bootstrap();
  } catch {
    // The error is not passed on: it may quote the environment.
    cloud =
      "This cloud machine could not be prepared: the start hook broke off with an error, " +
      "so live Minsky is not available.";
  }
  if (!note) return cloud.slice(0, HOOK_TEXT_LIMIT) || null;
  const room = Math.max(0, HOOK_TEXT_LIMIT - note.length - BETWEEN.length);
  return [note, cloud.slice(0, room)].filter(Boolean).join(BETWEEN);
}

async function main(): Promise<void> {
  const input = await readStartInput();
  recordConversationMapping(input);
  const additionalContext = await startContext(
    process.env,
    () => compactionContext(input),
    async () => {
      const projectDir = process.env["CLAUDE_PROJECT_DIR"];
      if (projectDir) process.chdir(projectDir);
      return bootstrapCloudMachine();
    }
  );
  if (additionalContext === null) return;
  // Resolved once the text has left this process, because the exit below drops what has not.
  await new Promise<void>((written) => {
    writeOutput(
      { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext } },
      { writeImpl: (text) => process.stdout.write(text, () => written()) }
    );
  });
}

if (import.meta.main) {
  try {
    await main();
  } catch {
    // intentional-swallow: a start hook that fails must still leave the chat a normal start.
  } finally {
    // Not left to the runtime, which waits for everything that is still open. A database
    // lookup that was given up after its five seconds may stay open much longer, and the
    // chat would wait with it. The Tailnet daemon has a session of its own and goes on.
    process.exit(0);
  }
}
