/**
 * Retained redemptions per subscription (mt#5579), so replaying an earlier, still-valid
 * evidence import cannot revive an offer already confirmed as spent.
 *
 * The ledger is a private local SQLite file keyed by the local account binding token, never
 * the account identifier, holding only offer ids, expiries and confirmation instants. Every
 * write is one immediate (write-locked) transaction, so overlapping CLI and stdio callers
 * serialize inside SQLite and neither can drop the other's confirmation; there is no
 * read-merge-replace in application code. Raw usage history is untouched.
 */
import { Database } from "bun:sqlite";
import { constants, promises as fsp } from "node:fs";
import { join } from "node:path";
import { RESET_EVIDENCE_MAX_AGE_CAP_MS, type SpentOffer } from "./reset-offers";

export const RESET_LEDGER_FILE_NAME = "reset-ledger.sqlite";
const PRIVATE_DIR_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;
const MAX_PER_BINDING = 200;
const BUSY_TIMEOUT_MS = 2_000;
const BINDING_PATTERN = /^[0-9a-f]{16}$/;

export interface ResetLedger {
  read(binding: string): Promise<readonly SpentOffer[]>;
  /**
   * Resolves only once every offer is durably retained; rejects otherwise, including when
   * safe retention is impossible. `now` is the assessment instant, used only to drop
   * tombstones that can no longer matter.
   */
  record(binding: string, spent: readonly SpentOffer[], now: number): Promise<void>;
  /**
   * Linearizable read-decide-write. `decide` is pure and synchronous; it receives the retained
   * redemptions as read INSIDE the write lock, and returns the value to hand back plus the
   * redemptions to retain. The write and the returned value are therefore derived from the same
   * authoritative state, so no overlapping caller's result can contradict the retained ledger.
   * Rejects (nothing retained) when retention is impossible or conflicts.
   */
  commit<T>(
    binding: string,
    now: number,
    decide: (retained: readonly SpentOffer[]) => {
      readonly value: T;
      readonly spend: readonly SpentOffer[];
    }
  ): Promise<T>;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS reset_spent_v2 (
  binding TEXT NOT NULL,
  offer_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  confirmed_at INTEGER NOT NULL,
  PRIMARY KEY (binding, offer_id)
) STRICT`;

interface Row {
  offer_id: string;
  expires_at: number;
  confirmed_at: number;
}

async function ensurePrivateDir(dir: string): Promise<void> {
  await fsp.mkdir(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
  const stat = await fsp.lstat(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("state dir is not a directory");
}

/** Creates the file if needed (never following a symlink) and keeps it owner-only. */
async function ensurePrivateFile(path: string): Promise<void> {
  const handle = await fsp.open(
    path,
    constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW,
    PRIVATE_FILE_MODE
  );
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error("ledger path is not a regular file");
    await handle.chmod(PRIVATE_FILE_MODE);
  } finally {
    await handle.close();
  }
}

function open(path: string): Database {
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

/** SQLite-backed ledger under an owner-only state directory. Throws when unusable. */
export function createFileResetLedger(stateDir: string): ResetLedger {
  const path = join(stateDir, RESET_LEDGER_FILE_NAME);
  return {
    async read(binding) {
      if (!BINDING_PATTERN.test(binding)) throw new Error("invalid binding");
      try {
        const stat = await fsp.lstat(path);
        if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("ledger is not a file");
      } catch (error) {
        if ((error as { code?: unknown }).code === "ENOENT") return [];
        throw error;
      }
      const db = open(path);
      try {
        const rows = db
          .query<
            Row,
            [string]
          >("SELECT offer_id, expires_at, confirmed_at FROM reset_spent_v2 WHERE binding = ?")
          .all(binding);
        return rows.map((r) => ({
          id: r.offer_id,
          expiresAt: r.expires_at,
          confirmedAt: r.confirmed_at,
        }));
      } finally {
        db.close(false);
      }
    },
    async record(binding, spent, now) {
      if (spent.length === 0) return;
      await commit(binding, now, () => ({ value: undefined, spend: spent }));
    },
    commit,
  };

  async function commit<T>(
    binding: string,
    now: number,
    decide: (retained: readonly SpentOffer[]) => {
      readonly value: T;
      readonly spend: readonly SpentOffer[];
    }
  ): Promise<T> {
    {
      if (!BINDING_PATTERN.test(binding)) throw new Error("invalid binding");
      await ensurePrivateDir(stateDir);
      await ensurePrivateFile(path);
      const db = open(path);
      try {
        // An offer's identity is its id. An exact replay is harmless; any differing expiry or
        // confirmation instant is a conflict that rejects the whole batch (never acknowledged).
        const insert = db.query(
          `INSERT INTO reset_spent_v2 (binding, offer_id, expires_at, confirmed_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT (binding, offer_id) DO NOTHING`
        );
        const existing = db.query<Row, [string, string]>(
          "SELECT offer_id, expires_at, confirmed_at FROM reset_spent_v2 WHERE binding = ? AND offer_id = ?"
        );
        // Only a tombstone whose offer can no longer be listed live, even by evidence valid for
        // its longest lifetime, is dropped. A count never evicts a still-relevant tombstone.
        const prune = db.query("DELETE FROM reset_spent_v2 WHERE binding = ?1 AND expires_at < ?2");
        const count = db.query<{ n: number }, [string]>(
          "SELECT COUNT(*) AS n FROM reset_spent_v2 WHERE binding = ?"
        );
        const all = db.query<Row, [string]>(
          "SELECT offer_id, expires_at, confirmed_at FROM reset_spent_v2 WHERE binding = ?"
        );
        let result: { readonly value: T } | undefined;
        db.transaction((): void => {
          // The retained state is read, the result computed and the writes made under ONE
          // write lock, so the returned value can never contradict what is retained.
          const retained = all.all(binding).map((r) => ({
            id: r.offer_id,
            expiresAt: r.expires_at,
            confirmedAt: r.confirmed_at,
          }));
          const { value, spend } = decide(retained);
          for (const s of spend) {
            // Read under the write lock, so a stale reader on another handle cannot slip past.
            const row = existing.get(binding, s.id);
            if (row === null || row === undefined) {
              insert.run(binding, s.id, s.expiresAt, s.confirmedAt);
            } else if (row.expires_at !== s.expiresAt || row.confirmed_at !== s.confirmedAt) {
              throw new Error(
                "reset ledger conflict: offer already retained with different details"
              );
            }
          }
          prune.run(binding, now - RESET_EVIDENCE_MAX_AGE_CAP_MS);
          const n = count.get(binding)?.n ?? 0;
          // Failing loudly rolls the whole write back: an unretained redemption is never acknowledged.
          if (n > MAX_PER_BINDING) throw new Error("reset ledger retention limit exceeded");
          result = { value };
        }).immediate();
        if (result === undefined) throw new Error("reset ledger transaction produced no result");
        return result.value;
      } finally {
        db.close(false);
      }
    }
  }
}
