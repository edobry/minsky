#!/usr/bin/env bun
import { readInput } from "./types";
import type { ToolHookInput } from "./types";
import { appendFileSync, closeSync, openSync, writeSync } from "fs";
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

/**
 * Why this invocation must write no session label, or null when it may.
 *
 * mt#5289: the label file is keyed on `session_id`, which a subagent's hook
 * payload shares with its parent conversation, so a subagent's `session_start`
 * used to retitle the PARENT. A subagent's payload carries `agent_id`.
 */
export function labelSkipReason(input: Pick<ToolHookInput, "agent_id">): string | null {
  return input.agent_id ? `subagent session_start (agent_id ${input.agent_id})` : null;
}

/**
 * One line of the label file. APPENDED, not overwritten (mt#5289): a turn that
 * starts several workspaces leaves several lines, and `auto-session-title.ts`
 * titles the conversation only when they name a single task.
 */
export function sessionLabelLine(taskId: string, title: string): string {
  return `${JSON.stringify({ taskId, title })}\n`;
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
  let title = taskId;
  try {
    const minskyPath = "minsky";
    const pathPrefix = `/opt/homebrew/bin:/usr/local/bin:${process.env.PATH || ""}`;

    const result = Bun.spawnSync([minskyPath, "tasks", "get", taskId, "--json"], {
      // Fail-fast Postgres connect (mt#2982) — same injection as execWithPath
      // in types.ts; this spawn has no timeout, so a hanging DB would
      // otherwise stall the hook to its host cap.
      env: {
        MINSKY_PERSISTENCE_POSTGRES_CONNECT_TIMEOUT: "2",
        ...process.env,
        PATH: pathPrefix,
      },
      stdout: "pipe",
      stderr: "pipe",
    });

    if (result.exitCode === 0) {
      const output = result.stdout.toString().trim();
      if (output) {
        const taskData = JSON.parse(output) as { task?: { title?: string }; title?: string };
        const taskTitle = taskData.task?.title ?? taskData.title;
        if (taskTitle) {
          title = taskTitle;
        }
      }
    }
  } catch {
    // Silently fall back to using taskId as title
  }

  // Emit iTerm2 escape sequences
  emitITermEscapes(taskId, title);

  // Write state file for auto-session-title hook
  const labelFile = `/tmp/claude-session-label-${sessionId}.json`;
  try {
    appendFileSync(labelFile, sessionLabelLine(taskId, title), "utf8");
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
