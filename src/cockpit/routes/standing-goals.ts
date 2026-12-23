/**
 * The list of main goals that stand still, for the card on the first page (mt#6195).
 *
 *   GET /api/standing-goals — `{ list, now, staleAfterMs }`
 *
 * `list` is what the last hourly look in this process found
 * (`../standing-goals-sweeper.ts`), or null when it has not looked yet. `staleAfterMs` is how
 * old a look may be before the card says that nobody has looked since. The handler reads
 * memory only: no database, nothing to cache. GET-only, so it sits behind the same loopback
 * and Host checks as `/api/sweeps`. The payload carries task ids and titles, chat names and
 * times, and the reason of a failed read as the readers word it.
 */
import type express from "express";
import type { StandingGoalsList } from "@minsky/domain/watch/standing-goals-look";
import { getStandingGoalsList, STANDING_GOALS_SWEEP_INTERVAL_MS } from "../standing-goals-sweeper";

export interface StandingGoalsResponse {
  list: StandingGoalsList | null;
  now: number;
  /** A look older than this is a pause: 1.5 intervals, as between two looks. */
  staleAfterMs: number;
}

export interface StandingGoalsRoutesOptions {
  /** Tests pass their own list and clock. */
  getList?: () => StandingGoalsList | null;
  now?: () => number;
}

export function mountStandingGoalsRoutes(
  app: express.Express,
  options: StandingGoalsRoutesOptions = {}
): void {
  const getList = options.getList ?? getStandingGoalsList;
  const now = options.now ?? (() => Date.now());
  app.get("/api/standing-goals", (_req, res) => {
    const body: StandingGoalsResponse = {
      list: getList(),
      now: now(),
      staleAfterMs: 1.5 * STANDING_GOALS_SWEEP_INTERVAL_MS,
    };
    res.json(body);
  });
}
