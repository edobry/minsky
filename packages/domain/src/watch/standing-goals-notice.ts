/** What became of the exact steps named in a standstill notice. */
import { clock } from "./hourly-watch";
import type { GoalReading } from "./standing-goals";
import type { ToldRecord } from "./standing-goals-speak";
import { sameOwner, type GoalOwnerApp } from "./supervisor-register";

export type NoticeState =
  | { kind: "unbound" }
  | { kind: "answered" }
  | { kind: "priority"; reason: string }
  | { kind: "pending"; missing: boolean };

/** Distinguish successive terms of the same holder, including a transfer across apps. */
export function noticeRecipient(
  goal: Pick<GoalReading, "conversationId" | "owner">
): string | null {
  const { conversationId, owner } = goal;
  if (!conversationId) return null;
  return owner
    ? `${conversationId}:${owner.app}:${owner.area}:${Date.parse(owner.since)}`
    : conversationId;
}

export function priorityLine(record: ToldRecord): string {
  return `Priority ${record.toldMs}:`;
}

/** A receipt, an answer and making progress are three different events. */
export function noticeState(goal: GoalReading, record: ToldRecord, nowMs: number): NoticeState {
  if (
    !sameOwner(record.notice?.owner, goal.owner) ||
    !goal.chatRunning ||
    !goal.conversationId ||
    goal.ambiguousChat ||
    goal.unreadable
  )
    return { kind: "unbound" };
  return noticeProgress(goal, record, nowMs);
}

/** The list can still report a missed deadline after a chat disappears.
 * Only noticeState, with its live binding checks, can authorize intervention. */
export function noticeProgress(goal: GoalReading, record: ToldRecord, nowMs: number): NoticeState {
  const { notice, toldMs } = record;
  if (!notice || record.uncertain || notice.chat !== goal.chat || !(toldMs <= nowMs))
    return { kind: "unbound" };

  const prefix = priorityLine(record);
  const reason = goal.spec
    ?.split(/\r?\n/)
    .find((line) => line.startsWith(prefix))
    ?.slice(prefix.length)
    .trim();

  const after = (at: number | undefined | null) => at != null && at >= toldMs && at <= nowMs;
  const named = new Set(notice.stepIds);
  const answered = { kind: "answered" } as const;
  if (goal.status === "BLOCKED" || goal.completed?.some((s) => named.has(s.id) && after(s.atMs)))
    return answered;
  if (!named.size && goal.steps.some((step) => after(step.createdMs))) return answered;
  const ids = new Set([goal.id, ...named]);
  const found = new Set<string>();
  for (const step of goal.steps) {
    const chain = [step, ...(step.above ?? [])];
    if (!chain.some((entry) => named.has(entry.id))) continue;
    if (step.workerRunning || after(step.lastWorkMs) || after(step.pullRequestOpenedMs))
      return answered;
    for (const entry of chain) {
      if (
        entry.status === "BLOCKED" ||
        entry.openAskIds.length > 0 ||
        entry.openDependencies > 0 ||
        after(goal.explained.get(entry.id))
      )
        return answered;
      ids.add(entry.id);
      if (named.has(entry.id)) found.add(entry.id);
    }
  }
  if (
    goal.openAsks?.some((ask) => ids.has(ask.taskId) && after(ask.createdMs)) ||
    after(goal.explained.get(goal.id))
  )
    return answered;

  if (goal.waits?.some((wait) => ids.has(wait.id) && after(wait.atMs))) return answered;
  if (reason) return { kind: "priority", reason };
  return { kind: "pending", missing: found.size !== named.size };
}

/** Every message key starts with this, so that the rows can be found again. */
export const STANDSTILL_KEY_PREFIX = "main-goal:";

/**
 * One standstill as one chat was told of it: the goal, the moment it last moved, and the
 * conversation that carried the mark. The same standstill has another key for another chat, so
 * a chat that takes a mark over is told too. The parts are joined by colons, and the goal is
 * the second of them: the retention sweep reads it there (`../ask/wake-pending-retention`).
 */
export function standstillKey(goalId: string, sinceMs: number, conversationId: string): string {
  return `${STANDSTILL_KEY_PREFIX}${goalId}:${sinceMs}:${conversationId}`;
}

/** The parts of a key, or null when it is none. */
export function parseStandstillKey(
  key: string
): { goalId: string; sinceMs: number; conversationId: string } | null {
  if (!key.startsWith(STANDSTILL_KEY_PREFIX)) return null;
  // A task id holds no colon. The chat's id comes last, whatever it holds.
  const [goalId, since, ...rest] = key.slice(STANDSTILL_KEY_PREFIX.length).split(":");
  const conversationId = rest.join(":");
  if (!goalId || !since || !conversationId) return null;
  const sinceMs = Number(since);
  return Number.isFinite(sinceMs) ? { goalId, sinceMs, conversationId } : null;
}

export interface GoalCaller {
  app: GoalOwnerApp;
  conversationId: string;
}

export interface StartCheck {
  goal: GoalReading;
  record: ToldRecord;
  taskId: string;
  caller: GoalCaller;
  nowMs: number;
}

/** A failed claim cannot deny. The caller logs operational failures and lets the start through. */
export async function considerStart(
  { goal, record, taskId, caller, nowMs }: StartCheck,
  take: (record: ToldRecord) => Promise<boolean>
): Promise<string | null> {
  const parts = parseStandstillKey(record.key);
  if (
    !parts ||
    parts.goalId !== goal.id ||
    parts.conversationId !== noticeRecipient(goal) ||
    parts.sinceMs > record.toldMs ||
    caller.conversationId !== goal.conversationId ||
    caller.app !== (goal.owner?.app ?? "claude") ||
    record.paused ||
    record.receivedMs === undefined ||
    !(record.receivedMs >= record.toldMs && record.receivedMs <= nowMs) ||
    !taskId ||
    taskId === goal.id
  )
    return null;
  const stepIds = record.notice?.stepIds ?? [];
  // The delivered list, not later siblings under the same umbrella, defines the scope.
  // The reader records the path from the goal down to each open leaf, in that order.
  if (
    stepIds.includes(taskId) ||
    goal.steps.some((step) => {
      const path = [...(step.above ?? []), step];
      const target = path.findIndex((entry) => entry.id === taskId);
      return target >= 0 && path.some((entry, i) => i < target && stepIds.includes(entry.id));
    })
  )
    return null;
  const state = noticeState(goal, record, nowMs);
  if (state.kind !== "pending" || state.missing || !(await take(record))) return null;

  const next = stepIds.length
    ? `Start a step (${stepIds.join(", ")})`
    : "File the next step under it";
  return (
    `Paused this start once. Main goal ${goal.id} has stood still since ${clock(parts.sinceMs)}. ` +
    `${next}, record a wait (file an ask or mark the task BLOCKED), or put one line at the top of ${goal.id}'s spec ` +
    `explaining why the other work goes first: "${priorityLine(record)} <reason>". Then retry.`
  );
}
