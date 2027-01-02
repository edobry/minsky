/**
 * The notices of `plan-notices.ts` between being decided and being sent (mt#6091).
 *
 * A private SQLite file in the owner-only Conductor state directory. The scheduled child files what
 * is true now; the Ops process sends what is waiting. The key of an event is the primary key, so it
 * is sent once, whatever restarts, sleeps or repeats lie in between:
 *
 * - **Claimed before it is sent.** A row is marked `sending` first. A process that dies in between
 *   leaves a message that may have arrived, and that one is never sent again: a missing message is
 *   better than a repeated one.
 * - **Only while it is true.** A waiting notice takes the text of the latest check, and is removed
 *   when a check finds that it no longer holds. Its key is then free again. A check that could not
 *   judge its kind changes nothing, but a notice past its own end is removed even then.
 * - **Nothing old.** The first time a kind is judged on a machine, what holds then is stored as
 *   `baseline` and not sent. A notice whose reading or tick is over a day old is `too-old`.
 * - **Few.** At most six messages in 24 hours, the ones that ring first, and one about stopped
 *   readings. What does not fit is `over-cap` and is not sent later. "Capacity is back" is never
 *   held back and does not count: it comes once per used reset, and it is the one message that says
 *   an earlier warning no longer holds.
 *
 * Rows hold keys made of times, the message texts and outcomes; no account, chat or token.
 *
 * Two more values are kept for readers that have no database: the levels of the newest reading and
 * when the database was last read. `readNoticesForWait` opens the file read-only for a chat that
 * waits for capacity (`capacity-wait.ts`); it creates and writes nothing.
 */
import { Database } from "bun:sqlite";
import { existsSync, lstatSync } from "node:fs";
import { currentResetDayEntry, resetDayOutbox } from "./reset-day-delivery";
import { join } from "node:path";
import { z } from "zod";
import { codexProgress, type CodexNoticeProgress } from "./codex-notice-progress";
import { ensurePrivateDir, ensurePrivateFile } from "./live";
import type { NoticeDecision, NoticeKind } from "./plan-notices";
import type { WeekLevels } from "./reset-use";

export const NOTICE_OUTBOX_FILE_NAME = "plan-notices.sqlite";
/** The child filed what it could, but could not read every source: send, then count a failure. */
export const NOTICES_INCOMPLETE_EXIT = 3;
/**
 * Three was too few on the one evening a reset was used: a stoppage, a renewal and a 95% warning
 * had filled the day, and the message that capacity was back would not have gone. Six leaves room
 * for those three twice over. Neither number was chosen by the account owner.
 */
export const MAX_MESSAGES_PER_DAY = 6;
/** Sent whatever was sent before, and not counted against the others. */
const NEVER_HELD_BACK: NoticeKind = "capacity-back";

const DAY_MS = 86_400_000;
const BUSY_TIMEOUT_MS = 2_000;

const outcome = z.enum([
  "baseline",
  "sending",
  "sent",
  // Handed over, but whether it arrived is unknown. Never sent again.
  "unconfirmed",
  // Another message already said it.
  "covered",
  "too-old",
  "over-cap",
]);
export type NoticeOutcome = z.infer<typeof outcome>;
const storedOutcome = outcome.nullable();

function readOutcome(raw: unknown) {
  const result = storedOutcome.safeParse(raw);
  if (!result.success) throw new Error("Unreadable notice outcome");
  return result.data;
}

export interface StoredNotice {
  readonly key: string;
  readonly kind: NoticeKind | "codex-change";
  readonly text: string;
  readonly ring: boolean;
  /** When the reading or tick that made it true was taken. */
  readonly triggeredAt: number;
  readonly decidedAt: number;
  readonly sentAt: number | null;
  /** Null = waiting to be sent. */
  readonly outcome: NoticeOutcome | null;
}

export interface NoticeOutbox {
  readonly codex: CodexNoticeProgress;
  readonly resetDays: ReturnType<typeof resetDayOutbox>;
  /** Files one check. Repeating it changes nothing. */
  record(decision: NoticeDecision, now: number): void;
  /** Takes the next message to send, or null when none may be sent now. */
  claim(
    now: number,
    deferredCodex?: readonly string[],
    skippedCodex?: string[],
    retire?: string[]
  ): StoredNotice | null;
  /** Verify and start one transport while the claim is current. Never wait on the network here. */
  startCodex<T>(
    notice: StoredNotice,
    confirm: () => boolean,
    start: () => Promise<T>
  ): Promise<T> | undefined;
  /** Settle a pending scheduled notice only after checking the original delivery evidence. */
  suppress(key: string, now: () => number, confirm: () => boolean): void;
  /** Scheduled Codex results must carry the object returned by claim.
   * A retry never arrived. A deferred check never attempted transport. */
  settle(
    key: string,
    result: "sent" | "unconfirmed" | "retry" | "deferred",
    claim?: StoredNotice
  ): void;
  /** Every notice decided since then, oldest first. */
  since(at: number): readonly StoredNotice[];
  /** Keeps the levels of the newest reading for readers without a database. */
  noteLevels(levels: WeekLevels): void;
  /** Notes that the database was read at this time. */
  noteDatabaseRead(at: number): void;
  /** When the database was last read; null = never, or the value makes no sense. */
  databaseReadAt(): number | null;
  close(): void;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS notice (
  key TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  text TEXT NOT NULL,
  ring INTEGER NOT NULL,
  covers TEXT,
  true_until INTEGER,
  triggered_at INTEGER NOT NULL,
  decided_at INTEGER NOT NULL,
  sent_at INTEGER,
  outcome TEXT
) STRICT;
-- SQLite appends rowid to each index key, so ties can seek by insertion order.
CREATE INDEX IF NOT EXISTS notice_pending_pick
  ON notice ((kind = 'codex-change'), ring DESC, decided_at) WHERE outcome IS NULL;
CREATE INDEX IF NOT EXISTS notice_pending_time
  ON notice (outcome, triggered_at) WHERE outcome IS NULL OR outcome = 'sending';
CREATE INDEX IF NOT EXISTS notice_pending_expiry
  ON notice (true_until) WHERE outcome IS NULL AND true_until IS NOT NULL;
CREATE INDEX IF NOT EXISTS notice_sent_window ON notice (sent_at) WHERE sent_at IS NOT NULL;
CREATE TABLE IF NOT EXISTS judged_kind (
  kind TEXT PRIMARY KEY,
  since INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS kept (
  name TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;
-- A retry or deferral can return a sending row to the queue. Only a terminal
-- transition retires its lookup key. The original proof and request survive.
CREATE TEMP TRIGGER IF NOT EXISTS retire_pending_change
AFTER UPDATE OF outcome ON main.notice
WHEN NEW.kind = 'codex-change' AND NEW.outcome IS NOT NULL AND NEW.outcome <> 'sending'
BEGIN
  DELETE FROM kept WHERE name = 'codex-pending:' || NEW.key;
END`;

const LEVELS = "levels";
const DATABASE_READ = "database-read";

/** The kept levels, or null when the value is not four finite numbers. */
function levelsFrom(raw: string | undefined): WeekLevels | null {
  if (raw === undefined) return null;
  try {
    const { at, renewsAt, shared, fable } = JSON.parse(raw) as Record<string, unknown>;
    const all = [at, renewsAt, shared, fable];
    if (!all.every((n): n is number => typeof n === "number" && Number.isFinite(n))) return null;
    return {
      at: all[0] as number,
      renewsAt: all[1] as number,
      shared: all[2] as number,
      fable: all[3] as number,
    };
  } catch {
    // intentional-swallow: a value that does not parse is an unknown level, which the caller handles.
    return null;
  }
}

interface Row {
  key: string;
  kind: StoredNotice["kind"];
  text: string;
  ring: number;
  triggered_at: number;
  decided_at: number;
  sent_at: number | null;
  outcome: unknown;
}
const COLUMNS = "key, kind, text, ring, triggered_at, decided_at, sent_at, outcome";

type Candidate = Row & { ordinal: number };
type Scope = "none" | "raw" | "scheduled";
const CODEX = "(kind = 'codex-change')";
// A raw reader can still claim its own legacy rows in a mixed outbox. It
// cannot claim, expire or suppress a row filed with scheduled evidence.
const RAW_ROW = `NOT EXISTS (
  SELECT 1 FROM kept WHERE name IN ('codex-proof:' || notice.key, 'codex-pending:' || notice.key)
)`;
const HAS_PROOF = `CASE WHEN json_valid(value) THEN json_type(value) = 'array' AND json_array_length(value) > 0 ELSE 0 END`;

// Only these already bounded keys can cause a proof lookup. A missing record
// stays pending for its original reader and uses one search slot this tick.
function backedKeys(db: Database, page: Candidate[]) {
  const rows = db
    .query<{ key: string }, [string]>(
      `SELECT item.value AS key FROM json_each(?) AS item WHERE EXISTS (
         SELECT 1 FROM kept WHERE name = 'codex-proof:' || item.value AND ${HAS_PROOF}
       )`
    )
    .all(JSON.stringify(page.map((row) => row.key)));
  return new Set(rows.map((row) => row.key));
}

// At the cap, visit at most the rest of this tick's budget. Continue after
// a missing archive on the next tick, including after a restart. Neither the
// lookup key nor the retained proof is permission to settle a notice.
function capPage(db: Database, excluded: readonly string[]) {
  const remaining = MAX_MESSAGES_PER_DAY - excluded.length;
  if (remaining <= 0) return [];
  const start = "codex-pending:";
  const end = "codex-pending;";
  const cursor = kept(db, "codex-cap-page") ?? start;
  const seek = db.query<
    { name: string; key: string; backed: string | null },
    [string, string, string, number]
  >(
    `SELECT pending.name, n.key, proof.name AS backed
     FROM kept pending CROSS JOIN notice n
     LEFT JOIN kept proof ON proof.name = 'codex-proof:' || n.key
     WHERE pending.name > ? AND pending.name <= ?
       AND n.key = pending.value AND pending.name = 'codex-pending:' || n.key
       AND n.kind = 'codex-change' AND n.outcome IS NULL
       AND n.key NOT IN (SELECT value FROM json_each(?))
     ORDER BY pending.name LIMIT ?`
  );
  const skip = JSON.stringify(excluded);
  const page = seek.all(cursor, end, skip, remaining);
  if (cursor !== start && page.length < remaining)
    page.push(...seek.all(start, cursor, skip, remaining - page.length));
  return page;
}

/** Seek through a bounded page before asking for evidence. Both a deferred
 * send and an unresolved page resume after the last miss on the next tick. */
function nextPending(
  db: Database,
  scope: Scope,
  deferred: readonly string[],
  skipped: string[],
  dayAgo: number,
  retire?: string[]
): Row | null {
  const ordinary = db
    .query<Candidate, []>(
      `SELECT ${COLUMNS}, rowid AS ordinal FROM notice
       WHERE outcome IS NULL AND ${CODEX} = 0
       ORDER BY ring DESC, decided_at, rowid LIMIT 1`
    )
    .get();
  if (scope === "none") return ordinary;

  const cursor =
    scope === "scheduled" &&
    db
      .query<{ decided_at: number; ordinal: number }, []>(
        `SELECT n.decided_at, n.rowid AS ordinal FROM notice n
         JOIN kept k ON k.name = 'codex-deferred' AND k.value = n.key
         WHERE n.outcome IS NULL`
      )
      .get();
  const first = (ring: number, wrap: boolean) => {
    const remaining = MAX_MESSAGES_PER_DAY - deferred.length - skipped.length;
    if (remaining <= 0) return null;
    const bound = cursor ? `AND (decided_at, rowid) ${wrap ? "<=" : ">"} (?4, ?5)` : "";
    const query = db.query<Candidate, [number, string, number, ...number[]]>(
      `SELECT ${COLUMNS}, rowid AS ordinal FROM notice
       WHERE outcome IS NULL AND ${CODEX} = 1 AND ring = ?1 ${bound} ${scope === "raw" ? `AND ${RAW_ROW}` : ""}
         AND key NOT IN (SELECT value FROM json_each(?2))
       ORDER BY decided_at, rowid LIMIT ?3`
    );
    const exclude = JSON.stringify([...deferred, ...skipped]);
    const page = cursor
      ? query.all(ring, exclude, remaining, cursor.decided_at, cursor.ordinal)
      : query.all(ring, exclude, remaining);
    if (scope === "raw" || !page.length) return page[0] ?? null;
    const backed = backedKeys(db, page);
    const expired = page.filter((row) => backed.has(row.key) && row.triggered_at < dayAgo);
    for (const row of expired) retire?.push(row.key);
    const next = page.find((row) => backed.has(row.key) && row.triggered_at >= dayAgo);
    const prefix = next ? page.slice(0, page.indexOf(next)) : page;
    // Also charge misses after the first valid row. A later claim in the same
    // run must not spend the budget inspecting those same keys again.
    skipped.push(
      ...page
        .filter((row) => !backed.has(row.key) || row.triggered_at < dayAgo)
        .map((row) => row.key)
    );
    // Expired rows can also stay pending when their archive is unavailable.
    // Resume after the entire skipped prefix so it cannot hide newer work.
    const last = prefix.at(-1);
    if (last)
      db.run(
        `INSERT INTO kept (name, value) VALUES ('codex-deferred', ?)
         ON CONFLICT(name) DO UPDATE SET value = excluded.value WHERE value <> excluded.value`,
        [last.key]
      );
    return next ?? null;
  };

  const choose = (ring: number) => {
    const next = first(ring, false);
    if (
      ordinary?.ring === ring &&
      (!next ||
        ordinary.decided_at < next.decided_at ||
        (ordinary.decided_at === next.decided_at && ordinary.ordinal < next.ordinal))
    )
      return ordinary;
    return next ?? (cursor ? first(ring, true) : null);
  };
  return choose(1) ?? choose(0);
}

const toNotice = (row: Row): StoredNotice => ({
  key: row.key,
  kind: row.kind,
  text: row.text,
  ring: row.ring === 1,
  triggeredAt: row.triggered_at,
  decidedAt: row.decided_at,
  sentAt: row.sent_at,
  outcome: readOutcome(row.outcome),
});

/** The outbox over an open database. Every write is one immediate (write-locked) transaction. */
export function noticeOutbox(db: Database): NoticeOutbox {
  db.run(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
  db.exec(SCHEMA);
  const { current: _current, deliveryScope, ...codex } = codexProgress(db, readOutcome);

  const keep = (name: string, value: string) => {
    db.query(
      `INSERT INTO kept (name, value) VALUES (?, ?)
       ON CONFLICT (name) DO UPDATE SET value = excluded.value`
    ).run(name, value);
  };

  // Each claim retires every previous sending row. Keep the returned object as
  // the identity of this attempt, even if the same key is retried at the same time.
  let owned: StoredNotice | null = null;
  let legacyRaw = false;
  let started = false;
  const state = db.query<{ kind: string; outcome: string | null }, [string]>(
    "SELECT kind, outcome FROM notice WHERE key = ?"
  );
  const owns = (key: string, claim?: StoredNotice) =>
    owned?.kind === "codex-change" &&
    owned.key === key &&
    (claim === owned || (claim === undefined && legacyRaw));

  return {
    codex,
    resetDays: resetDayOutbox(db),
    record({ notices, judged }, now) {
      db.transaction(() => {
        const known = new Set(
          db
            .query<{ kind: string }, []>("SELECT kind FROM judged_kind")
            .all()
            .map((r) => r.kind)
        );
        const file = db.query(
          `INSERT INTO notice
             (key, kind, text, ring, covers, true_until, triggered_at, decided_at, outcome)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (key) DO UPDATE
             SET text = excluded.text, ring = excluded.ring, covers = excluded.covers,
               true_until = excluded.true_until
             WHERE notice.outcome IS NULL
               AND (notice.text, notice.ring, notice.covers, notice.true_until)
                 IS NOT (excluded.text, excluded.ring, excluded.covers, excluded.true_until)`
        );
        for (const n of notices) {
          const outcome: NoticeOutcome | null = known.has(n.kind) ? null : "baseline";
          file.run(
            n.key,
            n.kind,
            n.text,
            Number(n.ring),
            n.covers,
            n.trueUntil,
            n.triggeredAt,
            now,
            outcome
          );
        }
        db.query(
          `DELETE FROM notice WHERE outcome IS NULL
             AND kind IN (SELECT value FROM json_each(?1))
             AND key NOT IN (SELECT value FROM json_each(?2))`
        ).run(JSON.stringify(judged), JSON.stringify(notices.map((n) => n.key)));
        db.query(
          `INSERT INTO judged_kind (kind, since) SELECT value, ?2 FROM json_each(?1)
           WHERE true ON CONFLICT DO NOTHING`
        ).run(JSON.stringify(judged), now);
      }).immediate();
    },

    claim(now, deferredCodex = [], skippedCodex = [], retire) {
      let claimed: StoredNotice | null = null;
      let raw = false;
      db.transaction(() => {
        const dayAgo = now - DAY_MS;
        // Left behind by a process that ended while sending.
        db.run("UPDATE notice SET outcome = 'unconfirmed' WHERE outcome = 'sending'");
        // Otherwise SQLite can walk all pending rows for each of these cleanups.
        db.run(
          "DELETE FROM notice INDEXED BY notice_pending_expiry WHERE outcome IS NULL AND true_until <= ?",
          [now]
        );
        // Only a sender with current evidence may settle a Codex notice, even by suppression.
        // Failed checks consume no delivery slots. Stop considering Codex for
        // this tick once as many checks failed as could have sent in a day.
        const scope = deferredCodex.length >= MAX_MESSAGES_PER_DAY ? "none" : deliveryScope(now);
        // Age scheduled changes only inside the bounded page. A global update
        // would recheck the same legacy rows even when there is no proof.
        const index = scope === "raw" ? "" : "INDEXED BY notice_pending_pick";
        const ordinary = scope === "raw" ? `AND (${CODEX} = 0 OR ${RAW_ROW})` : `AND ${CODEX} = 0`;
        db.run(
          `UPDATE notice ${index} SET outcome = 'too-old' WHERE outcome IS NULL ${ordinary} AND triggered_at < ?`,
          [dayAgo]
        );
        const delivered = db
          .query<
            { kind: StoredNotice["kind"] },
            [number, string]
          >("SELECT kind FROM notice WHERE sent_at > ? AND kind <> ?")
          .all(dayAgo, NEVER_HELD_BACK);
        const full = delivered.length >= MAX_MESSAGES_PER_DAY;
        const saidStopped = delivered.some((d) => d.kind === "stopped");
        if (full || saidStopped) {
          db.run(
            `UPDATE notice ${index} SET outcome = 'over-cap'
             WHERE outcome IS NULL ${ordinary} AND kind <> ? AND (? OR kind = 'stopped')`,
            [NEVER_HELD_BACK, Number(full)]
          );
        }
        const next = nextPending(
          db,
          full ? "none" : scope,
          deferredCodex,
          skippedCodex,
          dayAgo,
          retire
        );
        if (next === null && full && scope === "scheduled" && retire) {
          const page = capPage(db, [...deferredCodex, ...skippedCodex]);
          const last = page.at(-1);
          if (last) keep("codex-cap-page", last.name);
          for (const row of page) if (row.backed) retire.push(row.key);
        }
        if (next === null) return;
        db.run("UPDATE notice SET outcome = 'sending', sent_at = ? WHERE key = ?", [now, next.key]);
        claimed = toNotice({ ...next, outcome: "sending", sent_at: now });
        // Only the legacy reader excludes all scheduled proof and pending rows.
        raw = scope === "raw";
      }).immediate();
      owned = claimed;
      legacyRaw = raw;
      started = false;
      return claimed;
    },

    startCodex<T>(notice: StoredNotice, confirm: () => boolean, start: () => Promise<T>) {
      let request: Promise<T> | undefined;
      db.transaction(() => {
        // Recovery on a second connection must not fit between the final
        // ownership check and the synchronous start of transport.
        if (!confirm() || started || !owns(notice.key, notice)) return;
        if (state.get(notice.key)?.outcome !== "sending") return;
        started = true;
        request = start();
      }).immediate();
      return request;
    },

    suppress(key, now, confirm) {
      db.transaction(() => {
        const at = now();
        if (deliveryScope(at) !== "scheduled" || !confirm()) return;
        // The day can turn while the destination and archive are being read.
        // Never settle a claimed, superseded or no-longer-capped notice.
        db.run(
          `UPDATE notice
           SET outcome = CASE WHEN triggered_at < ?1 THEN 'too-old' ELSE 'over-cap' END
           WHERE key = ?2 AND kind = 'codex-change' AND outcome IS NULL
             AND (triggered_at < ?1 OR (
               SELECT COUNT(*) FROM notice WHERE sent_at > ?1 AND kind <> ?3
             ) >= ?4)`,
          [at - DAY_MS, key, NEVER_HELD_BACK, MAX_MESSAGES_PER_DAY]
        );
      }).immediate();
    },

    settle(key, result, claim) {
      let settled = false;
      db.transaction(() => {
        const row = state.get(key);
        if (!row) return;
        if (row.kind === "codex-change" && (row.outcome !== "sending" || !owns(key, claim))) return;
        if (result === "retry" || result === "deferred") {
          if (result === "deferred") keep("codex-deferred", key);
          db.run("UPDATE notice SET outcome = NULL, sent_at = NULL WHERE key = ?", [key]);
        } else {
          db.run("UPDATE notice SET outcome = ? WHERE key = ?", [result, key]);
          db.run(
            `UPDATE notice SET outcome = 'covered'
             WHERE outcome IS NULL AND key = (SELECT covers FROM notice WHERE key = ?)`,
            [key]
          );
        }
        settled = row.kind === "codex-change";
      }).immediate();
      // After release another connection can own the same key at the same time.
      // A rejected settlement must leave the current attempt intact.
      if (settled) {
        owned = null;
        legacyRaw = false;
      }
    },

    since(at) {
      return db
        .query<
          Row,
          [number]
        >(`SELECT ${COLUMNS} FROM notice WHERE decided_at >= ? ORDER BY decided_at, rowid`)
        .all(at)
        .map(toNotice);
    },

    noteLevels({ at, renewsAt, shared, fable }) {
      keep(LEVELS, JSON.stringify({ at, renewsAt, shared, fable }));
    },

    noteDatabaseRead(at) {
      keep(DATABASE_READ, String(at));
    },

    databaseReadAt() {
      const at = Number(kept(db, DATABASE_READ) ?? Number.NaN);
      return Number.isSafeInteger(at) ? at : null;
    },

    close() {
      db.close(false);
    },
  };
}

const kept = (db: Database, name: string): string | undefined =>
  db.query<{ value: string }, [string]>("SELECT value FROM kept WHERE name = ?").get(name)?.value;

/** What a waiting chat reads: the newest levels and the notices that capacity came back. */
export interface NoticesForWait {
  readonly levels: WeekLevels | null;
  readonly notices: readonly StoredNotice[];
}

/**
 * Reads the outbox file without creating or changing anything; null when there is no such file. A
 * file written before the levels were kept has none. Throws when the file cannot be read.
 */
export function readNoticesForWait(stateDir: string): NoticesForWait | null {
  const path = join(stateDir, NOTICE_OUTBOX_FILE_NAME);
  if (!existsSync(path)) return null;
  const db = new Database(path, { readonly: true });
  try {
    db.run(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    const has = (table: string) =>
      db
        .query<unknown, [string]>("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get(table) !== null;
    const notices = has("notice")
      ? db
          .query<Row, []>(
            `SELECT ${COLUMNS} FROM notice WHERE kind IN ('capacity-back', 'renewed')
             ORDER BY triggered_at, rowid`
          )
          .all()
          .map(toNotice)
      : [];
    return { levels: has("kept") ? levelsFrom(kept(db, LEVELS)) : null, notices };
  } finally {
    db.close(false);
  }
}

/** Opens the outbox in an owner-only state directory, creating it if needed. */
export async function openNoticeOutbox(stateDir: string): Promise<NoticeOutbox> {
  await ensurePrivateDir(stateDir);
  const path = join(stateDir, NOTICE_OUTBOX_FILE_NAME);
  await ensurePrivateFile(path);
  const db = new Database(path, { readwrite: true, create: false });
  try {
    return noticeOutbox(db);
  } catch (error) {
    db.close(false);
    throw error;
  }
}

/** Passive advisor read. In contrast to opening the writer, never create or repair a file. */
export function readResetDayReference(dir: string, eventId: string) {
  const owner = process.getuid?.();
  const home = lstatSync(dir, { throwIfNoEntry: false });
  if (!home) return null;
  if (owner === undefined || !home.isDirectory() || home.uid !== owner || home.mode & 0o077)
    throw new Error("Unsafe notice directory");
  const path = join(dir, NOTICE_OUTBOX_FILE_NAME);
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (!file) return null;
  if (!file.isFile() || file.nlink !== 1 || file.uid !== owner || file.mode & 0o077)
    throw new Error("Unsafe notice outbox");
  const db = new Database(path, { readonly: true });
  try {
    return currentResetDayEntry(db, eventId);
  } finally {
    db.close(false);
  }
}
