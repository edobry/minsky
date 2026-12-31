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
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { WEEK_MINUTES } from "./reset-use";
import { hasTable, privateSqliteFile } from "./private-sqlite-file";
import { validatePromotionHistory } from "./promotion-projection";
import {
  checkPromotionBinding as checkBinding,
  promotionChangeSchema,
  type PromotionChange,
  type PromotionEvent,
  type PromotionMark,
} from "./promotions";

export const PROMOTION_STORE_FILE_NAME = "promotions.sqlite";
const EVENTS_TABLE = "promotion_events_v1";
const MAX_EVENTS_PER_BINDING = 1_000;
const MAX_MARKS_PER_CALL = 500;

export type StoredMark = PromotionMark & { readonly binding: string };

export interface PromotionHistory {
  readonly events: ReadonlyMap<string, readonly PromotionEvent[]>;
  readonly marks: readonly StoredMark[];
}

export interface PromotionStore {
  /** This account's history, oldest first. Empty when no store exists. */
  events(binding: string): Promise<readonly PromotionEvent[]>;
  /** Every account's history and marks, for local calibration only. */
  everything(): Promise<PromotionHistory>;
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

/** Full account histories are append-only. A filtered index need not be contiguous. */
function historyEvent(row: EventRow, index: number): PromotionEvent {
  if (row.seq !== index + 1 || row.seq > MAX_EVENTS_PER_BINDING) {
    throw new Error("invalid promotion sequence");
  }
  if (!Number.isSafeInteger(row.applied_at) || row.applied_at < 0) {
    throw new Error("invalid promotion time");
  }
  return toEvent(row);
}

const readEvents = (db: Database, binding: string): PromotionEvent[] =>
  db
    .query<
      EventRow,
      [string]
    >("SELECT binding, seq, applied_at, change FROM promotion_events_v1 WHERE binding = ? ORDER BY seq")
    .all(binding)
    .map(historyEvent);

/** A hint kept by the notice job across processes. Never copy offer text or
 * account identifiers into the cursor. Ordinary readers still get the full log. */
export interface MeterIndex {
  readonly now: number;
  load(): string | undefined;
  save(value: string): void;
}

const pointer = z.strictObject({
  generation: z.string(),
  builtAt: z.int(),
  nextAt: z.int().nullable(),
  rows: z.array(z.int().positive()).max(MAX_EVENTS_PER_BINDING),
});

function fileGeneration(path: string) {
  // SQLite data_version is local to one connection. The scheduled reader opens
  // a new one on every tick. Include sidecar writes and same-sequence replacements.
  return [path, `${path}-wal`]
    .map((file) => {
      const s = lstatSync(file, { bigint: true, throwIfNoEntry: false });
      return s ? [s.dev, s.ino, s.size, s.ctimeNs, s.mtimeNs].join(":") : "-";
    })
    .join("/");
}

function meterRows(events: readonly PromotionEvent[], now: number) {
  const offers = new Map<string, { record: number; shown?: number; leavesAt: number }>();
  let nextAt: number | null = null;
  for (const { appliedAt, change, seq } of events) {
    if (appliedAt > now) {
      nextAt = Math.min(appliedAt, nextAt ?? appliedAt);
      continue;
    }
    if (change.action === "record") {
      const { id, terms, provider, endsAt } = change.record;
      // Even an expired boost can explain a measurement in the current week.
      offers.delete(id);
      if (
        terms.kind === "usage-boost" &&
        provider === "anthropic" &&
        endsAt > now - WEEK_MINUTES * 60_000
      )
        offers.set(id, { record: seq, leavesAt: endsAt + WEEK_MINUTES * 60_000 });
    } else if (change.action === "withdraw") {
      offers.delete(change.id);
    } else {
      const offer = offers.get(change.id);
      if (offer) {
        if (change.action === "confirm" && change.availability === "shown") offer.shown = seq;
        else delete offer.shown;
      }
    }
  }
  const rows: number[] = [];
  for (const { record, shown, leavesAt } of offers.values()) {
    if (!shown) continue;
    rows.push(record, shown);
    nextAt = Math.min(leavesAt, nextAt ?? leavesAt);
  }
  return { rows: rows.sort((a, b) => a - b), nextAt };
}

// Bind the complete selection to this source and both time boundaries. A torn
// or older hint, including a missing pair, is a cache miss, never a withdrawal.
function meterGeneration(
  key: string,
  { builtAt, nextAt, rows }: Omit<z.infer<typeof pointer>, "generation">
) {
  return createHash("sha256")
    .update(JSON.stringify([key, builtAt, nextAt, rows]))
    .digest("hex");
}

function readPointer(raw: string | undefined) {
  if (!raw) return null;
  try {
    return pointer.safeParse(JSON.parse(raw)).data ?? null;
  } catch {
    // intentional-swallow: a broken hint is rebuilt from the independently read source below.
    return null;
  }
}

function readMeterRows(db: Database, binding: string, generation: string, index: MeterIndex) {
  const latest = db
    .query<
      { seq: number },
      [string]
    >("SELECT seq FROM promotion_events_v1 WHERE binding = ? ORDER BY seq DESC LIMIT 1")
    .get(binding);
  if (!latest) return [];
  const key = [binding, latest.seq, generation].join("/");
  const cached = readPointer(index.load());
  if (
    cached &&
    cached.generation === meterGeneration(key, cached) &&
    cached.builtAt <= index.now &&
    (cached.nextAt === null || cached.nextAt > index.now)
  ) {
    if (!cached.rows.length) return [];
    const selected = db
      .query<EventRow, [string, string]>(
        `SELECT binding, seq, applied_at, change FROM promotion_events_v1
       WHERE binding = ? AND seq IN (SELECT value FROM json_each(?)) ORDER BY seq`
      )
      .all(binding, JSON.stringify(cached.rows));
    if (
      selected.length === cached.rows.length &&
      selected.every((row, i) => row.seq === cached.rows[i])
    )
      return selected.map(toEvent);
  }
  const events = readEvents(db, binding);
  const cursor = { builtAt: index.now, ...meterRows(events, index.now) };
  index.save(JSON.stringify({ generation: meterGeneration(key, cursor), ...cursor }));
  const selected = new Set(cursor.rows);
  return events.filter((event) => selected.has(event.seq));
}

/**
 * One account's history, oldest first. With a scheduled meter index, return only the confirmed
 * boost pairs needed by the current period. Neither form changes the promotion file.
 * The file is opened for reading
 * only and no table is created, so a missing file, an empty one and one that holds no promotion
 * table yet have no history and stay as they are. `PromotionStore.events` opens the file for
 * writing and brings its tables.
 *
 * It repairs nothing either: after a write that was cut off it throws until a store that may
 * write has opened the file.
 */
export async function readPromotionEvents(
  stateDir: string,
  binding: string,
  meter?: MeterIndex
): Promise<readonly PromotionEvent[]> {
  checkBinding(binding);
  const { exists, openReadOnly } = privateSqliteFile(stateDir, PROMOTION_STORE_FILE_NAME, SCHEMA);
  if (!(await exists())) return [];
  const path = join(stateDir, PROMOTION_STORE_FILE_NAME);
  const generation = meter && fileGeneration(path);
  const db = openReadOnly();
  try {
    if (!hasTable(db, EVENTS_TABLE)) return [];
    if (!meter || !generation) return readEvents(db, binding);
    const events: PromotionEvent[] = [];
    db.transaction(() => {
      events.push(...readMeterRows(db, binding, generation, meter));
    }).deferred();
    if (fileGeneration(path) !== generation)
      throw new Error("promotion file changed during comparison");
    return events;
  } finally {
    db.close(false);
  }
}

/** Collect the raw rows under one reader lock, then release it before parsing private changes. */
function readHistory(db: Database): PromotionHistory {
  let rows: EventRow[] = [];
  let marks: MarkRow[] = [];
  db.transaction(() => {
    // A new file may hold only pace plans. Exactly one missing table is damage.
    if (!hasTable(db, EVENTS_TABLE)) {
      if (hasTable(db, "promotion_marks_v1")) throw new Error("incomplete promotion history");
      return;
    }
    rows = db
      .query<
        EventRow,
        []
      >("SELECT binding, seq, applied_at, change FROM promotion_events_v1 ORDER BY binding, seq")
      .all();
    marks = db
      .query<MarkRow, []>(
        `SELECT binding, record_id, provider, limit_id, scope, duration_minutes, observed_at
           FROM promotion_marks_v1`
      )
      .all();
  }).deferred();

  const events = new Map<string, PromotionEvent[]>();
  for (const row of rows) {
    checkBinding(row.binding);
    const group = events.get(row.binding) ?? [];
    group.push(historyEvent(row, group.length));
    events.set(row.binding, group);
  }
  const history = { events, marks: marks.map(toMark) };
  validatePromotionHistory(history);
  return history;
}

/** SQLite-backed store under an owner-only state directory. Throws when unusable. */
export function createFilePromotionStore(stateDir: string): PromotionStore {
  // The file is shared with the pace plans (`pace-plan-store.ts`); each store owns its tables.
  const { exists, prepare, open, openReadOnly } = privateSqliteFile(
    stateDir,
    PROMOTION_STORE_FILE_NAME,
    SCHEMA
  );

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
      const db = openReadOnly();
      try {
        return readHistory(db);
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
