/**
 * Main goals that stand still, part 2 (mt#6195): what follows from a look. Pure.
 *
 * After three hours of standstill a busy chat is told once, with up to three steps that could
 * start. The message asks only for answers this list can see: a step that is started, a
 * question filed as an ask, or a task set BLOCKED with its reason. Two hours after the message,
 * or after the chat's last answer of that kind, the goal is one line on the principal's list,
 * and the line says what the chat did since. A goal whose chat cannot be told (not running,
 * idle, messages switched off) reaches the list after the same five hours, with that reason.
 *
 * Every open question on a goal or on a task below it is on the list at once, with its link,
 * whatever else the goal does.
 *
 * Nothing is stored for the list: it follows from the look and from when each chat was told.
 * That time is the message row itself (`./standing-goals-store`), so "told" and "sent" cannot
 * disagree. The row's key names the goal, the moment it last moved and the chat, so "told" is
 * only ever said of the chat that carries the mark now. The look that calls this is
 * `./standing-goals-look`.
 */

import {
  noticeRecipient,
  noticeProgress,
  standstillKey,
  parseStandstillKey,
} from "./standing-goals-notice";
import { safeTruncate } from "@minsky/shared/safe-truncate";
import { MAX_WAKE_BODY_CHARS } from "../ask/wake-pending-repository";
import { clock, MAX_NAMED_TASKS } from "./hourly-watch";
import {
  DEFAULT_STANDING_GOALS_CONFIG,
  type GoalQuestions,
  type GoalReading,
  type GoalNotice,
  type GoalVerdict,
  type OpenAsk,
  type StandingGoalsConfig,
  type StandingGoalsLook,
  type StepHold,
  stepHolds,
} from "./standing-goals";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
/** A goal's title and a step's title in the message: short, so that its end is never cut off. */
const GOAL_TITLE_CHARS = 36;
const STEP_TITLE_CHARS = 28;
/** A step's title and a reason on the list, where there is more room. */
const LINE_TITLE_CHARS = 40;
const REASON_CHARS = 160;

export interface SpeakConfig {
  /** How long a chat has after it was told, before the goal goes on the list. */
  reactionMs: number;
  /** How often somebody looks. Two looks further apart than 1.5 times this are a pause. */
  intervalMs: number;
  /** How long a pause, a changed mark and a goal that moves again stay on the list. */
  noteMs: number;
}

export const DEFAULT_SPEAK_CONFIG: SpeakConfig = {
  reactionMs: 120 * MINUTE_MS,
  intervalMs: HOUR_MS,
  noteMs: 24 * HOUR_MS,
};

export { STANDSTILL_KEY_PREFIX, standstillKey, parseStandstillKey } from "./standing-goals-notice";

/** That a chat was told of one standstill. Which chat is in the key. */
export interface ToldRecord {
  notice?: GoalNotice;
  /** No single, validated delivery for this key. */
  uncertain?: boolean;
  /** A confirmed receipt from the addressed chat, not just a database drain. */
  receivedMs?: number;
  /** Present for uniquely validated, current-format wake rows only. */
  rowId?: string;
  body?: string;
  agent?: string;
  paused?: boolean;
  key: string;
  toldMs: number;
  /** When the chat received it with a Minsky tool result, or null while it waits. */
  pickedUpMs: number | null;
}

export type MessagesSwitch =
  | { state: "on" }
  | { state: "off" }
  | { state: "unknown"; reason: string };

export interface GoalMessage {
  notice?: GoalNotice;
  key: string;
  goalId: string;
  chat: string;
  conversationId: string;
  text: string;
}

export type LineKind =
  | "stands-still"
  | "waits-for-answer"
  | "blocked"
  | "cannot-reach"
  | "chat-idle"
  | "messages-off"
  | "could-not-look";

/** One line on the principal's list. A goal can have two: its questions, and its state. */
export interface ListLine {
  kind: LineKind;
  goalId: string;
  title: string;
  chat: string;
  sinceMs: number | null;
  toldMs: number | null;
  text: string;
  /** Steps that could start, at most three. */
  steps: Array<{ id: string; title: string }>;
  /** The open questions the goal or a task below it waits for. */
  askIds: string[];
}

/** Something the list says beside its lines, for a day. */
export interface PlanNote {
  kind: "moved-after-told";
  atMs: number;
  text: string;
}

export interface SpeakPlan {
  messages: GoalMessage[];
  lines: ListLine[];
  notes: PlanNote[];
  /** Goals whose chat was told and still has time to react. */
  toldWaiting: number;
}

/** A time of day, with the day when it is not today's. */
export function when(ms: number, nowMs: number): string {
  if (new Date(ms).toDateString() === new Date(nowMs).toDateString()) return clock(ms);
  const day = new Date(ms).toLocaleDateString("en-US", { month: "short", day: "numeric" });
  return `${day}, ${clock(ms)}`;
}

function hours(ms: number): string {
  const value = ms / HOUR_MS;
  return `${value >= 10 ? Math.round(value) : Math.round(value * 10) / 10} h`;
}

function short(text: string, chars: number): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > chars ? `${safeTruncate(line, chars - 1, "head").trimEnd()}…` : line;
}

type Standstill = Extract<GoalVerdict, { state: "standing-still" | "no-open-child" }>;

function namedSteps(
  goal: GoalReading,
  verdict: Standstill,
  titleChars: number
): Array<{ id: string; title: string }> {
  if (verdict.state !== "standing-still") return [];
  const steps = new Map(goal.steps.map((step) => [step.id, step]));
  return [...verdict.steps]
    .sort((a, b) => {
      const left = steps.get(a);
      const right = steps.get(b);
      const leftUnlocked = left?.unlockedByLastClosure ?? false;
      const rightUnlocked = right?.unlockedByLastClosure ?? false;
      if (leftUnlocked !== rightUnlocked) return leftUnlocked ? -1 : 1;
      if (left?.createdMs !== right?.createdMs) {
        return (right?.createdMs ?? -Infinity) - (left?.createdMs ?? -Infinity);
      }
      return a.localeCompare(b);
    })
    .slice(0, MAX_NAMED_TASKS)
    .map((id) => ({ id, title: short(steps.get(id)?.title ?? "", titleChars) }));
}

/**
 * What the chat reads. One message, short enough to arrive whole. It asks only for answers the
 * principal's list can then show: what a chat says in its own text is seen by nobody else.
 */
export function messageText(
  goal: GoalReading,
  verdict: Standstill,
  nowMs: number,
  speak: SpeakConfig = DEFAULT_SPEAK_CONFIG
): string {
  const head = `Your main goal ${goal.id} "${short(goal.title, GOAL_TITLE_CHARS)}" has not moved since ${when(verdict.sinceMs, nowMs)} (${hours(nowMs - verdict.sinceMs)}): no worker, workspace use or new pull request below it.`;
  const named = namedSteps(goal, verdict, STEP_TITLE_CHARS);
  const more = verdict.state === "standing-still" ? verdict.steps.length - named.length : 0;
  const blocked = 'BLOCKED with a line "Blocked: <reason>" in its spec';
  const middle =
    named.length > 0
      ? `Could start: ${named.map((step) => `${step.id} "${step.title}"`).join("; ")}${more > 0 ? ` (${more} more)` : ""}. Answer where the principal's list sees it: start a step (link a task you work under below the goal), file what it waits for as an ask on its task, or set the task ${blocked}.`
      : `It is open and has no open child task. Answer where the principal's list sees it: file its next steps as child tasks, close it, file what it waits for as an ask on it, or set it ${blocked}.`;
  const tail = `Otherwise the goal goes on that list at ${clock(nowMs + speak.reactionMs)}. Said once.`;
  return safeTruncate(`${head} ${middle} ${tail}`, MAX_WAKE_BODY_CHARS, "head");
}

// ---------------------------------------------------------------------------
// What a chat can answer with, as the list sees it
// ---------------------------------------------------------------------------

/** A task with the status BLOCKED. */
export interface BlockedTask {
  id: string;
  /** Since when, as far as known. */
  sinceMs: number | null;
  /** What its spec gives as the reason, or null when it gives none. */
  reason: string | null;
}

/** A line `Blocked: <reason>` in a spec, with or without list, quote or emphasis marks. */
const BLOCKED_LINE_RE = /^[ \t>#*_-]*blocked[ \t*_]*:[ \t*_]*(\S.*)$/im;

/**
 * The reason a BLOCKED task gives. A status change carries no reason, and no table has a place
 * for one, so the reason is a line in the task's spec. Pure.
 */
export function blockedReason(spec: string): string | null {
  const found = BLOCKED_LINE_RE.exec(spec)?.[1]?.replace(/[\s*_]+$/, "");
  return found ? short(found, REASON_CHARS) : null;
}

/** The goal task, its steps and the tasks between that are BLOCKED, each once. */
export function blockedTasks(goal: GoalReading): BlockedTask[] {
  const found = new Map<string, BlockedTask>();
  const add = (task: {
    id: string;
    status: string;
    spec?: string;
    blockedMs?: number | null;
  }): void => {
    if (task.status !== "BLOCKED" || found.has(task.id)) return;
    found.set(task.id, {
      id: task.id,
      sinceMs: task.blockedMs ?? null,
      reason: blockedReason(task.spec ?? ""),
    });
  };
  add(goal);
  for (const step of goal.steps) for (const task of [step, ...(step.above ?? [])]) add(task);
  return [...found.values()];
}

/** Every open question on the goal task, on its steps and on the tasks between, each once. */
export function openAsksOf(goal: GoalReading): OpenAsk[] {
  const found = new Map<string, OpenAsk>();
  for (const ask of goal.openAsks ?? []) found.set(ask.id, ask);
  for (const step of goal.steps)
    for (const task of [step, ...(step.above ?? [])])
      for (const id of task.openAskIds)
        if (!found.has(id)) found.set(id, { id, taskId: task.id, createdMs: null });
  return [...found.values()];
}

function blockedText(task: BlockedTask, nowMs: number): string {
  const since = task.sinceMs === null ? "" : ` since ${when(task.sinceMs, nowMs)}`;
  return task.reason === null
    ? `${task.id}${since}, with no "Blocked:" line in its spec`
    : `${task.id}${since}: "${task.reason}"`;
}

/** One task that cannot start, with what it waits for. */
function holdText(hold: StepHold): string {
  const needs =
    hold.needs.length > 0
      ? `${hold.needs.slice(0, MAX_NAMED_TASKS).join(", ")}${hold.needs.length > MAX_NAMED_TASKS ? ` (${hold.needs.length - MAX_NAMED_TASKS} more)` : ""}`
      : `${hold.openDependencies} open task${hold.openDependencies === 1 ? "" : "s"}`;
  const parts = [
    ...(hold.openDependencies > 0 ? [`waits for ${needs}`] : []),
    ...(hold.later === null
      ? []
      : [`is filed for later ("${short(hold.later, LINE_TITLE_CHARS)}")`]),
  ];
  return `${hold.id} ${parts.join(" and ")}`;
}

/** What the steps of a goal wait for when none can start and none is BLOCKED. One sentence. */
function holdsText(holds: readonly StepHold[]): string {
  const named = holds.slice(0, MAX_NAMED_TASKS).map(holdText);
  const more = holds.length - named.length;
  return `No step can start: ${named.join("; ")}${more > 0 ? ` (${more} more)` : ""}.`;
}

/** What the chat did since it was told, as far as the list can see it, and when it last did. */
function followedSince(
  goal: GoalReading,
  toldMs: number,
  nowMs: number,
  asks: readonly OpenAsk[],
  blocked: readonly BlockedTask[]
): { texts: string[]; lastMs: number } {
  const after = (ms: number | null | undefined): ms is number =>
    typeof ms === "number" && ms > toldMs && ms <= nowMs;
  const filed = goal.steps.filter((step) => after(step.createdMs));
  const asked = asks.filter((ask) => after(ask.createdMs));
  const set = blocked.filter((task) => after(task.sinceMs));
  const ids = (entries: ReadonlyArray<{ id: string }>): string =>
    entries.map((entry) => entry.id).join(", ");
  return {
    texts: [
      ...(filed.length > 0 ? [`filed ${ids(filed)}`] : []),
      ...(asked.length > 0 ? [`asked ${ids(asked)}`] : []),
      ...set.map((task) =>
        task.reason === null
          ? `set ${task.id} BLOCKED, with no "Blocked:" line in its spec`
          : `set ${task.id} BLOCKED: "${task.reason}"`
      ),
    ],
    lastMs: Math.max(
      toldMs,
      ...filed.flatMap((step) => step.createdMs ?? []),
      ...asked.flatMap((ask) => ask.createdMs ?? []),
      ...set.flatMap((task) => task.sinceMs ?? [])
    ),
  };
}

/** The hourly look keeps just these fields for checking questions between looks. */
export type QuestionGoal = Pick<GoalReading, "id" | "title" | "chat">;

function line(
  kind: LineKind,
  goal: QuestionGoal,
  text: string,
  extra: Partial<ListLine> = {}
): ListLine {
  return {
    kind,
    goalId: goal.id,
    title: goal.title,
    chat: goal.chat,
    sinceMs: null,
    toldMs: null,
    text,
    steps: [],
    askIds: [],
    ...extra,
  };
}

function questionLine(goal: QuestionGoal, asks: readonly OpenAsk[]): ListLine {
  const named = asks.map(
    (ask) => `${ask.id} on ${ask.taskId === goal.id ? "the goal itself" : ask.taskId}`
  );
  return line("waits-for-answer", goal, `Waits for an answer: ${named.join(", ")}.`, {
    askIds: asks.map((ask) => ask.id),
  });
}

/**
 * Replace just the question lines. Keep them beside the goal's assessment, even when it had
 * no question at the last look. A null reading means unknown, an empty map means none.
 */
export function withCurrentQuestions(
  lines: readonly ListLine[],
  goals: readonly QuestionGoal[],
  questions: GoalQuestions | null
): ListLine[] {
  const pending = new Map<string, ListLine>();
  for (const goal of goals) {
    if (!questions) {
      pending.set(goal.id, line("could-not-look", goal, "Could not check open questions."));
      continue;
    }
    const asks = questions.get(goal.id);
    if (asks === null) {
      pending.set(goal.id, line("could-not-look", goal, "Too many tasks to check open questions."));
    } else if (asks?.length) {
      pending.set(goal.id, questionLine(goal, asks));
    }
  }
  const current: ListLine[] = [];
  for (const entry of lines) {
    const question = pending.get(entry.goalId);
    if (question) {
      current.push(question);
      pending.delete(entry.goalId);
    }
    if (entry.kind !== "waits-for-answer") current.push(entry);
  }
  return [...current, ...pending.values()];
}

/** The last time this chat was told of this goal, whatever the standstill, or null. */
export function lastTold(
  told: ReadonlyMap<string, ToldRecord>,
  goalId: string,
  conversationId: string
): ToldRecord | null {
  let last: ToldRecord | null = null;
  for (const record of told.values()) {
    const parts = parseStandstillKey(record.key);
    if (parts?.goalId !== goalId || parts.conversationId !== conversationId) continue;
    if (last === null || record.toldMs > last.toldMs) last = record;
  }
  return last;
}

/** History for the marked goal. A missing or replaced holder cannot authorize a pause,
 * but a change of holder is not evidence that the named work moved. */
function lastForMark(told: ReadonlyMap<string, ToldRecord>, goal: GoalReading): ToldRecord | null {
  let latest: ToldRecord | null = null;
  for (const row of told.values()) {
    if (!row.notice || row.uncertain || row.notice.chat !== goal.chat) continue;
    if (parseStandstillKey(row.key)?.goalId !== goal.id) continue;
    if (!latest || row.toldMs > latest.toldMs) latest = row;
  }
  return latest;
}

/** What follows from one look: whom to tell now, and what stands on the list. */
export function planSpeak(
  look: StandingGoalsLook,
  told: ReadonlyMap<string, ToldRecord>,
  nowMs: number,
  messages: MessagesSwitch,
  speak: SpeakConfig = DEFAULT_SPEAK_CONFIG,
  goals: StandingGoalsConfig = DEFAULT_STANDING_GOALS_CONFIG
): SpeakPlan {
  const plan: SpeakPlan = { messages: [], lines: [], notes: [], toldWaiting: 0 };
  if (look.state !== "looked") return plan;

  for (const { goal, verdict } of look.goals) {
    const previous = lastForMark(told, goal);
    if (verdict.state === "could-not-look") {
      const original = previous && parseStandstillKey(previous.key);
      const pending = previous && noticeProgress(goal, previous, nowMs);
      const preserve = original && (pending?.kind === "pending" || pending?.kind === "priority");
      const detail = preserve
        ? ` Last known standstill since ${when(original.sinceMs, nowMs)}.`
        : "";
      plan.lines.push(
        line(
          "could-not-look",
          goal,
          `Could not look: ${verdict.reason}.${detail}`,
          preserve ? { sinceMs: original.sinceMs, toldMs: previous?.toldMs ?? null } : {}
        )
      );
      continue;
    }

    // Every open question, at once and whatever else the goal does: a goal that moves or could
    // start elsewhere still has a step that waits for the principal.
    const asks = openAsksOf(goal);
    if (asks.length > 0) plan.lines.push(questionLine(goal, asks));

    const conversationId = goal.conversationId ? goal.conversationId : null;
    const recipient = noticeRecipient(goal);
    const addressed = recipient === null ? null : lastTold(told, goal.id, recipient);
    // Let a verified successor receive its own notice when eligible. Only the list
    // follows an old notice. The hook and the delivery index require an exact recipient.
    const canTell = recipient !== null && verdict.tellChat && messages.state === "on";
    const last = canTell ? addressed : (previous ?? addressed);
    if (last?.notice) {
      const state = noticeProgress(goal, last, nowMs);
      const original = parseStandstillKey(last.key);
      if (original && (state.kind === "pending" || state.kind === "priority")) {
        if (state.kind === "pending" && nowMs - last.toldMs < speak.reactionMs) {
          plan.toldWaiting++;
          continue;
        }
        const { sinceMs } = original;
        const elapsed = hours(nowMs - sinceMs);
        const wait = `Stands still since ${when(sinceMs, nowMs)} (${elapsed}).`;
        const status =
          last.receivedMs === undefined
            ? `Notice queued at ${when(last.toldMs, nowMs)}. Pickup unconfirmed.`
            : last !== addressed
              ? `The previous chat was told at ${when(last.toldMs, nowMs)}.`
              : `Its chat was told at ${when(last.toldMs, nowMs)}.`;
        const detail =
          state.kind === "priority"
            ? `Other work goes first: ${short(state.reason, REASON_CHARS)}`
            : state.missing
              ? "A named step can no longer be verified."
              : last.notice.stepIds.length
                ? "No named step was started."
                : "It has no open child task.";
        const steps = last.notice.stepIds.map((id) => ({
          id,
          title: short(goal.steps.find((step) => step.id === id)?.title ?? id, LINE_TITLE_CHARS),
        }));
        plan.lines.push(
          line("stands-still", goal, `${wait} ${status} ${detail}`, {
            sinceMs,
            toldMs: last.toldMs,
            steps,
          })
        );
        continue;
      }
    }
    if (verdict.state === "moving") {
      // The chat started a step after it was told: the line is gone, and for a day this says why.
      if (last !== null && last === addressed && nowMs - last.toldMs < speak.noteMs)
        plan.notes.push({
          kind: "moved-after-told",
          atMs: last.toldMs,
          text: `"${goal.chat}" was told at ${when(last.toldMs, nowMs)} that ${goal.id} stands still. It moves again: work on ${verdict.by.join(", ")}.`,
        });
      continue;
    }

    // "Told" holds for the chat that carries the mark now: the key names it.
    const key = recipient === null ? null : standstillKey(goal.id, verdict.sinceMs, recipient);
    const record = key === null ? undefined : told.get(key);
    const blocked = blockedTasks(goal);

    if (verdict.state === "waiting") {
      const toldPart = record
        ? `Its chat was told at ${when(record.toldMs, nowMs)} that it stands still. `
        : "";
      const timing = { sinceMs: verdict.sinceMs, toldMs: record?.toldMs ?? null };
      // An explicit BLOCKED reason takes precedence over ordinary step holds.
      if (blocked.length > 0) {
        plan.lines.push(
          line(
            "blocked",
            goal,
            `${toldPart}Blocked: ${blocked.map((task) => blockedText(task, nowMs)).join("; ")}.`,
            timing
          )
        );
      } else {
        const holds = stepHolds(goal.steps);
        if (holds.length > 0) {
          plan.lines.push(line("blocked", goal, `${toldPart}${holdsText(holds)}`, timing));
        }
      }
      continue;
    }

    const since = `Stands still since ${when(verdict.sinceMs, nowMs)} (${hours(nowMs - verdict.sinceMs)})`;
    const noChild = verdict.state === "no-open-child" ? " It has no open child task." : "";
    const base = {
      sinceMs: verdict.sinceMs,
      steps: namedSteps(goal, verdict, LINE_TITLE_CHARS),
    };

    if (record) {
      // A step that was filed, a question that was asked or a task that was set BLOCKED after
      // the message is the chat's answer: two more hours from there.
      const followed = followedSince(goal, record.toldMs, nowMs, asks, blocked);
      if (nowMs - followed.lastMs < speak.reactionMs) {
        plan.toldWaiting++;
        continue;
      }
      const pickedUp =
        record.pickedUpMs === null
          ? " The message was not picked up: the chat made no Minsky call since."
          : "";
      const toldText = `Its chat was told at ${when(record.toldMs, nowMs)}`;
      const answer =
        followed.texts.length > 0
          ? `${toldText}. Since then it ${followed.texts.join("; ")}. No step was started.`
          : `${toldText}, and nothing followed.`;
      plan.lines.push(
        line("stands-still", goal, `${since}. ${answer}${pickedUp}${noChild}`, {
          ...base,
          toldMs: record.toldMs,
        })
      );
      continue;
    }

    if (verdict.tellChat && key !== null && conversationId !== null && messages.state === "on") {
      plan.messages.push({
        key,
        goalId: goal.id,
        chat: goal.chat,
        conversationId,
        notice: {
          chat: goal.chat,
          stepIds: namedSteps(goal, verdict, STEP_TITLE_CHARS).map((step) => step.id),
          ...(goal.owner ? { owner: goal.owner } : {}),
        },
        text: messageText(goal, verdict, nowMs, speak),
      });
      plan.toldWaiting++;
      continue;
    }

    // Nobody can be told. The goal gets the same five hours, and then the reason is shown.
    if (nowMs - verdict.sinceMs < goals.stillMs + speak.reactionMs) continue;
    if (!goal.chatRunning || conversationId === null)
      plan.lines.push(
        line(
          "cannot-reach",
          goal,
          goal.ambiguousChat
            ? `${since}. More than one running chat is called "${goal.chat}", so Minsky cannot tell which one to reach.${noChild}`
            : `${since}. No running chat is called "${goal.chat}", so Minsky cannot reach this chat.${noChild}`,
          base
        )
      );
    else if (!verdict.tellChat)
      plan.lines.push(
        line(
          "chat-idle",
          goal,
          `${since}. Minsky saw too little recent activity in the chat to send a notice.${noChild}`,
          base
        )
      );
    else
      plan.lines.push(
        line(
          "messages-off",
          goal,
          messages.state === "off"
            ? `${since}. Messages to chats are switched off, so its chat was not told.${noChild}`
            : `${since}. The setting for messages could not be read, so its chat was not told.${noChild}`,
          base
        )
      );
  }
  return plan;
}
