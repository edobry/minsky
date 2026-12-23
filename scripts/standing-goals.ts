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
 *
 * It changes nothing and sends nothing. What leaves this process: stdout (task ids and titles,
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
import { readGoals, type Mark } from "../packages/domain/src/watch/standing-goals-readers";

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

interface Replay {
  looks: number;
  failed: number;
  told: Array<{ atMs: number; goal: string; state: string; sinceMs: number }>;
  listed: Array<{ atMs: number; goal: string }>;
}

/** One look per hour; counts when a chat would first be told, and when it would not have reacted. */
async function replay(
  fromMs: number,
  toMs: number,
  marks: Mark[],
  quiet: boolean
): Promise<Replay> {
  const result: Replay = { looks: 0, failed: 0, told: [], listed: [] };
  const toldAt = new Map<string, number>();
  const listed = new Set<string>();
  // A look per hour of a past day: each reads the database once, and the hours are few.
  for (let nowMs = fromMs; nowMs <= toMs; nowMs += HOUR_MS) {
    const look = decideGoals(await readGoals({ nowMs, marks }), nowMs);
    result.looks++;
    if (look.state === "could-not-look") {
      result.failed++;
      console.log(`${stamp(nowMs)}  COULD NOT LOOK: ${look.reason}`);
      continue;
    }
    for (const { goal, verdict } of look.goals) {
      if (!quiet)
        console.log(
          `${stamp(nowMs)}  ${goal.id}  ${describe(goal, verdict, nowMs).split("\n")[0]}`
        );
      if (verdict.state !== "standing-still" && verdict.state !== "no-open-child") continue;
      const episode = `${goal.id}:${verdict.sinceMs}`;
      const first = toldAt.get(episode);
      if (first === undefined && verdict.tellChat) {
        toldAt.set(episode, nowMs);
        result.told.push({
          atMs: nowMs,
          goal: goal.id,
          state: verdict.state,
          sinceMs: verdict.sinceMs,
        });
      } else if (first !== undefined && nowMs - first >= REACTION_MS && !listed.has(episode)) {
        listed.add(episode);
        result.listed.push({ atMs: nowMs, goal: goal.id });
      }
    }
  }
  return result;
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      json: { type: "boolean", default: false },
      quiet: { type: "boolean", default: false },
      from: { type: "string" },
      to: { type: "string" },
      mark: { type: "string", multiple: true },
    },
  });
  await initializeConfiguration(new CustomConfigFactory(), { workingDirectory: process.cwd() });

  if (values.from !== undefined) {
    const fromMs = Date.parse(values.from);
    const toMs = Date.parse(values.to ?? values.from);
    if (Number.isNaN(fromMs) || Number.isNaN(toMs)) throw new Error("--from and --to need a time");
    const result = await replay(fromMs, toMs, parseMarks(values.mark ?? []), values.quiet);
    console.log(`\n${result.looks} looks, ${result.failed} could not look`);
    console.log(`a chat would be told ${result.told.length} times:`);
    for (const told of result.told)
      console.log(
        `  ${stamp(told.atMs)}  ${told.goal}  ${told.state}, still since ${stamp(told.sinceMs)}`
      );
    console.log(`a goal would reach the list ${result.listed.length} times:`);
    for (const entry of result.listed) console.log(`  ${stamp(entry.atMs)}  ${entry.goal}`);
    return result.failed > 0 ? 1 : 0;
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
  return look.state === "could-not-look" ? 1 : 0;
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
