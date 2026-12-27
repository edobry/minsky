/** One hook invocation. The fast filter never grants authority. Check again before each write. */
import type { GoalReading } from "./standing-goals";
import { MAX_META_LINE_CHARS } from "../capacity/collector";
import { findCodexRollout, MAX_TAIL_BYTES, type LocalFs } from "../capacity/local-sources";
import { hasCodexReceipt, hasWakeResult, type GoalSignal } from "./standing-goals-delivery";
import {
  considerStart,
  noticeRecipient,
  noticeState,
  parseStandstillKey,
  priorityLine,
} from "./standing-goals-notice";
import type { ToldRecord } from "./standing-goals-speak";

export type GoalCall = { event: "result"; response: unknown } | { event: "start"; taskId: string };

export interface GoalReply {
  context?: string;
  deny?: string;
  /** Further PostToolUse calls need not check this key. Starts always check again. */
  received?: boolean;
}

export interface GoalCallDeps {
  read(): Promise<{ goal: GoalReading; record: ToldRecord } | null>;
  current(goal: GoalReading): Promise<boolean>;
  receipt(text: string, offeredMs: number): Promise<boolean>;
  advance(
    record: ToldRecord,
    action: "offer" | "receive" | "pause",
    nowMs: number
  ): Promise<boolean>;
}

export async function handleGoalCall(
  signal: GoalSignal,
  call: GoalCall,
  deps: GoalCallDeps,
  nowMs: number
): Promise<GoalReply> {
  const found = await deps.read();
  if (!found) return {};
  const { goal, record } = found;
  const key = parseStandstillKey(record.key);
  if (
    !key ||
    !record.rowId ||
    !record.body ||
    !record.agent ||
    record.paused ||
    signal.key !== record.key ||
    key.goalId !== goal.id ||
    signal.goalId !== goal.id ||
    signal.chat !== goal.chat ||
    key.conversationId !== noticeRecipient(goal) ||
    signal.conversationId !== goal.conversationId ||
    signal.app !== (goal.owner?.app ?? "claude") ||
    key.sinceMs > record.toldMs
  )
    return {};
  const state = noticeState(goal, record, nowMs);
  if (state.kind !== "pending" || state.missing) return {};

  // Codex MCP clients may share a server process. Never promote that process to a chat.
  // The native tool hook is already in the addressed conversation, identified by its host.
  const context = `${record.body}\nIf other work goes first, put "${priorityLine(record)} <reason>" at the top of ${goal.id}'s spec. Goal receipt ${record.rowId}.`;
  const codex = goal.owner?.app === "codex";
  let confirmed = record;
  if (record.receivedMs === undefined) {
    if (record.pickedUpMs === null) {
      if (
        codex &&
        call.event === "result" &&
        (await deps.current(goal)) &&
        (await deps.advance(record, "offer", nowMs))
      )
        return { context };
      return {};
    }
    const seen =
      call.event === "result" && hasWakeResult(call.response, signal, record.agent, record.body);
    if (!seen && !(codex && (await deps.receipt(context, record.pickedUpMs)))) return {};
    if (!(await deps.current(goal)) || !(await deps.advance(record, "receive", nowMs))) return {};
    confirmed = { ...record, receivedMs: nowMs };
  }
  if (call.event === "result") return { received: true };
  const deny = await considerStart(
    { goal, record: confirmed, caller: signal, taskId: call.taskId, nowMs },
    async (row) => (await deps.current(goal)) && (await deps.advance(row, "pause", nowMs))
  );
  return deny ? { deny } : {};
}

/** Read a bounded tail only after an offer in this exact Codex chat. Refuse ambiguous files. */
export async function readCodexReceipt(
  fs: LocalFs,
  root: string,
  id: string,
  context: string,
  offeredMs: number,
  signal: AbortSignal,
  nowMs: number
): Promise<boolean> {
  const path = await findCodexRollout(root, id, fs, signal);
  const header = await fs.read(path, { from: "start", maxBytes: MAX_META_LINE_CHARS });
  const end = header.text.indexOf("\n");
  if (end < 0) return false;
  const meta = JSON.parse(header.text.slice(0, end));
  if (meta?.type !== "session_meta" || meta.payload?.id !== id) return false;
  const tail = await fs.read(path, { from: "end", maxBytes: MAX_TAIL_BYTES });
  return hasCodexReceipt(tail.text, context, offeredMs, nowMs);
}
