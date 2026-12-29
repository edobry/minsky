import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { z } from "zod";
import { readCodexNoticeEvidence, type CodexNoticePosition } from "./codex-notice-evidence";
import type { NoticeOutcome } from "./notice-outbox";
import { CODEX_FRESH_MS } from "./reset-meters";
import { WEEK_MINUTES } from "./reset-use";

const POSITION = "codex-position";
const REVOCATION = "codex-revocation";
const revision = z.int().nonnegative();
const stamp = z.int().positive().max(8.64e15);
const position = z.strictObject({
  page: z.int().nonnegative(),
  offset: z.int().positive(),
  observedAt: stamp,
});
const request = z.uuidv4().refine((id) => id === id.toLowerCase());
const period = z.strictObject({
  durationMinutes: z.int().positive().max(WEEK_MINUTES),
  previousResetAt: stamp,
  resetAt: stamp,
  timing: z.enum(["before-end", "at-or-after-end", "correction"]),
});
const facts = z
  .strictObject({
    key: z.string(),
    from: stamp,
    to: stamp,
    planChanged: z.boolean(),
    resetCountChanged: z.boolean(),
    periods: z.array(period),
  })
  .refine(
    (c) =>
      c.key === `codex:${c.from}:${c.to}` &&
      c.from < c.to &&
      (c.planChanged || c.resetCountChanged || c.periods.length > 0)
  );
type Change = z.infer<typeof facts>;
type Reader = Parameters<typeof readCodexNoticeEvidence>[0];
type Inputs = Omit<Reader, "after"> & { requestId(): string };
type Scan = Awaited<ReturnType<typeof readCodexNoticeEvidence>>;
type Result =
  | { state: "baseline" | "current"; recorded: number }
  | {
      state: "unavailable";
      reason: Extract<Scan, { state: "unavailable" }>["reason"] | "concurrent" | "storage";
    };

type Reservation =
  | { action: "waiting" | "unavailable" }
  | { action: "submit"; requestId: string; change: Change; expiresAtMs: number }
  | { action: "status"; requestId: string };

// Pair a position with its own observation source. A replacement history can have the very
// same times. Neither the account nor a reusable account identifier belongs in the outbox.
const checkpoint = z.strictObject({ position, seal: z.string().regex(/^[0-9a-f]{64}$/) });
type Checkpoint = z.infer<typeof checkpoint> & { revision: number };

function seal(owner: string, { page, offset, observedAt }: CodexNoticePosition) {
  return createHash("sha256")
    .update(`notice:${page}:${offset}:${observedAt}:${owner}`)
    .digest("hex");
}

function cursor(db: Database): Checkpoint | null {
  // Capture both in one snapshot. A failed read can revoke permission without
  // moving the position or consuming an outstanding reference.
  const row = db
    .query<
      { value: string; revoked: string | null },
      [string, string]
    >("SELECT value, (SELECT value FROM kept WHERE name = ?2) AS revoked FROM kept WHERE name = ?1")
    .get(POSITION, REVOCATION);
  if (row)
    return {
      ...checkpoint.parse(JSON.parse(row.value)),
      revision: row.revoked === null ? 0 : revision.parse(JSON.parse(row.revoked)),
    };
  // The table and initial checkpoint are committed together. Finding only one is corruption.
  if (
    db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'codex_reference'").get()
  )
    throw new Error("Missing Codex notice position");
  return null;
}

function invalidate(
  db: Database,
  saved: Checkpoint | null,
  reason: Extract<Result, { state: "unavailable" }>["reason"]
): Result {
  if (saved) {
    db.run(
      `INSERT INTO kept (name, value) VALUES (?, ?)
       ON CONFLICT(name) DO UPDATE SET value = excluded.value`,
      [REVOCATION, String(revision.parse(saved.revision + 1))]
    );
  }
  return { state: "unavailable", reason };
}

function personal(change: Change) {
  const notes: string[] = [];
  if (change.planChanged) notes.push("plan changed");
  if (change.resetCountChanged) notes.push("available reset count changed");
  for (const p of change.periods) {
    const when = new Date(p.resetAt).toISOString();
    const window = p.durationMinutes === WEEK_MINUTES ? "weekly" : `${p.durationMinutes}-minute`;
    notes.push(`${window} renewal moved to ${when}`);
  }
  return `Codex at ${new Date(change.to).toISOString()} — ${notes.join(", ")}.`;
}

// The request original and delivery evidence belong to Interchat. This local join survives a
// lost response without putting the account, a recipient or any message body in the reference.
function initialize(db: Database) {
  db.exec(`CREATE TABLE codex_reference (
    key TEXT PRIMARY KEY REFERENCES notice(key),
    request_id TEXT NOT NULL UNIQUE,
    facts TEXT NOT NULL,
    lookup_only INTEGER NOT NULL DEFAULT 0 CHECK (lookup_only IN (0,1))
  ) STRICT`);
}

function file(db: Database, changes: Change[], input: Inputs, now: number) {
  const rows = JSON.stringify(
    changes.map((change) => ({
      change,
      id: request.parse(input.requestId()),
      text: personal(change),
    }))
  );
  db.run(
    `INSERT INTO notice (key, kind, text, ring, triggered_at, decided_at)
     SELECT value ->> '$.change.key', 'codex-change', value ->> '$.text', 0,
       value ->> '$.change.to', ?2 FROM json_each(?1)`,
    [rows, now]
  );
  db.run(
    `INSERT INTO codex_reference (key, request_id, facts)
     SELECT value ->> '$.change.key', value ->> '$.id', value -> '$.change' FROM json_each(?)`,
    [rows]
  );
}

interface Reference {
  key: string;
  request_id: string;
  facts: string;
  lookup_only: number;
  outcome: unknown;
}

const REFERENCES = `SELECT n.key, r.request_id, r.facts, r.lookup_only, n.outcome
  FROM codex_reference r JOIN notice n ON n.key = r.key WHERE n.kind = 'codex-change'`;

type ReadOutcome = (raw: unknown) => NoticeOutcome | null;

function parseReference(row: Reference, readOutcome: ReadOutcome) {
  const change = facts.parse(JSON.parse(row.facts));
  if (change.key !== row.key) throw new Error("Mismatched Codex notice");
  return {
    requestId: request.parse(row.request_id),
    change,
    personal: readOutcome(row.outcome),
    lookupOnly: row.lookup_only === 1,
  };
}

// Bun's immediate transaction signature returns void. Release the result only after commit.
function immediate<T>(db: Database, work: () => T): T {
  let result: T | undefined;
  db.transaction(() => {
    result = work();
  }).immediate();
  if (result === undefined) throw new Error("Missing Codex notice result");
  return result;
}

/** Only a successful read on this connection can release new work. A restart or failure
 * requires a fresh same-owner scan. A previously reserved ID is safe for passive status. */
export function codexProgress(db: Database, readOutcome: ReadOutcome) {
  let verified: { checkpoint: Checkpoint; checkedAt: number } | null = null;
  let generation = 0;

  function current(now: number) {
    if (
      !verified ||
      !Number.isSafeInteger(now) ||
      now < verified.checkedAt ||
      now - verified.checkpoint.position.observedAt >= CODEX_FRESH_MS
    )
      return false;
    try {
      return Bun.deepEquals(verified.checkpoint, cursor(db));
    } catch {
      // intentional-swallow: damaged private progress must not interrupt Claude notices.
      verified = null;
      return false;
    }
  }

  async function record(input: Inputs): Promise<Result> {
    verified = null;
    const scan = ++generation;
    let saved: Checkpoint | null = null;
    try {
      saved = cursor(db);
      const after = saved?.position ?? null;
      let binding = "";
      let mismatch = false;
      let readAt = 0;
      const evidence = await readCodexNoticeEvidence({
        after,
        read: input.read,
        maxPages: input.maxPages,
        now: () => (readAt = input.now()),
        async owner() {
          const owner = await input.owner();
          if (owner && saved && seal(owner, saved.position) !== saved.seal) {
            mismatch = true;
            return null;
          }
          binding = owner ?? "";
          return owner;
        },
      });
      return immediate(db, (): Result => {
        if (scan !== generation || !Bun.deepEquals(saved, cursor(db)))
          return { state: "unavailable", reason: "concurrent" };
        if (mismatch) return invalidate(db, saved, "changed");
        if (evidence.state === "unavailable") return invalidate(db, saved, evidence.reason);
        const { position: next, changes } = evidence;
        const now = input.now();
        if (!Number.isSafeInteger(now) || now < readAt) return invalidate(db, saved, "clock");
        if (now - next.observedAt >= CODEX_FRESH_MS) return invalidate(db, saved, "stale");
        const progress = { position: next, seal: seal(binding, next) };
        if (!after) initialize(db);
        if (changes.length) file(db, changes, input, now);
        if (!Bun.deepEquals(after, next)) {
          db.run(
            `INSERT INTO kept (name, value) VALUES (?, ?)
             ON CONFLICT(name) DO UPDATE SET value = excluded.value`,
            [POSITION, JSON.stringify(progress)]
          );
        }
        verified = {
          checkpoint: { ...progress, revision: saved?.revision ?? 0 },
          checkedAt: now,
        };
        return { state: evidence.state, recorded: changes.length };
      });
    } catch {
      // intentional-swallow: private source, SQLite and validation failures can contain data.
      verified = null;
      // A rolled-back write must not leave another sender using stale evidence.
      // Recheck under the lock so a later successful scan keeps its own position.
      if (saved && scan === generation) {
        try {
          return immediate(db, (): Result => {
            if (!Bun.deepEquals(saved, cursor(db)))
              return { state: "unavailable", reason: "concurrent" };
            return invalidate(db, saved, "storage");
          });
        } catch {
          // intentional-swallow: unavailable storage cannot confirm revocation.
        }
      }
      return { state: "unavailable", reason: "storage" };
    }
  }

  function since(at: number) {
    try {
      if (!cursor(db)) return [];
      return db
        .query<Reference, [number]>(
          `${REFERENCES} AND n.triggered_at >= ? ORDER BY n.triggered_at, n.rowid`
        )
        .all(at)
        .map((row) => parseReference(row, readOutcome));
    } catch {
      throw new Error("Unreadable Codex notice references");
    }
  }

  function reserve(requestId: string, now: number, expiresAtMs: number): Reservation {
    try {
      if (!request.safeParse(requestId).success || !cursor(db)) return { action: "unavailable" };
      return immediate(db, (): Reservation => {
        const row = db
          .query<Reference, [string]>(`${REFERENCES} AND r.request_id = ?`)
          .get(requestId);
        if (!row) return { action: "unavailable" };
        const { lookupOnly, change } = parseReference(row, readOutcome);
        if (lookupOnly) return { action: "status", requestId };
        if (!current(now) || !stamp.safeParse(expiresAtMs).success || expiresAtMs <= now)
          return { action: "waiting" };
        db.run("UPDATE codex_reference SET lookup_only = 1 WHERE request_id = ?", [requestId]);
        return { action: "submit", requestId, change, expiresAtMs };
      });
    } catch {
      // intentional-swallow: no new effect on an uncertain reference or commit.
      return { action: "unavailable" };
    }
  }

  return { record, since, reserve, current };
}

export type CodexNoticeProgress = Omit<ReturnType<typeof codexProgress>, "current">;
