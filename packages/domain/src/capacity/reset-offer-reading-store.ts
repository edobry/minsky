/**
 * Stored readings of the account's unused limit resets, and the uses seen between them.
 *
 * A private SQLite file in the owner-only conductor state directory, keyed by the derived
 * account binding token (never the account identifier). A row holds one validated reading and no
 * page text, and every row is validated again on read, so a hand-edited row fails the read. A
 * reading that says the same as the latest row only moves that row's time forward: a row is a
 * change, and its `readAt` is when it was last seen. A write is one immediate transaction that
 * decides on the rows it read under the same lock.
 *
 * Local file only: no network, no provider read, no shared database.
 */
import { Database } from "bun:sqlite";
import { constants, promises as fsp } from "node:fs";
import { join } from "node:path";
import {
  resetOfferReadingSchema,
  resetUseSchema,
  usesBetween,
  type ResetOfferReading,
  type ResetOfferView,
  type ResetUse,
} from "./reset-offer-reading";

export const RESET_OFFER_STORE_FILE_NAME = "reset-offer-readings.sqlite";
const PRIVATE_DIR_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;
const BUSY_TIMEOUT_MS = 2_000;
const BINDING_PATTERN = /^[0-9a-f]{16}$/;
/** Rows kept per account in each table; the oldest go first. */
const MAX_ROWS = 2_000;
const USES_REPORTED = 20;

/** `confirmed`: the same as the latest row, whose time moved. `ignored-older`: nothing written. */
export type RecordOutcome = "added" | "confirmed" | "ignored-older";

export interface RecordResult {
  readonly outcome: RecordOutcome;
  /** Uses this reading revealed, against the last known reading before it. */
  readonly uses: readonly ResetUse[];
}

export interface ResetOfferStore {
  /** This account's latest reading, its last known one and its recent uses. Empty when no store exists. */
  view(binding: string): Promise<ResetOfferView>;
  record(binding: string, reading: ResetOfferReading): Promise<RecordResult>;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS reset_offer_readings_v1 (
  binding TEXT NOT NULL,
  seq INTEGER NOT NULL,
  first_read_at INTEGER NOT NULL,
  read_at INTEGER NOT NULL,
  known INTEGER NOT NULL,
  reading TEXT NOT NULL,
  PRIMARY KEY (binding, seq)
) STRICT;
CREATE TABLE IF NOT EXISTS reset_offer_uses_v1 (
  binding TEXT NOT NULL,
  seq INTEGER NOT NULL,
  used TEXT NOT NULL,
  PRIMARY KEY (binding, seq)
) STRICT`;

interface ReadingRow {
  seq: number;
  reading: string;
}

const LATEST = "SELECT seq, reading FROM reset_offer_readings_v1 WHERE binding = ?";
const NEWEST_FIRST = "ORDER BY seq DESC LIMIT 1";

function checkBinding(binding: string): void {
  if (!BINDING_PATTERN.test(binding)) throw new Error("invalid binding");
}

// Validated again: a stored row is trusted no more than a fresh reading.
const toReading = (row: ReadingRow): ResetOfferReading =>
  resetOfferReadingSchema.parse(JSON.parse(row.reading));

/** What a reading says, apart from when it was read. */
const contentOf = (reading: ResetOfferReading): string => JSON.stringify({ ...reading, readAt: 0 });

/** SQLite-backed store under an owner-only state directory. Throws when unusable. */
export function createFileResetOfferStore(stateDir: string): ResetOfferStore {
  const path = join(stateDir, RESET_OFFER_STORE_FILE_NAME);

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

  const latestRow = (db: Database, binding: string): ReadingRow | null =>
    db.query<ReadingRow, [string]>(`${LATEST} ${NEWEST_FIRST}`).get(binding);
  const knownRow = (db: Database, binding: string): ReadingRow | null =>
    db.query<ReadingRow, [string]>(`${LATEST} AND known = 1 ${NEWEST_FIRST}`).get(binding);

  return {
    async view(binding) {
      checkBinding(binding);
      if (!(await exists())) return { latest: null, lastKnown: null, uses: [] };
      const db = open();
      try {
        const latest = latestRow(db, binding);
        const known = knownRow(db, binding);
        const lastKnown = known === null ? null : toReading(known);
        const uses = db
          .query<{ used: string }, [string, number]>(
            "SELECT used FROM reset_offer_uses_v1 WHERE binding = ? ORDER BY seq DESC LIMIT ?"
          )
          .all(binding, USES_REPORTED)
          .map((row) => resetUseSchema.parse(JSON.parse(row.used)))
          .reverse();
        return {
          latest: latest === null ? null : toReading(latest),
          lastKnown: lastKnown?.kind === "known" ? lastKnown : null,
          uses,
        };
      } finally {
        db.close(false);
      }
    },

    async record(binding, reading) {
      checkBinding(binding);
      const next = resetOfferReadingSchema.parse(reading);
      await prepare();
      await exists();
      const db = open();
      try {
        let result: RecordResult | undefined;
        db.transaction((): void => {
          const row = latestRow(db, binding);
          const latest = row === null ? null : toReading(row);
          if (latest !== null && next.readAt < latest.readAt) {
            result = { outcome: "ignored-older", uses: [] };
            return;
          }
          if (row !== null && latest !== null && contentOf(latest) === contentOf(next)) {
            db.query(
              "UPDATE reset_offer_readings_v1 SET read_at = ?, reading = ? WHERE binding = ? AND seq = ?"
            ).run(next.readAt, JSON.stringify(next), binding, row.seq);
            result = { outcome: "confirmed", uses: [] };
            return;
          }
          const known = knownRow(db, binding);
          const lastKnown = known === null ? null : toReading(known);
          const uses =
            next.kind === "known" && lastKnown?.kind === "known"
              ? usesBetween(lastKnown, next)
              : [];
          const seq = (row?.seq ?? 0) + 1;
          db.query(
            `INSERT INTO reset_offer_readings_v1 (binding, seq, first_read_at, read_at, known, reading)
             VALUES (?, ?, ?, ?, ?, ?)`
          ).run(
            binding,
            seq,
            next.readAt,
            next.readAt,
            next.kind === "known" ? 1 : 0,
            JSON.stringify(next)
          );
          db.query("DELETE FROM reset_offer_readings_v1 WHERE binding = ? AND seq <= ?").run(
            binding,
            seq - MAX_ROWS
          );
          if (uses.length > 0) {
            const last =
              db
                .query<
                  { seq: number | null },
                  [string]
                >("SELECT MAX(seq) AS seq FROM reset_offer_uses_v1 WHERE binding = ?")
                .get(binding)?.seq ?? 0;
            // One statement for every use this reading revealed.
            db.query(
              `INSERT INTO reset_offer_uses_v1 (binding, seq, used) VALUES ${uses
                .map(() => "(?, ?, ?)")
                .join(", ")}`
            ).run(
              ...uses.flatMap((use, index) => [binding, last + index + 1, JSON.stringify(use)])
            );
            db.query("DELETE FROM reset_offer_uses_v1 WHERE binding = ? AND seq <= ?").run(
              binding,
              last + uses.length - MAX_ROWS
            );
          }
          result = { outcome: "added", uses };
        }).immediate();
        if (result === undefined) throw new Error("reset offer transaction produced no result");
        return result;
      } finally {
        db.close(false);
      }
    },
  };
}
