/**
 * Main goals that stand still, part 2 (mt#6195): what follows from a look. Pure.
 *
 * After three hours of standstill a busy chat is told once, with up to three steps that could
 * start. Two hours later, without a worker, a new child task or a stated reason, the goal is one
 * line on the principal's list, until it moves. A goal whose chat cannot be told (not running,
 * idle, messages switched off) reaches the list after the same five hours, with that reason.
 *
 * Nothing is stored for the list: it follows from the look and from when each chat was told.
 * That time is the message row itself (`./standing-goals-store`), so "told" and "sent" cannot
 * disagree. The look that calls this is `./standing-goals-look`.
 */

import { safeTruncate } from "@minsky/shared/safe-truncate";
import { MAX_WAKE_BODY_CHARS } from "../ask/wake-pending-repository";
import { clock, MAX_NAMED_TASKS } from "./hourly-watch";
import {
  DEFAULT_STANDING_GOALS_CONFIG,
  type GoalReading,
  type GoalVerdict,
  type StandingGoalsConfig,
  type StandingGoalsLook,
} from "./standing-goals";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

export interface SpeakConfig {
  /** How long a chat has after it was told, before the goal goes on the list. */
  reactionMs: number;
  /** How often somebody looks. Two looks further apart than 1.5 times this are a pause. */
  intervalMs: number;
  /** How long a pause and a changed mark stay on the list. */
  noteMs: number;
}

export const DEFAULT_SPEAK_CONFIG: SpeakConfig = {
  reactionMs: 120 * MINUTE_MS,
  intervalMs: HOUR_MS,
  noteMs: 24 * HOUR_MS,
};

/** Every message key starts with this, so that the rows can be found again. */
export const STANDSTILL_KEY_PREFIX = "main-goal:";

/** One standstill of one goal: the goal and the moment it last moved. */
export function standstillKey(goalId: string, sinceMs: number): string {
  return `${STANDSTILL_KEY_PREFIX}${goalId}:${sinceMs}`;
}

/** That a chat was told of one standstill. */
export interface ToldRecord {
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
  key: string;
  goalId: string;
  chat: string;
  conversationId: string;
  text: string;
}

export type LineKind =
  | "stands-still"
  | "waits-for-answer"
  | "cannot-reach"
  | "chat-idle"
  | "messages-off"
  | "could-not-look";

/** One line on the principal's list. */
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
  /** The open questions a waiting step waits for. */
  askIds: string[];
}

export interface SpeakPlan {
  messages: GoalMessage[];
  lines: ListLine[];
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

function namedSteps(goal: GoalReading, verdict: Standstill): Array<{ id: string; title: string }> {
  if (verdict.state !== "standing-still") return [];
  const titles = new Map(goal.steps.map((step) => [step.id, step.title]));
  return verdict.steps
    .slice(0, MAX_NAMED_TASKS)
    .map((id) => ({ id, title: short(titles.get(id) ?? "", 40) }));
}

/** What the chat reads. One message, short enough to arrive whole. */
export function messageText(
  goal: GoalReading,
  verdict: Standstill,
  nowMs: number,
  speak: SpeakConfig = DEFAULT_SPEAK_CONFIG
): string {
  const head = `Your main goal ${goal.id} "${short(goal.title, 40)}" has not moved since ${when(verdict.sinceMs, nowMs)} (${hours(nowMs - verdict.sinceMs)}): no worker on a step, no workspace use, no new pull request.`;
  const named = namedSteps(goal, verdict);
  const more = verdict.state === "standing-still" ? verdict.steps.length - named.length : 0;
  const middle =
    named.length > 0
      ? `Could start: ${named.map((step) => `${step.id} "${step.title}"`).join("; ")}${more > 0 ? ` (${more} more)` : ""}. Start one, or say what it waits for.`
      : "It is open and has no open child task: file its next steps as child tasks, or close it.";
  const tail = `Work for it under another task? Link that task below the goal. Otherwise it goes on the principal's list at ${clock(nowMs + speak.reactionMs)}. Said once.`;
  return safeTruncate(`${head} ${middle} ${tail}`, MAX_WAKE_BODY_CHARS, "head");
}

function line(
  kind: LineKind,
  goal: GoalReading,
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

/** What follows from one look: whom to tell now, and what stands on the list. */
export function planSpeak(
  look: StandingGoalsLook,
  told: ReadonlyMap<string, ToldRecord>,
  nowMs: number,
  messages: MessagesSwitch,
  speak: SpeakConfig = DEFAULT_SPEAK_CONFIG,
  goals: StandingGoalsConfig = DEFAULT_STANDING_GOALS_CONFIG
): SpeakPlan {
  const plan: SpeakPlan = { messages: [], lines: [], toldWaiting: 0 };
  if (look.state !== "looked") return plan;

  for (const { goal, verdict } of look.goals) {
    if (verdict.state === "could-not-look") {
      plan.lines.push(line("could-not-look", goal, `Could not look: ${verdict.reason}.`));
      continue;
    }
    if (verdict.state === "waiting" && verdict.reason === "ask") {
      const waiting = goal.steps.filter((step) => verdict.steps.includes(step.id));
      const askIds = [
        ...new Set(
          waiting.flatMap((step) => [step, ...(step.above ?? [])].flatMap((t) => t.openAskIds))
        ),
      ];
      plan.lines.push(
        line("waits-for-answer", goal, `Waits for an answer: ${askIds.join(", ")}.`, { askIds })
      );
      continue;
    }
    if (verdict.state !== "standing-still" && verdict.state !== "no-open-child") continue;

    const since = `Stands still since ${when(verdict.sinceMs, nowMs)} (${hours(nowMs - verdict.sinceMs)})`;
    const noChild = verdict.state === "no-open-child" ? " It has no open child task." : "";
    const base = { sinceMs: verdict.sinceMs, steps: namedSteps(goal, verdict) };
    const key = standstillKey(goal.id, verdict.sinceMs);
    const record = told.get(key);

    if (record) {
      // A child task filed after the message is the chat's answer: two more hours from there.
      const answeredMs = Math.max(
        record.toldMs,
        ...goal.steps.flatMap((step) =>
          step.createdMs !== undefined && step.createdMs <= nowMs ? [step.createdMs] : []
        )
      );
      if (nowMs - answeredMs < speak.reactionMs) {
        plan.toldWaiting++;
        continue;
      }
      const pickedUp =
        record.pickedUpMs === null
          ? " The message was not picked up: the chat made no Minsky call since."
          : "";
      plan.lines.push(
        line(
          "stands-still",
          goal,
          `${since}. Its chat was told at ${when(record.toldMs, nowMs)}, and nothing followed.${pickedUp}${noChild}`,
          { ...base, toldMs: record.toldMs }
        )
      );
      continue;
    }

    const conversationId = goal.conversationId ? goal.conversationId : null;
    const reachable = conversationId !== null;
    if (verdict.tellChat && conversationId !== null && messages.state === "on") {
      plan.messages.push({
        key,
        goalId: goal.id,
        chat: goal.chat,
        conversationId,
        text: messageText(goal, verdict, nowMs, speak),
      });
      plan.toldWaiting++;
      continue;
    }

    // Nobody can be told. The goal gets the same five hours, and then the reason is shown.
    if (nowMs - verdict.sinceMs < goals.stillMs + speak.reactionMs) continue;
    if (!goal.chatRunning || !reachable)
      plan.lines.push(
        line(
          "cannot-reach",
          goal,
          `${since}. No running chat is called "${goal.chat}", so Minsky cannot reach this chat.${noChild}`,
          base
        )
      );
    else if (!verdict.tellChat)
      plan.lines.push(
        line(
          "chat-idle",
          goal,
          `${since}. Its chat is idle and makes no Minsky calls, so it was not told.${noChild}`,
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
