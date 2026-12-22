/**
 * Local promotion history (mt#5692): an append-only, per-account log of operator changes plus
 * the sampler's promotional-observation marks.
 *
 * A private SQLite file in the owner-only conductor state directory. Rows are keyed by the
 * derived account binding token (never the account identifier) and hold only the validated,
 * structured change; there is no free text column and every row is re-validated on read, so a
 * corrupted or hand-edited row fails the read rather than being trusted. Nothing is ever updated
 * or deleted: a withdrawal is itself an event, which keeps the history and the calibration
 * isolation it implies. Each write is one immediate (write-locked) transaction that decides on
 * the state it read under the same lock.
 *
 * Local file only: no network, no provider read, no migration of any shared database.
 */
import { Database } from "bun:sqlite";
import { constants, promises as fsp } from "node:fs";
import { join } from "node:path";
import {
  promotionChangeSchema,
  type PromotionChange,
  type PromotionEvent,
  type PromotionMark,
} from "./promotions";

export const PROMOTION_STORE_FILE_NAME = "promotions.sqlite";
const PRIVATE_DIR_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;
const BUSY_TIMEOUT_MS = 2_000;
const MAX_EVENTS_PER_BINDING = 1_000;
const MAX_MARKS_PER_CALL = 500;
const BINDING_PATTERN = /^[0-9a-f]{16}$/;

export type StoredMark = PromotionMark & { readonly binding: string };

export interface PromotionStore {
  /** This account's history, oldest first. Empty when no store exists. */
  events(binding: string): Promise<readonly PromotionEvent[]>;
  /** Every account's history and marks, for local calibration only. */
  everything(): Promise<{
    readonly events: ReadonlyMap<string, readonly PromotionEvent[]>;
    readonly marks: readonly StoredMark[];
  }>;
  /**
   * Linearizable read-decide-append. `decide` is pure and synchronous and sees the history as
   * read inside the write lock; a null change appends nothing.
   */
  apply<T>(
    binding: string,
    now: number,
    decide: (events: readonly PromotionEvent[]) => {
      readonly value: T;
      readonly change: PromotionChange | null;
    }
  ): Promise<T>;
  /** Retains marks idempotently; resolves with the number newly retained. */
  mark(binding: string, marks: readonly PromotionMark[]): Promise<number>;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS promotion_events_v1 (
  binding TEXT NOT NULL,
  seq INTEGER NOT NULL,
  applied_at INTEGER NOT NULL,
  change TEXT NOT NULL,
  PRIMARY KEY (binding, seq)
) STRICT;
CREATE TABLE IF NOT EXISTS promotion_marks_v1 (
  binding TEXT NOT NULL,
  record_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  limit_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  duration_minutes INTEGER NOT NULL,
  observed_at INTEGER NOT NULL,
  PRIMARY KEY (binding, record_id, provider, limit_id, scope, duration_minutes, observed_at)
) STRICT`;

interface EventRow {
  binding: string;
  seq: number;
  applied_at: number;
  change: string;
}
interface MarkRow {
  binding: string;
  record_id: string;
  provider: string;
  limit_id: string;
  scope: string;
  duration_minutes: number;
  observed_at: number;
}

function checkBinding(binding: string): void {
  if (!BINDING_PATTERN.test(binding)) throw new Error("invalid binding");
}

function toEvent(row: EventRow): PromotionEvent {
  // Re-validated: a stored row is trusted no more than operator input.
  const change = promotionChangeSchema.parse(JSON.parse(row.change));
  return { seq: row.seq, appliedAt: row.applied_at, change };
}

const toMark = (r: MarkRow): StoredMark => ({
  binding: r.binding,
  recordId: r.record_id,
  provider: r.provider,
  limitId: r.limit_id,
  scope: r.scope,
  durationMinutes: r.duration_minutes,
  observedAt: r.observed_at,
});

/** SQLite-backed store under an owner-only state directory. Throws when unusable. */
export function createFilePromotionStore(stateDir: string): PromotionStore {
  const path = join(stateDir, PROMOTION_STORE_FILE_NAME);

  /** False when there is no store yet; throws when the path is not a private regular file. */
  async function exists(): Promise<boolean> {
    try {
      const stat = await fsp.lstat(path);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("store is not a file");
      if ((stat.mode & 0o077) !== 0) throw new Error("store is not private");
      const uid = process.getuid?.();
      if (uid !== undefined && stat.uid !== uid) throw new Error("store is not owned");
      return true;
    } catch (error) {
      if ((error as { code?: unknown }).code === "ENOENT") return false;
      throw error;
    }
  }

  async function prepare(): Promise<void> {
    await fsp.mkdir(stateDir, { recursive: true, mode: PRIVATE_DIR_MODE });
    const dir = await fsp.lstat(stateDir);
    if (!dir.isDirectory() || dir.isSymbolicLink()) throw new Error("state dir is not a directory");
    const handle = await fsp.open(
      path,
      constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW,
      PRIVATE_FILE_MODE
    );
    try {
      if (!(await handle.stat()).isFile()) throw new Error("store is not a regular file");
      await handle.chmod(PRIVATE_FILE_MODE);
    } finally {
      await handle.close();
    }
  }

  function open(): Database {
    const db = new Database(path, { readwrite: true, create: false });
    try {
      db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
      db.exec(SCHEMA);
      return db;
    } catch (error) {
      db.close(false);
      throw error;
    }
  }

  const readEvents = (db: Database, binding: string): PromotionEvent[] =>
    db
      .query<
        EventRow,
        [string]
      >("SELECT binding, seq, applied_at, change FROM promotion_events_v1 WHERE binding = ? ORDER BY seq")
      .all(binding)
      .map(toEvent);

  return {
    async events(binding) {
      checkBinding(binding);
      if (!(await exists())) return [];
      const db = open();
      try {
        return readEvents(db, binding);
      } finally {
        db.close(false);
      }
    },

    async everything() {
      if (!(await exists())) return { events: new Map(), marks: [] };
      const db = open();
      try {
        const events = new Map<string, PromotionEvent[]>();
        const rows = db
          .query<
            EventRow,
            []
          >("SELECT binding, seq, applied_at, change FROM promotion_events_v1 ORDER BY binding, seq")
          .all();
        for (const row of rows) {
          events.set(row.binding, [...(events.get(row.binding) ?? []), toEvent(row)]);
        }
        const marks = db
          .query<
            MarkRow,
            []
          >("SELECT binding, record_id, provider, limit_id, scope, duration_minutes, observed_at FROM promotion_marks_v1")
          .all()
          .map(toMark);
        return { events, marks };
      } finally {
        db.close(false);
      }
    },

    async apply(binding, now, decide) {
      checkBinding(binding);
      await prepare();
      await exists();
      const db = open();
      try {
        let result: { readonly value: unknown } | undefined;
        db.transaction((): void => {
          const events = readEvents(db, binding);
          const { value, change } = decide(events);
          if (change !== null) {
            if (events.length >= MAX_EVENTS_PER_BINDING) {
              throw new Error("promotion history limit reached");
            }
            const parsed = promotionChangeSchema.parse(change);
            const seq = (events.at(-1)?.seq ?? 0) + 1;
            db.query(
              "INSERT INTO promotion_events_v1 (binding, seq, applied_at, change) VALUES (?, ?, ?, ?)"
            ).run(binding, seq, now, JSON.stringify(parsed));
          }
          result = { value };
        }).immediate();
        if (result === undefined) throw new Error("promotion transaction produced no result");
        return result.value as never;
      } finally {
        db.close(false);
      }
    },

    async mark(binding, marks) {
      checkBinding(binding);
      if (marks.length === 0) return 0;
      if (marks.length > MAX_MARKS_PER_CALL) throw new Error("too many marks");
      await prepare();
      await exists();
      const db = open();
      try {
        let added = 0;
        const insert = db.query(
          `INSERT INTO promotion_marks_v1
             (binding, record_id, provider, limit_id, scope, duration_minutes, observed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`
        );
        db.transaction((): void => {
          for (const m of marks) {
            const r = insert.run(
              binding,
              m.recordId,
              m.provider,
              m.limitId,
              m.scope,
              m.durationMinutes,
              m.observedAt
            );
            added += r.changes;
          }
        }).immediate();
        return added;
      } finally {
        db.close(false);
      }
    },
  };
}
