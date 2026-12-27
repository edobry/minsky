/**
 * The hourly look at the main goals, in the Cockpit (mt#6195).
 *
 * Invocation path: `startStandingGoalsSweeper()` is called from
 * `src/commands/cockpit/start-command.ts` with the other sweeps. `createIntervalSweeper` runs
 * one tick at start and one every hour; a tick is one `lookAtStandingGoals`, the function the
 * hourly watch of the night also calls. It works by day and without a sign-off, and it does
 * not depend on the chats it looks at: it reads the database and the list of running chats.
 *
 * The result of the last look is kept in this process for `GET /api/standing-goals`, which
 * the card on the first page reads. A Cockpit that was just started has looked once by the
 * time the page is open; one that has not looked says so and never shows an empty list.
 *
 * ### Covers
 * - A main goal that stands still while its chat is busy: the chat is told once.
 * - A chat that does not react, cannot be reached, or is idle: the goal is on the list.
 * - A look that failed: the list says "could not look" and the sweep reports a failed tick.
 * - A Cockpit that was down or a Mac that slept: the next look notes the pause.
 *
 * ### Does NOT cover
 * - A Cockpit that stays down: nothing looks, and nothing says so until it runs again. The
 *   hourly watch of the night looks too, but only after a sign-off.
 * - A chat whose calls Minsky cannot tie to a conversation: it is listed, never told.
 */

// Loaded at import time, not inside the tick: a build that replaces `dist/` under a running
// Cockpit makes every import that was not loaded yet fail (the reason given in
// `wake-pending-retention-sweeper.ts`).
import { log } from "@minsky/shared/logger";
import { lookAtStandingGoals, type LookOutcome } from "@minsky/domain/watch/standing-goals-look";
import { DEFAULT_SPEAK_CONFIG } from "@minsky/domain/watch/standing-goals-speak";
import { realLookDeps } from "@minsky/domain/watch/standing-goals-store";
import { createIntervalSweeper, type SweepTickResult } from "./sweepers";

/** One look an hour: the interval the three-hour and two-hour waits were measured with. */
export const STANDING_GOALS_SWEEP_INTERVAL_MS = DEFAULT_SPEAK_CONFIG.intervalMs;

type Snapshot = Pick<LookOutcome, "list" | "questionGoals">;

let lastSnapshot: Snapshot | null = null;

/** Read the assessment and its goal identities together, even if a tick overlaps the request. */
export function getStandingGoalsSnapshot(): Snapshot | null {
  return lastSnapshot;
}

/** TEST-ONLY: forget the last look. */
export function _resetStandingGoalsListForTest(): void {
  lastSnapshot = null;
}

/** One tick. Exported for tests, which pass their own look. */
export async function runStandingGoalsTick(
  look: () => Promise<LookOutcome> = () => lookAtStandingGoals(realLookDeps())
): Promise<SweepTickResult> {
  const { list, sent, questionGoals } = await look();
  lastSnapshot = { list, questionGoals };
  for (const message of sent)
    log.cli(`standing goals: told "${message.chat}" that ${message.goalId} stands still`);
  if (list.state === "could-not-look") {
    log.warn("cockpit: could not look at the main goals", { reason: list.reason });
    return { ok: false };
  }
  return { ok: true };
}

/** Start the hourly look in this Cockpit process. Returns the stop function. */
export function startStandingGoalsSweeper(intervalMs?: number): () => void {
  return createIntervalSweeper({
    name: "standing goals",
    intervalMs: intervalMs ?? STANDING_GOALS_SWEEP_INTERVAL_MS,
    tick: () => runStandingGoalsTick(),
  });
}
