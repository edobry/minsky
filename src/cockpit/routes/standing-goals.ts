/**
 * The list of main goals that stand still, for the card on the first page (mt#6195).
 *
 *   GET /api/standing-goals — `{ list, now, staleAfterMs }`
 *
 * Movement, messages and notes come from the last hourly check. Questions are read at
 * request time so that answering one takes effect before the next check. A GET never
 * invokes the watcher, whose work includes sending messages.
 */
import type express from "express";
import type { StandingGoalsList } from "@minsky/domain/watch/standing-goals-look";
import type { OpenAsk } from "@minsky/domain/watch/standing-goals";
import { queryGoalQuestions } from "@minsky/domain/watch/standing-goals-readers";
import { withCurrentQuestions } from "@minsky/domain/watch/standing-goals-speak";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import { log } from "@minsky/shared/logger";
import { createCachedSqlDbGetter, describeServerPersistenceUnavailability } from "../db-providers";
import {
  getStandingGoalsSnapshot,
  STANDING_GOALS_SWEEP_INTERVAL_MS,
} from "../standing-goals-sweeper";

const getDb = createCachedSqlDbGetter({ cacheNegative: false });

async function readOpenQuestions(goalIds: string[], nowMs: number) {
  const db = await getDb();
  if (!db) throw new Error(await describeServerPersistenceUnavailability());
  return queryGoalQuestions(db, goalIds, nowMs);
}

export interface StandingGoalsResponse {
  list: StandingGoalsList | null;
  now: number;
  /** A look older than this is a pause: 1.5 intervals, as between two looks. */
  staleAfterMs: number;
}

export interface StandingGoalsRoutesOptions {
  readQuestions?: (goalIds: string[], nowMs: number) => Promise<ReadonlyMap<string, OpenAsk[]>>;
  now?: () => number;
}

export function mountStandingGoalsRoutes(
  app: express.Express,
  options: StandingGoalsRoutesOptions = {}
): void {
  const readQuestions = options.readQuestions ?? readOpenQuestions;
  const now = options.now ?? (() => Date.now());
  app.get("/api/standing-goals", async (_req, res) => {
    const snapshot = getStandingGoalsSnapshot();
    const nowMs = now();
    let list = snapshot?.list ?? null;
    if (snapshot && list?.state === "looked" && snapshot.questionGoals.length > 0) {
      const { questionGoals } = snapshot;
      const ids = questionGoals.map((goal) => goal.id);
      const questions = await readQuestions(ids, nowMs).catch((error: unknown) => {
        log.warn("cockpit: could not read main goal questions", {
          error: getLoggableErrorSummary(error),
        });
        return null;
      });
      list = { ...list, lines: withCurrentQuestions(list.lines, questionGoals, questions) };
    }
    const body: StandingGoalsResponse = {
      list,
      now: nowMs,
      staleAfterMs: 1.5 * STANDING_GOALS_SWEEP_INTERVAL_MS,
    };
    res.json(body);
  });
}
