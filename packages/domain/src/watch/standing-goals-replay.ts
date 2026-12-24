/**
 * What a look at the main goals amounts to (mt#6134): its exit code, and the counts of a replay
 * over many looks. Pure. A goal that was not read is counted and named here, so that neither a
 * replay nor a dry run can end as "all read" for a goal nobody looked at.
 */

import type { StandingGoalsLook } from "./standing-goals";

/** The whole look failed: nothing is known about any goal. */
export const EXIT_COULD_NOT_LOOK = 1;
/** The look worked, but at least one goal was not read. The other goals were judged. */
export const EXIT_GOAL_NOT_READ = 2;

export interface UnreadGoal {
  goal: string;
  reason: string;
}

/** The goals of a look that were not read, each with the reason. */
export function unreadGoals(look: StandingGoalsLook): UnreadGoal[] {
  if (look.state !== "looked") return [];
  return look.goals.flatMap(({ goal, verdict }) =>
    verdict.state === "could-not-look" ? [{ goal: goal.id, reason: verdict.reason }] : []
  );
}

/** 0 only if every marked goal was read. */
export function exitCodeOfLook(look: StandingGoalsLook): number {
  if (look.state === "could-not-look") return EXIT_COULD_NOT_LOOK;
  return unreadGoals(look).length > 0 ? EXIT_GOAL_NOT_READ : 0;
}

export interface ReplayCount {
  looks: number;
  /** Looks that failed as a whole. */
  failed: number;
  /** Goals that were not read, once per look in which that happened. */
  unread: Array<UnreadGoal & { atMs: number }>;
  /** When a chat would first be told of a standstill. */
  told: Array<{ atMs: number; goal: string; state: string; sinceMs: number }>;
  /** When a goal would reach the principal's list: the chat was told and did not react in time. */
  listed: Array<{ atMs: number; goal: string }>;
  /** Per standstill (goal and start), when its chat was told. */
  toldAt: Map<string, number>;
  listedEpisodes: Set<string>;
}

export function newReplayCount(): ReplayCount {
  return {
    looks: 0,
    failed: 0,
    unread: [],
    told: [],
    listed: [],
    toldAt: new Map(),
    listedEpisodes: new Set(),
  };
}

/** Adds one look to the counts. `reactionMs` is how long a chat has to react after it was told. */
export function countLook(
  count: ReplayCount,
  look: StandingGoalsLook,
  nowMs: number,
  reactionMs: number
): void {
  count.looks++;
  if (look.state === "could-not-look") {
    count.failed++;
    return;
  }
  for (const entry of unreadGoals(look)) count.unread.push({ atMs: nowMs, ...entry });
  for (const { goal, verdict } of look.goals) {
    if (verdict.state !== "standing-still" && verdict.state !== "no-open-child") continue;
    const episode = `${goal.id}:${verdict.sinceMs}`;
    const first = count.toldAt.get(episode);
    if (first === undefined && verdict.tellChat) {
      count.toldAt.set(episode, nowMs);
      count.told.push({
        atMs: nowMs,
        goal: goal.id,
        state: verdict.state,
        sinceMs: verdict.sinceMs,
      });
    } else if (
      first !== undefined &&
      nowMs - first >= reactionMs &&
      !count.listedEpisodes.has(episode)
    ) {
      count.listedEpisodes.add(episode);
      count.listed.push({ atMs: nowMs, goal: goal.id });
    }
  }
}

/** 0 only if every look worked and read every goal. A failed look outranks a goal not read. */
export function exitCodeOfReplay(count: ReplayCount): number {
  if (count.failed > 0) return EXIT_COULD_NOT_LOOK;
  return count.unread.length > 0 ? EXIT_GOAL_NOT_READ : 0;
}
