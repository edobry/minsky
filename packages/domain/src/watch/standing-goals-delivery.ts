/** The lightweight part of the tool hooks. No database or app imports on an ordinary call. */
import { UUID_RE } from "@minsky/shared/constants";
import { matchesSessionPrompt } from "@minsky/shared/prompt-watermark";
import type { GoalCall } from "./standing-goals-call";
import type { GoalCaller } from "./standing-goals-notice";

export interface GoalSignal extends GoalCaller {
  chat: string;
  goalId: string;
  key: string;
}

interface SignalIndex {
  marks?: Record<string, string>;
  lastLookMs?: number;
  validUntilMs?: number;
  signals?: GoalSignal[];
}

/** The on-disk index is a hint. A successful match still needs a fresh read. */
export function selectSignal(
  index: SignalIndex,
  caller: GoalCaller,
  nowMs: number
): GoalSignal | null {
  if (
    !Array.isArray(index?.signals) ||
    typeof index.lastLookMs !== "number" ||
    typeof index.validUntilMs !== "number" ||
    !(index.lastLookMs <= nowMs && nowMs <= index.validUntilMs)
  )
    return null;
  const matches = index.signals.filter(
    (s) =>
      s?.app === caller.app &&
      s.conversationId === caller.conversationId &&
      typeof s.key === "string" &&
      typeof s.chat === "string" &&
      typeof s.goalId === "string" &&
      index.marks?.[s.chat] === s.goalId
  );
  return matches.length === 1 ? (matches[0] ?? null) : null;
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

/** Claude passes the blocks directly. Some wrappers preserve the outer result instead. */
function wakeBlocks(response: unknown): unknown[] {
  const blocks = Array.isArray(response) ? response : object(response).content;
  return Array.isArray(blocks) ? blocks : [];
}

/** Check the native PostToolUse response. A row drained in the server is insufficient. */
export function hasWakeResult(
  response: unknown,
  signal: GoalSignal,
  agent: string,
  body: string
): boolean {
  for (const block of wakeBlocks(response)) {
    const item = object(block);
    if (item?.type !== "text" || typeof item.text !== "string") continue;
    const lines = item.text.trim().split("\n");
    if (!lines[0]?.startsWith("<wake-events ") || lines.at(-1) !== "</wake-events>") continue;
    for (const line of lines.slice(1, -1)) {
      try {
        const row = JSON.parse(line);
        if (
          row?.kind === "goal.standstill" &&
          row.agentId === agent &&
          row.askId === signal.key &&
          row.parentTaskId === signal.goalId &&
          row.reviewAuthor === "minsky:main-goal-check" &&
          row.reviewBody === body
        )
          return true;
      } catch {
        // intentional-swallow: a partial result cannot confirm a delivery.
      }
    }
  }
  return false;
}

/** Only the exact, server-issued context in the current thread after the offer is a receipt.
 * Codex 0.179 records HookAdditionalContext as a developer input_text, without wrappers.
 * The caller supplies only the bounded tail of that thread since this offer.
 */
export function hasCodexReceipt(
  tail: string,
  text: string,
  offeredMs: number,
  nowMs: number
): boolean {
  for (const line of tail.split("\n")) {
    if (!line.includes('"developer"') || !line.includes('"response_item"')) continue;
    try {
      const row = JSON.parse(line);
      const at = Date.parse(row?.timestamp);
      const item = row?.payload;
      if (
        row?.type === "response_item" &&
        at >= offeredMs &&
        at <= nowMs &&
        item?.type === "message" &&
        item.role === "developer" &&
        item.content?.some(
          (part: { type: string; text: string }) => part.type === "input_text" && part.text === text
        )
      )
        return true;
    } catch {
      // intentional-swallow: a partial or malformed entry supplies no evidence.
    }
  }
  return false;
}

/** Native hook data only. Neither a workspace id nor arbitrary task mentions identify a start. */
export function goalInvocation(
  input: unknown,
  index: SignalIndex,
  nowMs: number
): { signal: GoalSignal; call: GoalCall } | null {
  const raw = object(input);
  const { session_id, tool_name, hook_event_name, tool_response, turn_id } = raw;
  if (
    raw.agent_id != null ||
    typeof session_id !== "string" ||
    !UUID_RE.test(session_id) ||
    typeof tool_name !== "string"
  )
    return null;
  const app =
    typeof turn_id === "string" && turn_id ? "codex" : turn_id === undefined ? "claude" : null;
  if (!app) return null;
  const signal = selectSignal(index, { app, conversationId: session_id }, nowMs);
  if (!signal) return null;

  if (hook_event_name === "PostToolUse") {
    if (!tool_name.startsWith("mcp__minsky__")) return null;
    if (app === "claude") {
      const wake = wakeBlocks(tool_response).some((block) => {
        const { type, text } = object(block);
        return (
          type === "text" &&
          typeof text === "string" &&
          text.trimStart().startsWith("<wake-events ") &&
          text.includes(signal.key)
        );
      });
      if (!wake) return null;
    }
    return { signal, call: { event: "result", response: tool_response } };
  }
  if (hook_event_name !== "PreToolUse") return null;
  const args = object(raw.tool_input);
  let task: unknown;
  if (tool_name === "mcp__minsky__session_start") task = args.task ?? args.taskId;
  else if (tool_name === "mcp__minsky__tasks_dispatch") task = args.taskId;
  else if (app === "claude" && (tool_name === "Agent" || tool_name === "Task")) {
    const { prompt } = args;
    // Only the fixed header of renderCommonHeader, with the checksum of the full prompt.
    if (typeof prompt !== "string" || !matchesSessionPrompt(prompt)) return null;
    task =
      /^You are working in Minsky session [^\n]+\n\nUse the session-scoped file tools[^\n]*\n\nTask (mt#\d+): /.exec(
        prompt
      )?.[1];
  }
  if (typeof task !== "string" || !/^mt#[1-9]\d*$/.test(task)) return null;
  return { signal, call: { event: "start", taskId: task } };
}
