#!/usr/bin/env bun
// SessionStart hook: record this conversation's identity, after a compaction
// hand the chat its goal and limits again, then bootstrap the remote session
// environment (the last only in remote/web sessions).

import { existsSync } from "fs";
import { execSync, readInput, writeOutput } from "./types";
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
async function addCompactionContext(input: StartInput | null): Promise<void> {
  if (input?.source !== "compact") return;
  const off = (process.env["MINSKY_HOOK_OVERRIDE"] ?? "")
    .split(",")
    .map((name) => name.trim().toLowerCase());
  if (off.includes("compaction-note-context") || off.includes("all")) return;
  try {
    // Loaded only here: every other start has no use for the note's code.
    const { compactionNoteContext } = await import("./compaction-note-context");
    const output = await compactionNoteContext(input);
    if (output) writeOutput(output);
  } catch {
    // intentional-swallow: the module logs its own failures. One that it could
    // not log (it did not load) must still leave the chat a normal start.
  }
}

const input = await readStartInput();
recordConversationMapping(input);
await addCompactionContext(input);

// Only run in remote (web) sessions
if (process.env.CLAUDE_CODE_REMOTE !== "true") {
  process.exit(0);
}

// eslint-disable-next-line @typescript-eslint/no-non-null-assertion
process.chdir(process.env.CLAUDE_PROJECT_DIR!);

// Install Node dependencies if node_modules is missing or incomplete
// Uses bun install (not bun install --frozen-lockfile) to leverage cached container state
if (!existsSync("node_modules") || !existsSync("node_modules/winston")) {
  execSync(["bun", "install"]);
}

// Install gitleaks for secret scanning (required by pre-commit hook)
const whichResult = execSync(["which", "gitleaks"]);
if (whichResult.exitCode !== 0) {
  const GITLEAKS_VERSION = "8.21.2";
  const url = `https://github.com/gitleaks/gitleaks/releases/download/v${GITLEAKS_VERSION}/gitleaks_${GITLEAKS_VERSION}_linux_x64.tar.gz`;
  execSync(["curl", "-sSL", "-o", "/tmp/gitleaks.tar.gz", url]);
  execSync(["tar", "xzf", "/tmp/gitleaks.tar.gz", "-C", "/tmp", "gitleaks"]);
  execSync(["mv", "/tmp/gitleaks", "/usr/local/bin/gitleaks"]);
  execSync(["rm", "-f", "/tmp/gitleaks.tar.gz"]);
}
