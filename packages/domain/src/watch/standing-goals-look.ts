/**
 * One look at the main goals that tells chats and builds the principal's list (mt#6195).
 *
 * The Cockpit calls it once an hour (`src/cockpit/standing-goals-sweeper.ts`), the hourly watch
 * of the night calls the same function (`scripts/hourly-watch.ts`), and the dry run does too
 * (`scripts/standing-goals.ts --speak`). A chat is told once per standstill whoever looks,
 * because the record that it was told is the message row itself. The row is kept for as long
 * as that standstill lasts (`../ask/wake-pending-retention`).
 *
 * Everything it reads or writes is passed in; the real sources are in `./standing-goals-store`.
 */

import { getLoggableErrorSummary } from "../errors/index";
import type { GoalSignal } from "./standing-goals-delivery";
import { noticeRecipient, noticeState } from "./standing-goals-notice";
import type { Reading } from "./stalled-chats";
import {
  DEFAULT_STANDING_GOALS_CONFIG,
  decideGoals,
  type GoalReading,
  type StandingGoalsConfig,
} from "./standing-goals";
import {
  DEFAULT_SPEAK_CONFIG,
  planSpeak,
  lastTold,
  when,
  type GoalMessage,
  type ListLine,
  type MessagesSwitch,
  type QuestionGoal,
  type SpeakConfig,
  type ToldRecord,
} from "./standing-goals-speak";

/** Two looks further apart than this many intervals are a pause (90 minutes for one hour). */
const GAP_INTERVALS = 1.5;

// ---------------------------------------------------------------------------
// What is remembered between looks
// ---------------------------------------------------------------------------

export interface MarkChange {
  /** The look that saw the change; the change happened in the hour before. */
  atMs: number;
  chat: string;
  from: string | null;
  to: string | null;
}

/** Kept in a file beside the looks of the hourly watch. Lost, it only loses these notes. */
export interface LookMemory {
  lastLookMs: number;
  /** Fast negative check for tool hooks. The database and current owner remain authoritative. */
  signals?: GoalSignal[];
  validUntilMs?: number;
  /** The main goal of each chat at the last look that could read them. */
  marks: Record<string, string>;
  gaps: Array<{ fromMs: number; toMs: number }>;
  markChanges: MarkChange[];
}

/**
 * The memory after a look at `nowMs`. `marks` is null when the look could not read them. A
 * pause since the last look and every mark that differs from the last look are noted, and
 * notes older than `speak.noteMs` are dropped. Pure.
 */
export function rememberLook(
  previous: LookMemory | null,
  marks: ReadonlyArray<{ chat: string; taskId: string }> | null,
  nowMs: number,
  speak: SpeakConfig = DEFAULT_SPEAK_CONFIG
): LookMemory {
  const fresh = (atMs: number): boolean => nowMs - atMs < speak.noteMs;
  const gaps = (previous?.gaps ?? []).filter((gap) => fresh(gap.toMs));
  if (previous && nowMs - previous.lastLookMs > GAP_INTERVALS * speak.intervalMs)
    gaps.push({ fromMs: previous.lastLookMs, toMs: nowMs });

  const markChanges = (previous?.markChanges ?? []).filter((change) => fresh(change.atMs));
  const known = previous?.marks ?? {};
  const now = marks === null ? known : Object.fromEntries(marks.map((m) => [m.chat, m.taskId]));
  // The first look has nothing to compare with: every mark would read as new.
  if (previous && marks !== null)
    for (const chat of [...new Set([...Object.keys(known), ...Object.keys(now)])].sort()) {
      const from = known[chat] ?? null;
      const to = now[chat] ?? null;
      if (from !== to) markChanges.push({ atMs: nowMs, chat, from, to });
    }
  return { lastLookMs: nowMs, marks: now, gaps, markChanges };
}

// ---------------------------------------------------------------------------
// The list
// ---------------------------------------------------------------------------

export interface ListNote {
  /** "moved-after-told": a chat was told, and its goal moves again. The line is gone by then. */
  kind: "did-not-look" | "mark-changed" | "could-not-tell" | "moved-after-told";
  atMs: number;
  text: string;
}

/** What the card on the Cockpit's first page shows. */
export interface StandingGoalsList {
  lookedAtMs: number;
  /** "could-not-look": nothing is known about any goal. Never shown as an empty list. */
  state: "looked" | "could-not-look";
  reason?: string;
  /** Marked goals that were looked at. */
  goals: number;
  /** Goals whose chat was told and still has time to react. */
  toldWaiting: number;
  messages: MessagesSwitch["state"];
  lines: ListLine[];
  notes: ListNote[];
}

function notesOf(memory: LookMemory, nowMs: number): ListNote[] {
  const gaps = memory.gaps.map(
    (gap): ListNote => ({
      kind: "did-not-look",
      atMs: gap.toMs,
      text: `Nobody looked from ${when(gap.fromMs, nowMs)} to ${when(gap.toMs, nowMs)}: the Cockpit was not running, or the Mac was asleep.`,
    })
  );
  const changes = memory.markChanges.map((change): ListNote => {
    const seen = `seen at ${when(change.atMs, nowMs)}`;
    const text =
      change.from === null
        ? `"${change.chat}" marked ${change.to} as its main goal (${seen}).`
        : change.to === null
          ? `${change.from} is no longer the main goal of "${change.chat}" (${seen}).`
          : `"${change.chat}" moved its main goal from ${change.from} to ${change.to} (${seen}).`;
    return { kind: "mark-changed", atMs: change.atMs, text };
  });
  return [...gaps, ...changes].sort((a, b) => b.atMs - a.atMs);
}

// ---------------------------------------------------------------------------
// The look
// ---------------------------------------------------------------------------

/** Everything a look reads or writes; tests pass their own. */
export interface LookDeps {
  now: () => number;
  read: (nowMs: number) => Promise<Reading<GoalReading[]>>;
  /** Every standstill a chat was told of, by its key. */
  told: () => Promise<ReadonlyMap<string, ToldRecord>>;
  /** Writes the message for the chat. False when another look had already written it. */
  tell: (message: GoalMessage, nowMs: number) => Promise<boolean>;
  /** Read at every look, so that switching it needs no restart. */
  messages: () => Promise<MessagesSwitch>;
  loadMemory: () => Promise<LookMemory | null>;
  saveMemory: (memory: LookMemory) => Promise<void>;
}

/**
 * The same look, narrowed to the goals of some chats, for a test run that must stay away from
 * the others. It tells only those chats. It neither reads nor writes the record of earlier
 * looks: a look at a few goals must not move the record of the real hourly looks, or the next
 * one would report every other mark as changed. Pure.
 */
export function onlyChats(deps: LookDeps, conversationIds: readonly string[]): LookDeps {
  return {
    ...deps,
    read: async (nowMs) => {
      const reading = await deps.read(nowMs);
      if (!reading.ok) return reading;
      return {
        ok: true,
        value: reading.value.filter(
          (goal) => !!goal.conversationId && conversationIds.includes(goal.conversationId)
        ),
      };
    },
    loadMemory: async () => null,
    saveMemory: async () => {},
  };
}

export interface LookOptions {
  /** Says what it would send and writes nothing. */
  dryRun?: boolean;
  speak?: SpeakConfig;
  goals?: StandingGoalsConfig;
}

export interface LookOutcome {
  list: StandingGoalsList;
  /** Includes moving goals with no line. Keep this out of the public list. */
  questionGoals: QuestionGoal[];
  /** Messages written by this look. */
  sent: GoalMessage[];
  /** With `dryRun`: the messages it would have written. */
  wouldSend: GoalMessage[];
}

async function attempt<T>(work: () => Promise<T>): Promise<Reading<T>> {
  try {
    return { ok: true, value: await work() };
  } catch (error) {
    return { ok: false, reason: getLoggableErrorSummary(error) };
  }
}

/** One look. It never throws: what could not be read or written is on the list as that. */
export async function lookAtStandingGoals(
  deps: LookDeps,
  options: LookOptions = {}
): Promise<LookOutcome> {
  const speak = options.speak ?? DEFAULT_SPEAK_CONFIG;
  const goals = options.goals ?? DEFAULT_STANDING_GOALS_CONFIG;
  const nowMs = deps.now();

  const switched = await attempt(deps.messages);
  const messages: MessagesSwitch = switched.ok
    ? switched.value
    : { state: "unknown", reason: switched.reason };
  const reading = await attempt(() => deps.read(nowMs));
  const look = decideGoals(
    reading.ok ? reading.value : { ok: false, reason: reading.reason },
    nowMs,
    goals
  );
  const told = await attempt(deps.told);

  const sent: GoalMessage[] = [];
  const wouldSend: GoalMessage[] = [];
  const notes: ListNote[] = [];
  const list: StandingGoalsList = {
    lookedAtMs: nowMs,
    state: "looked",
    goals: look.state === "looked" ? look.goals.length : 0,
    toldWaiting: 0,
    messages: messages.state,
    lines: [],
    notes,
  };

  if (look.state === "could-not-look") {
    list.state = "could-not-look";
    list.reason = look.reason;
  } else if (!told.ok) {
    // Without knowing who was told, a message could be a second one. So nobody is told.
    list.state = "could-not-look";
    list.reason = `what the chats were told already: ${told.reason}`;
  } else {
    const plan = planSpeak(look, told.value, nowMs, messages, speak, goals);
    list.lines = plan.lines;
    list.toldWaiting = plan.toldWaiting;
    notes.push(...plan.notes);
    for (const message of plan.messages) {
      if (options.dryRun) {
        wouldSend.push(message);
        continue;
      }
      const written = await attempt(() => deps.tell(message, nowMs));
      if (written.ok && written.value) sent.push(message);
      if (!written.ok) {
        list.toldWaiting--;
        notes.push({
          kind: "could-not-tell",
          atMs: nowMs,
          text: `The message to "${message.chat}" about ${message.goalId} could not be written: ${written.reason}. The next look tries again.`,
        });
      }
    }
  }

  const before = await attempt(deps.loadMemory);
  const memory = rememberLook(
    before.ok ? before.value : null,
    look.state === "looked"
      ? look.goals.map(({ goal }) => ({ chat: goal.chat, taskId: goal.id }))
      : null,
    nowMs,
    speak
  );
  if (look.state === "looked" && told.ok && messages.state === "on") {
    memory.validUntilMs = nowMs + GAP_INTERVALS * speak.intervalMs;
    memory.signals = look.goals.flatMap(({ goal }) => {
      const recipient = noticeRecipient(goal);
      if (!recipient || !goal.conversationId || goal.unreadable) return [];
      const previous = lastTold(told.value, goal.id, recipient);
      const sentNow = sent.find((message) => message.goalId === goal.id);
      const key = sentNow?.key ?? previous?.key;
      if (!key) return [];
      if (
        !sentNow &&
        (!previous || previous.paused || noticeState(goal, previous, nowMs).kind !== "pending")
      )
        return [];
      return [
        {
          goalId: goal.id,
          chat: goal.chat,
          conversationId: goal.conversationId,
          app: goal.owner?.app ?? "claude",
          key,
        },
      ];
    });
  }
  notes.push(...notesOf(memory, nowMs));
  if (!before.ok)
    notes.push({
      kind: "did-not-look",
      atMs: nowMs,
      text: `The record of earlier looks could not be read (${before.reason}), so a pause before this look would not be seen.`,
    });
  if (!options.dryRun) {
    const saved = await attempt(() => deps.saveMemory(memory));
    if (!saved.ok)
      notes.push({
        kind: "did-not-look",
        atMs: nowMs,
        text: `This look could not be recorded (${saved.reason}), so the next one may report a pause that was none.`,
      });
  }
  const questionGoals =
    look.state === "looked" && told.ok
      ? look.goals.flatMap(({ goal, verdict }) =>
          verdict.state === "could-not-look"
            ? []
            : [{ id: goal.id, title: goal.title, chat: goal.chat }]
        )
      : [];
  return { list, questionGoals, sent, wouldSend };
}
