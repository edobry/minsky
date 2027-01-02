/**
 * Where the pace plans are kept (mt#6285): one more table in the private local file that already
 * holds the promotion history, so there is no second datastore.
 *
 * Append-only and per account: recording a plan adds a row, and the newest row is the plan in
 * force. Nothing is updated or deleted, so every earlier plan stays readable as history. Rows are
 * keyed by the derived account binding (never the account identifier) and are validated again on
 * every read: a damaged or hand-edited row fails the read instead of being trusted.
 *
 * Local file only: no network, no provider read, no shared database.
 */
import { isDeepStrictEqual } from "node:util";
import type { Database } from "bun:sqlite";
import { pacePlanSchema, type PacePlan, type StoredPacePlan } from "./pace-plan";
import { hasTable, privateSqliteFile } from "./private-sqlite-file";
import { PROMOTION_STORE_FILE_NAME } from "./promotion-store";

const MAX_PLANS_PER_BINDING = 1_000;
const BINDING_PATTERN = /^[0-9a-f]{16}$/;

export interface PacePlanGuard {
  readonly previous: StoredPacePlan | null;
  /** Recheck the independent decision after asynchronous filesystem preparation. */
  readonly revalidate: () => Promise<boolean>;
  /** Run the synchronous append while the operator decision cannot change. */
  readonly fence: (append: () => StoredPacePlan | null) => Promise<StoredPacePlan | null>;
  /** Check the request and account generation immediately before and after insertion. */
  readonly authorized: () => boolean;
}

export interface PacePlanStore {
  /** This account's plans, oldest first. Empty when no store exists. */
  history(binding: string): Promise<readonly StoredPacePlan[]>;
  /** Appends a plan; it replaces the one before as the plan in force. */
  record(binding: string, now: number, plan: PacePlan): Promise<StoredPacePlan>;
  /** An older store without a conditional append cannot confirm a personal request. */
  recordIfUnchanged?(
    binding: string,
    now: number,
    plan: PacePlan,
    guard: PacePlanGuard
  ): Promise<StoredPacePlan | null>;
}

const PLANS_TABLE = "pace_plans_v1";
const SCHEMA = `
CREATE TABLE IF NOT EXISTS pace_plans_v1 (
  binding TEXT NOT NULL,
  seq INTEGER NOT NULL,
  recorded_at INTEGER NOT NULL,
  plan TEXT NOT NULL,
  PRIMARY KEY (binding, seq)
) STRICT`;

interface PlanRow {
  seq: number;
  recorded_at: number;
  plan: string;
}

function checkBinding(binding: string): void {
  if (!BINDING_PATTERN.test(binding)) throw new Error("invalid binding");
}

const toStored = (row: PlanRow): StoredPacePlan => ({
  seq: row.seq,
  recordedAt: row.recorded_at,
  // Validated again: a stored row is trusted no more than what a caller passes.
  plan: pacePlanSchema.parse(JSON.parse(row.plan)),
});

const readPlans = (db: Database, binding: string): StoredPacePlan[] =>
  db
    .query<
      PlanRow,
      [string]
    >("SELECT seq, recorded_at, plan FROM pace_plans_v1 WHERE binding = ? ORDER BY seq")
    .all(binding)
    .map(toStored);

/** SQLite-backed store under an owner-only state directory. Throws when unusable. */
export function createFilePacePlanStore(stateDir: string): Required<PacePlanStore> {
  const file = privateSqliteFile(stateDir, PROMOTION_STORE_FILE_NAME, SCHEMA);
  async function append(
    binding: string,
    now: number,
    plan: PacePlan,
    guard?: PacePlanGuard
  ): Promise<StoredPacePlan | null> {
    checkBinding(binding);
    const parsed = pacePlanSchema.parse(plan);
    if (guard && !guard.authorized()) return null;
    await file.prepare();
    await file.exists();
    if (guard && (!guard.authorized() || !(await guard.revalidate()) || !guard.authorized())) {
      return null;
    }
    const db = file.open();
    try {
      // Never wait for another SQLite writer while holding the operator decision.
      if (guard) db.exec("PRAGMA busy_timeout = 0");
      const revoked = new Error("Pace authorization changed");
      const commit = (): StoredPacePlan | null => {
        // Bun types immediate() as void. Only return the staged plan after COMMIT succeeds.
        let stored: StoredPacePlan | null = null;
        const write = db.transaction(() => {
          if (guard) {
            // Read under the same write lock as the append. Another caller may have
            // changed the plan while the command was verifying the operator decision.
            const current = readPlans(db, binding).at(-1) ?? null;
            if (!isDeepStrictEqual(current, guard.previous) || !guard.authorized()) return;
          }
          const last = db
            .query<
              { seq: number; plans: number },
              [string]
            >("SELECT coalesce(max(seq), 0) AS seq, count(*) AS plans FROM pace_plans_v1 WHERE binding = ?")
            .get(binding);
          if ((last?.plans ?? 0) >= MAX_PLANS_PER_BINDING) {
            throw new Error("pace plan history limit reached");
          }
          const seq = (last?.seq ?? 0) + 1;
          db.query(
            "INSERT INTO pace_plans_v1 (binding, seq, recorded_at, plan) VALUES (?, ?, ?, ?)"
          ).run(binding, seq, now, JSON.stringify(parsed));
          if (guard && !guard.authorized()) throw revoked;
          stored = { seq, recordedAt: now, plan: parsed };
        });
        try {
          write.immediate();
          return stored;
        } catch (error) {
          if (error === revoked) return null;
          throw error;
        }
      };
      return guard ? await guard.fence(commit) : commit();
    } finally {
      db.close(false);
    }
  }

  return {
    async history(binding) {
      checkBinding(binding);
      if (!(await file.exists())) return [];
      // Read only: a read, a preview and the page must leave the file exactly as it was, also
      // when the promotion history made the file and no plan was ever recorded in it.
      const db = file.openReadOnly();
      try {
        return hasTable(db, PLANS_TABLE) ? readPlans(db, binding) : [];
      } finally {
        db.close(false);
      }
    },

    async record(binding, now, plan) {
      const stored = await append(binding, now, plan);
      if (stored === null) throw new Error("pace plan transaction produced no result");
      return stored;
    },
    recordIfUnchanged: (binding, now, plan, guard) => append(binding, now, plan, guard),
  };
}
