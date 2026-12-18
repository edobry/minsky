/**
 * Shared planner for the `ask#N` / `mem#N` / `ws#N` short-id backfill scripts.
 *
 * Pure — no I/O, no randomness — so the same input always produces the same
 * plan and it can be unit-tested without a DB. Each backfill script
 * (`scripts/backfill-{ask,memory,session}-short-ids.ts`) calls
 * `planShortIdBackfill` with its own prefix and primary-key field name.
 */

import { nextShortId } from "@minsky/domain/utils/short-id";
import { toTimeMs } from "./backfill-common";

/** Row fields the planner reads, plus the primary-key field named by `K`. */
export type ShortIdCandidateRow<K extends string> = Record<K, string> & {
  shortId: string | null;
  createdAt: string | Date;
};

/** One planned `<key> -> <prefix>#N` assignment. */
export type ShortIdAssignment<K extends string> = Record<K, string> & { shortId: string };

export interface ShortIdBackfillPlan<K extends string> {
  /** Assignments to apply, in the order they should be written. */
  assignments: ShortIdAssignment<K>[];
  /** Rows that already had a short_id and are left untouched (idempotent skip). */
  alreadyAssigned: number;
  /** Total rows considered. */
  total: number;
}

/**
 * Plan `<prefix>#N` assignments for every row lacking a short_id,
 * oldest-first by `createdAt`.
 *
 * Idempotent by construction: rows that already carry a `shortId` are
 * excluded from `assignments` entirely (counted only in `alreadyAssigned`),
 * so re-planning over a partially-backfilled table only proposes the
 * remaining gaps.
 *
 * @param keyField name of the row's primary-key field (e.g. `"id"`, `"sessionId"`),
 *   copied into each assignment under the same name.
 */
export function planShortIdBackfill<K extends string>(
  rows: ShortIdCandidateRow<K>[],
  prefix: string,
  keyField: K
): ShortIdBackfillPlan<K> {
  const total = rows.length;
  const withShortId = rows.filter((r) => !!r.shortId);
  const missing = rows.filter((r) => !r.shortId);

  const sorted = [...missing].sort((a, b) => toTimeMs(a.createdAt) - toTimeMs(b.createdAt));

  // Seed the live-id set with everything already assigned so the first
  // proposed id in this batch never collides with a short_id minted at
  // create time (e.g. a row created after migration-deploy but before the
  // script ran). Grows as each assignment is planned so ids stay monotonic
  // and unique WITHIN the batch too.
  let liveIds: string[] = withShortId
    .map((r) => r.shortId)
    .filter((s): s is string => typeof s === "string");

  const assignments: ShortIdAssignment<K>[] = [];
  for (const row of sorted) {
    const next = nextShortId(prefix, liveIds, []);
    assignments.push({ [keyField]: row[keyField], shortId: next } as ShortIdAssignment<K>);
    liveIds = [...liveIds, next];
  }

  return { assignments, alreadyAssigned: withShortId.length, total };
}
