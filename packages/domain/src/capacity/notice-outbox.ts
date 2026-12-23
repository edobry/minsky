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
 * - **Few.** At most three messages in 24 hours, the ones that ring first, and one about stopped
 *   readings. What does not fit is `over-cap` and is not sent later.
 *
 * Rows hold keys made of times, the message texts and outcomes; no account, chat or token.
 */
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { ensurePrivateDir, ensurePrivateFile } from "./live";
import type { NoticeDecision, NoticeKind } from "./plan-notices";

export const NOTICE_OUTBOX_FILE_NAME = "plan-notices.sqlite";
/** The child filed what it could, but could not read every source: send, then count a failure. */
export const NOTICES_INCOMPLETE_EXIT = 3;
/** Same number as the phone pages for incidents. */
export const MAX_MESSAGES_PER_DAY = 3;

const DAY_MS = 86_400_000;
const BUSY_TIMEOUT_MS = 2_000;

export type NoticeOutcome =
  | "baseline"
  | "sending"
  | "sent"
  /** Handed over, but whether it arrived is unknown. Never sent again. */
  | "unconfirmed"
  /** Another message already said it. */
  | "covered"
  | "too-old"
  | "over-cap";

export interface StoredNotice {
  readonly key: string;
  readonly kind: NoticeKind;
  readonly text: string;
  readonly ring: boolean;
  readonly decidedAt: number;
  readonly sentAt: number | null;
  /** Null = waiting to be sent. */
  readonly outcome: NoticeOutcome | null;
}

export interface NoticeOutbox {
  /** Files one check. Repeating it changes nothing. */
  record(decision: NoticeDecision, now: number): void;
  /** Takes the next message to send, or null when none may be sent now. */
  claim(now: number): StoredNotice | null;
  /** What became of a claimed message. `retry` = it certainly did not arrive. */
  settle(key: string, result: "sent" | "unconfirmed" | "retry"): void;
  /** Every notice decided since then, oldest first. */
  since(at: number): readonly StoredNotice[];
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
CREATE TABLE IF NOT EXISTS judged_kind (
  kind TEXT PRIMARY KEY,
  since INTEGER NOT NULL
) STRICT`;

interface Row {
  key: string;
  kind: NoticeKind;
  text: string;
  ring: number;
  decided_at: number;
  sent_at: number | null;
  outcome: NoticeOutcome | null;
}
const COLUMNS = "key, kind, text, ring, decided_at, sent_at, outcome";

const toNotice = (row: Row): StoredNotice => ({
  key: row.key,
  kind: row.kind,
  text: row.text,
  ring: row.ring === 1,
  decidedAt: row.decided_at,
  sentAt: row.sent_at,
  outcome: row.outcome,
});

/** The outbox over an open database. Every write is one immediate (write-locked) transaction. */
export function noticeOutbox(db: Database): NoticeOutbox {
  db.run(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
  db.exec(SCHEMA);

  return {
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

    claim(now) {
      let claimed: StoredNotice | null = null;
      db.transaction(() => {
        const dayAgo = now - DAY_MS;
        // Left behind by a process that ended while sending.
        db.run("UPDATE notice SET outcome = 'unconfirmed' WHERE outcome = 'sending'");
        db.run("DELETE FROM notice WHERE outcome IS NULL AND true_until <= ?", [now]);
        db.run("UPDATE notice SET outcome = 'too-old' WHERE outcome IS NULL AND triggered_at < ?", [
          dayAgo,
        ]);
        const delivered = db
          .query<{ kind: NoticeKind }, [number]>("SELECT kind FROM notice WHERE sent_at > ?")
          .all(dayAgo);
        const full = delivered.length >= MAX_MESSAGES_PER_DAY;
        const saidStopped = delivered.some((d) => d.kind === "stopped");
        db.run(
          `UPDATE notice SET outcome = 'over-cap'
           WHERE outcome IS NULL AND (?1 OR (?2 AND kind = 'stopped'))`,
          [Number(full), Number(saidStopped)]
        );
        const next = db
          .query<
            Row,
            []
          >(`SELECT ${COLUMNS} FROM notice WHERE outcome IS NULL ORDER BY ring DESC, decided_at, rowid LIMIT 1`)
          .get();
        if (next === null) return;
        db.run("UPDATE notice SET outcome = 'sending', sent_at = ? WHERE key = ?", [now, next.key]);
        claimed = toNotice({ ...next, outcome: "sending", sent_at: now });
      }).immediate();
      return claimed;
    },

    settle(key, result) {
      db.transaction(() => {
        if (result === "retry") {
          db.run("UPDATE notice SET outcome = NULL, sent_at = NULL WHERE key = ?", [key]);
          return;
        }
        db.run("UPDATE notice SET outcome = ? WHERE key = ?", [result, key]);
        db.run(
          `UPDATE notice SET outcome = 'covered'
           WHERE outcome IS NULL AND key = (SELECT covers FROM notice WHERE key = ?)`,
          [key]
        );
      }).immediate();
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

    close() {
      db.close(false);
    },
  };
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
