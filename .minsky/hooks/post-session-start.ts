#!/usr/bin/env bun
import { readInput } from "./types";
import type { ToolHookInput } from "./types";
import {
  appendFileSync,
  closeSync,
  openSync,
  readdirSync,
  readFileSync,
  statSync,
  writeSync,
} from "fs";
import { join } from "path";
import { safeTruncate } from "../../src/utils/safe-truncate";

const COLORS: [number, number, number][] = [
  [86, 182, 194], // teal
  [210, 144, 52], // amber
  [138, 118, 206], // purple
  [92, 190, 93], // green
  [219, 104, 107], // coral
  [72, 152, 218], // blue
  [204, 168, 82], // gold
  [176, 108, 180], // magenta
  [108, 189, 152], // mint
  [218, 136, 78], // orange
];

function getColorForTaskId(taskId: string): [number, number, number] {
  // Extract numeric portion from taskId (e.g., "mt#843" -> 843)
  const match = taskId.match(/\d+/);
  const num = match ? parseInt(match[0], 10) : 0;
  const color = COLORS[num % COLORS.length];
  const fallback: [number, number, number] = [255, 255, 255];
  return color ?? fallback;
}

function emitITermEscapes(taskId: string, title: string): void {
  const termProgram = process.env.TERM_PROGRAM;
  const lcTerminal = process.env.LC_TERMINAL;

  if (termProgram !== "iTerm.app" && lcTerminal !== "iTerm2") {
    return;
  }

  // Skip if running as a subagent (shares parent terminal)
  if (process.env.CLAUDE_AGENT_ID) {
    return;
  }

  const shortTitle = title.length > 50 ? `${safeTruncate(title, 47, "head")}...` : title;
  const tabLabel = `${taskId} — ${shortTitle}`;

  // Set tab title via OSC 1 and tab color via OSC 6
  const [r, g, b] = getColorForTaskId(taskId);
  const ttyEscapes =
    `\x1b]1;${tabLabel}\x07` +
    `\x1b]6;1;bg;red;brightness;${r}\x07` +
    `\x1b]6;1;bg;green;brightness;${g}\x07` +
    `\x1b]6;1;bg;blue;brightness;${b}\x07`;

  try {
    // Write escape sequences directly to /dev/tty
    const ttyFd = openSync("/dev/tty", "w");
    writeSync(ttyFd, ttyEscapes);
    closeSync(ttyFd);
  } catch {
    // Silently ignore if /dev/tty is not available
  }
}

/** A subagent transcript older than this cannot be the one that just called session_start. */
const SUBAGENT_TRANSCRIPT_RECENCY_MS = 15 * 60 * 1000;

/**
 * Whether `toolUseId` appears in a recently-written transcript under
 * `<transcript dir>/<session>/subagents/` — positive evidence that a subagent,
 * not the conversation itself, made the call. Any read failure answers false,
 * which falls back to the pre-mt#5289 behaviour (label written).
 */
export function toolUseInSubagentTranscript(
  transcriptPath: string,
  toolUseId: string,
  nowMs: number = Date.now()
): boolean {
  const subagentDir = join(transcriptPath.replace(/\.jsonl$/, ""), "subagents");
  try {
    for (const name of readdirSync(subagentDir)) {
      if (!name.endsWith(".jsonl")) continue;
      const file = join(subagentDir, name);
      if (nowMs - statSync(file).mtimeMs > SUBAGENT_TRANSCRIPT_RECENCY_MS) continue;
      if (readFileSync(file, "utf8").includes(`"${toolUseId}"`)) return true;
    }
  } catch {
    // intentional-swallow: no subagents directory (the common case) or an unreadable file means "no evidence of a subagent"
  }
  return false;
}

/**
 * Why this invocation must write no session label, or null when it may.
 *
 * mt#5289: the label file is keyed on `session_id`, which a subagent's hook
 * payload shares with its parent conversation, so a subagent's `session_start`
 * would retitle the PARENT. Whether a subagent's PostToolUse payload carries
 * `agent_id` has not been observed directly, so four independent signals are
 * checked and any one suffices.
 */
export function labelSkipReason(
  input: Pick<ToolHookInput, "agent_id" | "transcript_path" | "tool_use_id">,
  env: Record<string, string | undefined> = process.env,
  nowMs: number = Date.now()
): string | null {
  if (input.agent_id) return `subagent session_start (agent_id ${input.agent_id})`;
  if (env.CLAUDE_AGENT_ID) return `subagent session_start (CLAUDE_AGENT_ID ${env.CLAUDE_AGENT_ID})`;
  const transcriptPath = input.transcript_path;
  if (!transcriptPath) return null;
  if (transcriptPath.includes("/subagents/")) {
    return "subagent session_start (transcript_path is a subagent transcript)";
  }
  if (input.tool_use_id && toolUseInSubagentTranscript(transcriptPath, input.tool_use_id, nowMs)) {
    return `subagent session_start (tool_use_id ${input.tool_use_id} found in a subagent transcript)`;
  }
  return null;
}

/**
 * One record of the label file. APPENDED, not overwritten (mt#5289): a turn
 * that starts several workspaces leaves several records, and
 * `auto-session-title.ts` titles the conversation only when they name a single
 * task. The leading newline keeps a record boundary after a label written
 * without a trailing one — the cockpit writer's single-object form.
 */
export function sessionLabelLine(taskId: string, title: string): string {
  return `\n${JSON.stringify({ taskId, title })}\n`;
}

export type TaskTitleLookup = { ok: true; title: string } | { ok: false; reason: string };

const LOOKUP_REASON_MAX_CHARS = 200;

/**
 * Interpret a `minsky tasks get <id> --json` run. Any outcome other than a
 * parsed, non-empty title is a failure with a reason (mt#5347).
 */
export function parseTaskTitleLookup(
  exitCode: number | null,
  stdout: string,
  stderr: string
): TaskTitleLookup {
  if (exitCode !== 0) {
    const firstLine = stderr.trim().split("\n")[0] ?? "";
    const detail = firstLine ? `: ${safeTruncate(firstLine, LOOKUP_REASON_MAX_CHARS, "head")}` : "";
    return { ok: false, reason: `exit ${exitCode ?? "signal"}${detail}` };
  }
  const output = stdout.trim();
  if (!output) return { ok: false, reason: "empty output" };
  let data: { task?: { title?: unknown }; title?: unknown };
  try {
    data = JSON.parse(output) as typeof data;
  } catch {
    return { ok: false, reason: "unparseable output" };
  }
  const title = data.task?.title ?? data.title;
  if (typeof title !== "string" || !title.trim()) {
    return { ok: false, reason: "no title in output" };
  }
  return { ok: true, title };
}

async function main(): Promise<void> {
  const input = await readInput<ToolHookInput>();

  const skipReason = labelSkipReason(input);
  if (skipReason) {
    // Named skip, like the no-task-id skip below: a bare exit is
    // indistinguishable from "ran fine, nothing to label". The iTerm escapes
    // are skipped too — a subagent shares its parent's terminal tab.
    process.stderr.write(`[post-session-start] skipped: ${skipReason} — no label emitted\n`);
    process.exit(0);
  }

  // Resolve the task id, preferring the result payload but NOT depending on it.
  //
  // mt#3182: this hook previously read the task id only from
  // `tool_result.session.taskId` and exited at `if (!toolResult)` otherwise. The
  // harness's PostToolUse payload for session_start does not carry `tool_result`
  // in that parsed shape, so this hook exited silently on every invocation and
  // has never produced its iTerm labels or its `/tmp/claude-session-label-*.json`
  // state file (zero such files existed on the dev machine when this was found).
  // `tool_input` DOES reliably carry the task, so fall back to it.
  const toolResult = input.tool_result as Record<string, unknown> | undefined;

  // session_start returns { success, session: { sessionId, repoUrl, repoName, taskId }, ... }
  const sessionData = toolResult?.session as Record<string, unknown> | undefined;
  const params = (input.tool_input ?? {}) as Record<string, unknown>;
  const taskIdFromParams =
    typeof params.taskId === "string" && params.taskId
      ? params.taskId
      : typeof params.task === "string" && params.task
        ? params.task
        : "";
  const taskId = (sessionData?.taskId as string) || taskIdFromParams;
  const sessionId = input.session_id;

  if (!taskId) {
    // NAMED skip, not a bare exit (PR #2290 R1). A silent `process.exit(0)`
    // here is precisely how this hook's mt#3182 regression stayed invisible
    // for a day: it is indistinguishable from "ran fine, nothing to label."
    process.stderr.write(
      "[post-session-start] skipped: no task id in tool_result.session.taskId or tool_input.task/taskId — no label emitted\n"
    );
    process.exit(0);
  }

  // Fetch task title via minsky CLI
  // Homebrew's bin dirs are APPENDED as a fallback for a minimal hook PATH, not
  // prepended: the caller's PATH decides which `minsky` runs (mt#5347).
  const lookupPath = `${process.env.PATH || ""}:/opt/homebrew/bin:/usr/local/bin`;
  let lookup: TaskTitleLookup;
  try {
    const result = Bun.spawnSync(["minsky", "tasks", "get", taskId, "--json"], {
      // Fail-fast Postgres connect (mt#2982) — same injection as execWithPath
      // in types.ts; this spawn has no timeout, so a hanging DB would
      // otherwise stall the hook to its host cap.
      env: {
        MINSKY_PERSISTENCE_POSTGRES_CONNECT_TIMEOUT: "2",
        ...process.env,
        PATH: lookupPath,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    lookup = parseTaskTitleLookup(
      result.exitCode,
      result.stdout.toString(),
      result.stderr.toString()
    );
  } catch (err) {
    lookup = {
      ok: false,
      reason: `spawn failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  // The iTerm tab still gets the bare task id when the lookup failed: a tab
  // label is replaced on the next session_start, unlike a conversation title.
  emitITermEscapes(taskId, lookup.ok ? lookup.title : taskId);

  if (!lookup.ok) {
    // mt#5347: a failed lookup used to fall back to `title = taskId`, producing
    // a "mt#N — mt#N" conversation title that replaced a usable one, with the
    // failure discarded.
    process.stderr.write(
      `[post-session-start] skipped: title lookup for ${taskId} failed (${lookup.reason}) — no label emitted\n`
    );
    process.exit(0);
  }

  // Write state file for auto-session-title hook
  const labelFile = `/tmp/claude-session-label-${sessionId}.json`;
  try {
    appendFileSync(labelFile, sessionLabelLine(taskId, lookup.title), "utf8");
  } catch {
    // Silently ignore write errors
  }

  process.exit(0);
}

// Entrypoint guard (mt#5289): importing this module for its exported helpers
// must not read stdin; same gate as `auto-session-title.ts` (mt#2835).
if (import.meta.main) {
  main().catch(() => process.exit(0));
}
