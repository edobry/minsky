/**
 * Recurring stale-suspended-ask close sweep (mt#3001).
 *
 * `quality.review` asks are filed when a PR is created and before a merge
 * attempt, and closed when that PR merges (mt#2593). One whose PR never
 * merges can be left in `suspended`, and so in the operator inbox, with
 * nothing to close it. This module is the recurring reconciliation layer that
 * retires it once its parent task is over.
 *
 * ## Covers
 *   - Suspended `quality.review` asks whose parent task has since reached a
 *     terminal status — the mt#2760 backfill semantics made recurring.
 *     Coverage of gh#-parented asks depends on the caller-supplied status map
 *     (multi-backend task service); an ask whose parent never resolves stays
 *     open.
 *
 * ## Does NOT cover
 *   - `direction.decide` and every other kind — never touched.
 *   - `authorization.approve` asks: NEVER auto-closed by this sweep. The
 *     subject of such an ask can legitimately outlive its parent task (an
 *     authorization can be deliberately rehomed to a follow-up task while the
 *     original task closes around it), so parent-terminal is not evidence the
 *     question was answered. Closing one discarded a live, unanswered operator
 *     decision (ask#6024, 2026-07-25 — see mt#3215).
 *   - Commit-authorization asks (`authorization.approve` carrying
 *     `metadata.commitMessage`). `sessionCommit` filed one per commit until
 *     mt#4926 removed that, and this sweep retired the ones left behind by a
 *     refused commit. None are filed now, so there is nothing to retire.
 *
 * ## Invocation path
 * `startStaleAskCloseSweeper` (src/cockpit/sweepers.ts) runs this in the
 * cockpit daemon on a 15-minute cadence, building the task-status map from
 * the server task service. All operations are best-effort: a failure on one
 * ask never stops the sweep, and a missing/empty status map degrades safely
 * (nothing closes).
 */

import { log } from "@minsky/shared/logger";
import type { Ask } from "./types";
import type { AskRepository } from "./repository";
import { closeAskAsResolved } from "./close-as-resolved";
import { isTerminal } from "../tasks/workflows";
import { getLoggableErrorSummary } from "../errors/index";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Per-sweep batch cap — bounds a single sweep's DB work. */
export const DEFAULT_STALE_CLOSE_BATCH_LIMIT = 200;

/** Responder recorded when a parent task's terminal status resolves the ask. */
export const RESPONDER_PARENT_TERMINAL = "system:parent-task-terminal";

const KIND_QUALITY_REVIEW = "quality.review";

// ---------------------------------------------------------------------------
// Shapes
// ---------------------------------------------------------------------------

/** Options for one sweep pass. */
export interface StaleSuspendedCloseOptions {
  /**
   * Task id → status map for parent-terminal classification. An empty map is
   * safe: no parent-terminal close fires (missing entries are treated as
   * not-terminal, never as terminal).
   */
  taskStatusById: ReadonlyMap<string, string>;
  /** Batch cap override; defaults to {@link DEFAULT_STALE_CLOSE_BATCH_LIMIT}. */
  batchLimit?: number;
}

/** Outcome counts for one sweep pass. */
export interface StaleSuspendedCloseOutcome {
  /** Suspended asks examined this pass (after the batch cap). */
  scanned: number;
  /** Closed because the parent task is terminal. */
  closedParentTerminal: number;
  /** Examined and deliberately left open. */
  untouched: number;
  /** Per-ask failures (logged, never thrown). */
  errors: number;
  /** Suspended asks beyond the batch cap, deferred to the next pass. */
  deferred: number;
}

// ---------------------------------------------------------------------------
// Classification
// ---------------------------------------------------------------------------

/**
 * True when the ask's parent task has reached a terminal status. Matches
 * scripts/backfill-close-stale-asks.ts (mt#2760), and — since mt#3010 —
 * consumes the registry's `isTerminal` predicate directly rather than a
 * hand-maintained literal Set (this file's copy also carried a harmless
 * orphan "COMPLETED" entry no live status ever matches; see mt#3010 spec).
 * Membership is checked case-insensitively: non-minsky backends report
 * lowercase states (e.g. a GitHub issue's "closed"), and a case miss here
 * silently exempts exactly the gh#-parented asks this sweep exists to cover.
 */
function isParentTerminal(ask: Ask, taskStatusById: ReadonlyMap<string, string>): boolean {
  if (!ask.parentTaskId) return false;
  const status = taskStatusById.get(ask.parentTaskId);
  return status !== undefined && isTerminal(status.toUpperCase());
}

// ---------------------------------------------------------------------------
// Sweep
// ---------------------------------------------------------------------------

/**
 * Run one stale-suspended-ask close pass. Never throws; every failure is
 * counted and logged. Idempotent — an ask another actor already closed is a
 * no-op (`closeAskAsResolved` handles the advancer race).
 */
export async function runStaleSuspendedAskCloseSweep(
  repo: AskRepository,
  options: StaleSuspendedCloseOptions
): Promise<StaleSuspendedCloseOutcome> {
  const batchLimit = options.batchLimit ?? DEFAULT_STALE_CLOSE_BATCH_LIMIT;
  const outcome: StaleSuspendedCloseOutcome = {
    scanned: 0,
    closedParentTerminal: 0,
    untouched: 0,
    errors: 0,
    deferred: 0,
  };

  let suspended: Ask[];
  try {
    suspended = await repo.listByState("suspended");
  } catch (err) {
    log.warn("stale-ask close sweep: could not list suspended asks", {
      message: getLoggableErrorSummary(err),
    });
    return outcome;
  }

  // Oldest first (PR #2146 R1): the batch cap must defer the NEWEST debris,
  // never starve the oldest — accumulated inbox debt retires first.
  const batch = [...suspended]
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
    .slice(0, batchLimit);
  outcome.deferred = suspended.length - batch.length;
  if (outcome.deferred > 0) {
    // No silent caps: surface what this pass did not examine.
    log.info("stale-ask close sweep: batch cap reached; remainder deferred to next pass", {
      batchLimit,
      deferred: outcome.deferred,
    });
  }

  for (const ask of batch) {
    outcome.scanned += 1;
    if (ask.kind !== KIND_QUALITY_REVIEW || !isParentTerminal(ask, options.taskStatusById)) {
      outcome.untouched += 1;
      continue;
    }
    try {
      const closed = await closeAskAsResolved(repo, ask.id, {
        responder: RESPONDER_PARENT_TERMINAL,
        payload: {
          sweep: "stale-suspended-close",
          task: "mt#3001",
          parentTaskId: ask.parentTaskId,
        },
      });
      if (closed.kind === "closed" || closed.kind === "cancelled") {
        outcome.closedParentTerminal += 1;
      } else if (closed.kind === "already-terminal" || closed.kind === "not-found") {
        outcome.untouched += 1;
      } else {
        outcome.errors += 1;
      }
    } catch (err) {
      outcome.errors += 1;
      log.debug("stale-ask close sweep: could not retire ask (best-effort)", {
        askId: ask.id,
        message: getLoggableErrorSummary(err),
      });
    }
  }

  if (outcome.closedParentTerminal > 0) {
    log.info("stale-ask close sweep: retired stale suspended asks", { ...outcome });
  }
  return outcome;
}
