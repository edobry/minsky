#!/usr/bin/env bun
/**
 * Main goals that stand still (mt#6134), as a dry run. Prints for every task marked as a chat's
 * main goal whether it moves, stands still, waits, or could not be looked at. Uses no model.
 *
 *   bun scripts/standing-goals.ts                 the marked goals now
 *   bun scripts/standing-goals.ts --json          the same as JSON
 *   bun scripts/standing-goals.ts --from 2026-12-22T05:00:00Z --to 2026-12-23T01:00:00Z \
 *       --mark 'mt#1=<conversation id>' [--mark ...] [--quiet]
 *                                                 one look per hour of a past day, with the
 *                                                 marks given here, and the counts at the end
 *   bun scripts/standing-goals.ts --speak         what the hourly look would do now: the
 *                                                 messages to chats and the principal's list
 *   bun scripts/standing-goals.ts --speak --only 'mt#1' --still-minutes 5 --reaction-minutes 5
 *                                                 the same for one throwaway task, with short
 *                                                 times; add --execute to really write
 *   bun scripts/standing-goals.ts --speak --mark 'mt#1=<conversation id>' --still-minutes 5
 *                                                 the same for a task without a mark, as if
 *                                                 that chat had marked it; never writes
 *
 * Exit code: 0 if every marked goal was read, 1 if a look failed as a whole, 2 if a look worked
 * but a goal in it could not be read (it is named).
 *
 * Without --execute it changes nothing and sends nothing. With --speak --execute it writes what
 * the hourly look in the Cockpit writes: one message row per chat that is told, and the file of
 * the last look. What leaves this process otherwise: stdout (task ids and titles,
 * chat names, never a chat's text) and reads of the database, of the list of running chats and,
 * for running chats that marked a goal, of their transcripts.
 *
 * Decisions: packages/domain/src/watch/standing-goals.ts. Page: docs/standing-goals.md.
 */

// Must precede anything that can reach tsyringe (the persistence factory does).
import "reflect-metadata";

import { parseArgs } from "node:util";
import {
  CustomConfigFactory,
  initializeConfiguration,
} from "../packages/domain/src/configuration/index";
import { getLoggableErrorSummary } from "../packages/domain/src/errors/index";
import {
  decideGoals,
  type GoalReading,
  type GoalVerdict,
  type StandingGoalsLook,
} from "../packages/domain/src/watch/standing-goals";
import {
  lookAtStandingGoals,
  type LookOutcome,
} from "../packages/domain/src/watch/standing-goals-look";
import {
  DEFAULT_GOALS_SOURCES,
  readGoals,
  type Mark,
} from "../packages/domain/src/watch/standing-goals-readers";
import {
  countLook,
  exitCodeOfLook,
  exitCodeOfReplay,
  newReplayCount,
  unreadGoals,
  type ReplayCount,
} from "../packages/domain/src/watch/standing-goals-replay";
import { DEFAULT_SPEAK_CONFIG } from "../packages/domain/src/watch/standing-goals-speak";
import { MESSAGES_SETTING, realLookDeps } from "../packages/domain/src/watch/standing-goals-store";
import { DEFAULT_STANDING_GOALS_CONFIG } from "../packages/domain/src/watch/standing-goals";

const HOUR_MS = 3_600_000;
/** How long a chat has to react before its goal would show on the principal's list. */
const REACTION_MS = 2 * HOUR_MS;
const MAX_NAMED = 3;

function stamp(ms: number): string {
  return new Date(ms).toLocaleString("en-US", {
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

function hours(ms: number): string {
  return `${(ms / HOUR_MS).toFixed(1)} h`;
}

function describe(goal: GoalReading, verdict: GoalVerdict, nowMs: number): string {
  const steps = new Map(goal.steps.map((step) => [step.id, step]));
  // An edit and a claim are shown so that nobody takes them for work; neither counts.
  const touched = (id: string): string => {
    const step = steps.get(id);
    const parts = [
      step?.editedMs ? `edited ${stamp(step.editedMs)}` : "",
      step?.claimedMs ? `claimed ${stamp(step.claimedMs)}` : "",
    ].filter(Boolean);
    return parts.length > 0 ? `\n      (${parts.join(", ")}: not counted as work)` : "";
  };
  const named = (ids: string[]): string =>
    ids
      .slice(0, MAX_NAMED)
      .map((id) => `\n    - ${id} ${steps.get(id)?.title ?? ""}`.trimEnd() + touched(id))
      .join("") + (ids.length > MAX_NAMED ? `\n    (${ids.length - MAX_NAMED} more)` : "");
  switch (verdict.state) {
    case "moving":
      return `moves: work on ${verdict.by.join(", ")}`;
    case "standing-still":
      return `STANDS STILL for ${hours(nowMs - verdict.sinceMs)} (since ${stamp(verdict.sinceMs)}): ${verdict.steps.length} of ${goal.steps.length} open steps could start, none has a worker${named(verdict.steps)}`;
    case "no-open-child":
      return `STANDS STILL for ${hours(nowMs - verdict.sinceMs)} (since ${stamp(verdict.sinceMs)}): open, but no open child task. Its steps are only text, or it is done and not closed`;
    case "could-not-look":
      return `COULD NOT LOOK at this goal: ${verdict.reason}`;
    case "waiting":
      return `waits (${{ ask: "an ask is open", stated: "its chat said what for", blocked: "blocked or filed for later" }[verdict.reason]})${named(verdict.steps)}`;
  }
}

function chatLine(goal: GoalReading, verdict: GoalVerdict): string {
  if (!goal.chatRunning) return "no running chat carries this name";
  const busy = `busy in ${goal.busyStretches ?? 0} of the last 12 five-minute stretches`;
  return verdict.tellChat ? `${busy}: the chat would be told now` : busy;
}

function render(look: StandingGoalsLook, nowMs: number): string {
  if (look.state === "could-not-look") return `COULD NOT LOOK: ${look.reason}`;
  if (look.goals.length === 0)
    return 'No task is marked as a main goal. Mark one with: minsky tasks main-goal set <task> "<chat name>"';
  return look.goals
    .map(({ goal, verdict }) =>
      [
        `${goal.id} ${goal.title}  [${goal.chat}]`,
        `  ${describe(goal, verdict, nowMs)}`,
        `  chat: ${chatLine(goal, verdict)}`,
      ].join("\n")
    )
    .join("\n\n");
}

function parseMarks(values: string[]): Mark[] {
  return values.map((value, index) => {
    const [taskId, conversationId] = value.split("=");
    if (!taskId || !conversationId)
      throw new Error(`--mark needs <task>=<conversation id>: ${value}`);
    return { taskId, conversationId, chat: `chat ${index + 1}` };
  });
}

/** One look per hour; counts what a chat would be told, and what could not be read. */
async function replay(
  fromMs: number,
  toMs: number,
  marks: Mark[],
  quiet: boolean
): Promise<ReplayCount> {
  const count = newReplayCount();
  // A look per hour of a past day: each reads the database once, and the hours are few.
  for (let nowMs = fromMs; nowMs <= toMs; nowMs += HOUR_MS) {
    const look = decideGoals(await readGoals({ nowMs, marks }), nowMs);
    countLook(count, look, nowMs, REACTION_MS);
    if (look.state === "could-not-look") {
      console.log(`${stamp(nowMs)}  COULD NOT LOOK: ${look.reason}`);
      continue;
    }
    for (const { goal, verdict } of look.goals) {
      // A goal that was not read is printed even when the rest is left out.
      if (!quiet || verdict.state === "could-not-look")
        console.log(
          `${stamp(nowMs)}  ${goal.id}  ${describe(goal, verdict, nowMs).split("\n")[0]}`
        );
    }
  }
  return count;
}

/** The list as the card in the Cockpit shows it, and the messages, as text. */
export function renderSpeak(outcome: LookOutcome, executed: boolean): string {
  const { list, sent, wouldSend } = outcome;
  const out: string[] = [];
  const switched = {
    on: "on",
    off: `OFF (${MESSAGES_SETTING} is false): no chat is told`,
    unknown: "COULD NOT BE READ: no chat is told",
  }[list.messages];
  out.push(`Looked at ${stamp(list.lookedAtMs)}. Messages to chats: ${switched}.`);
  for (const message of executed ? sent : wouldSend)
    out.push(
      `\n${executed ? "TOLD" : "WOULD TELL"} "${message.chat}" (${message.conversationId}), key ${message.key}:\n  ${message.text}`
    );
  out.push("\nThe principal's list:");
  if (list.state === "could-not-look") out.push(`  COULD NOT LOOK: ${list.reason}`);
  else if (list.lines.length === 0)
    out.push(
      `  Nothing stands still. ${list.goals} marked goals looked at, ${list.toldWaiting} told and waiting for their chat.`
    );
  for (const line of list.lines) {
    out.push(`  ${line.goalId} ${line.title}  [${line.chat}]\n    ${line.text}`);
    for (const step of line.steps) out.push(`    - ${step.id} ${step.title}`);
  }
  for (const note of list.notes) out.push(`  note: ${note.text}`);
  return out.join("\n");
}

function minutesOption(value: string | undefined, name: string): number | null {
  if (value === undefined) return null;
  const parsed = Number(value);
  if (!(parsed > 0)) throw new Error(`--${name} needs a number of minutes above 0`);
  return parsed * 60_000;
}

/** What the hourly look would do, or with --execute does. */
async function speak(values: {
  execute: boolean;
  json: boolean;
  only: string[];
  mark?: string[];
  "still-minutes"?: string;
  "reaction-minutes"?: string;
}): Promise<number> {
  const stillMs = minutesOption(values["still-minutes"], "still-minutes");
  const reactionMs = minutesOption(values["reaction-minutes"], "reaction-minutes");
  // Short times are for one throwaway task. On every marked goal they would tell real chats.
  if (values.execute && (stillMs !== null || reactionMs !== null) && values.only.length === 0)
    throw new Error("--execute with shortened times needs --only <task>, the throwaway task");
  const only = new Set(values.only);
  const sources =
    only.size === 0
      ? DEFAULT_GOALS_SOURCES
      : {
          ...DEFAULT_GOALS_SOURCES,
          marks: async () =>
            (await DEFAULT_GOALS_SOURCES.marks()).filter((mark) => only.has(mark.taskId)),
        };
  // Marks given here stand in for the tags, to look at a task that carries no mark. The chat
  // name is made up then, so this is for looking only.
  const marks = parseMarks(values.mark ?? []);
  if (values.execute && marks.length > 0)
    throw new Error("--mark is for a dry run; to really tell a chat, mark the task");
  const real = realLookDeps(sources);
  const deps =
    marks.length === 0 ? real : { ...real, read: (nowMs: number) => readGoals({ nowMs, marks }) };
  const narrowed = only.size > 0 || marks.length > 0;
  const outcome = await lookAtStandingGoals(
    // A try with one task must not move the record of the real hourly looks.
    narrowed ? { ...deps, loadMemory: async () => null, saveMemory: async () => {} } : deps,
    {
      dryRun: !values.execute,
      goals: { ...DEFAULT_STANDING_GOALS_CONFIG, ...(stillMs === null ? {} : { stillMs }) },
      speak: { ...DEFAULT_SPEAK_CONFIG, ...(reactionMs === null ? {} : { reactionMs }) },
    }
  );
  console.log(
    values.json ? JSON.stringify(outcome, null, 2) : renderSpeak(outcome, values.execute)
  );
  return outcome.list.state === "could-not-look" ? 1 : 0;
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      json: { type: "boolean", default: false },
      quiet: { type: "boolean", default: false },
      from: { type: "string" },
      to: { type: "string" },
      mark: { type: "string", multiple: true },
      speak: { type: "boolean", default: false },
      execute: { type: "boolean", default: false },
      only: { type: "string", multiple: true, default: [] },
      "still-minutes": { type: "string" },
      "reaction-minutes": { type: "string" },
    },
  });
  await initializeConfiguration(new CustomConfigFactory(), { workingDirectory: process.cwd() });

  if (values.speak) return speak(values);
  if (values.execute) throw new Error("--execute goes with --speak");

  if (values.from !== undefined) {
    const fromMs = Date.parse(values.from);
    const toMs = Date.parse(values.to ?? values.from);
    if (Number.isNaN(fromMs) || Number.isNaN(toMs)) throw new Error("--from and --to need a time");
    const result = await replay(fromMs, toMs, parseMarks(values.mark ?? []), values.quiet);
    const unread = new Map<string, { looks: number; reason: string }>();
    for (const entry of result.unread)
      unread.set(entry.goal, {
        looks: (unread.get(entry.goal)?.looks ?? 0) + 1,
        reason: entry.reason,
      });
    console.log(`\n${result.looks} looks, ${result.failed} could not look`);
    console.log(`${unread.size} goals were not read in a look that worked:`);
    for (const [goal, entry] of unread)
      console.log(`  ${goal}  in ${entry.looks} looks: ${entry.reason}`);
    console.log(`a chat would be told ${result.told.length} times:`);
    for (const told of result.told)
      console.log(
        `  ${stamp(told.atMs)}  ${told.goal}  ${told.state}, still since ${stamp(told.sinceMs)}`
      );
    console.log(`a goal would reach the list ${result.listed.length} times:`);
    for (const entry of result.listed) console.log(`  ${stamp(entry.atMs)}  ${entry.goal}`);
    return exitCodeOfReplay(result);
  }

  const nowMs = Date.now();
  const look = decideGoals(await readGoals({ nowMs }), nowMs);
  if (values.json) {
    const plain =
      look.state === "looked"
        ? {
            ...look,
            goals: look.goals.map(({ goal, verdict }) => ({
              verdict,
              goal: {
                ...goal,
                steps: goal.steps.map(({ spec: _spec, above, ...step }) => ({
                  ...step,
                  above: (above ?? []).map((task) => task.id),
                })),
                explained: [...goal.explained],
              },
            })),
          }
        : look;
    console.log(JSON.stringify(plain, null, 2));
  } else {
    console.log(render(look, nowMs));
  }
  const unread = unreadGoals(look);
  if (unread.length > 0)
    console.error(
      `${unread.length} of the marked goals could not be read: ${unread.map((entry) => entry.goal).join(", ")}`
    );
  return exitCodeOfLook(look);
}

if (import.meta.main) {
  main().then(
    // Exit by hand: an open database connection would keep the process alive.
    (code) => process.exit(code),
    (error: unknown) => {
      console.error(`Could not look at the main goals: ${getLoggableErrorSummary(error)}`);
      process.exit(1);
    }
  );
}
