import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { z } from "zod";
import {
  consumedPrefix,
  matchesNoticeHead,
  readCodexNoticeEvidence,
  type CodexNoticePosition,
} from "./codex-notice-evidence";
import type { NoticeOutcome } from "./notice-outbox";
import { parseCodexPage, type CodexPage } from "./codex-observation";
import { WEEK_MINUTES } from "./reset-use";

const POSITION = "codex-position";
const WEEKLY_POSITION = "codex-weekly-position";
const REVOCATION = "codex-revocation";
const DEFERRED_QUEUE = "codex-deferred-queue";
const revision = z.int().nonnegative();
const stamp = z.int().positive().max(8.64e15);
const position = z.strictObject({
  page: z.int().nonnegative(),
  offset: z.int().positive(),
  observedAt: stamp,
});
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const weeklyPosition = position.extend({ end: stamp.optional(), prefix: digest.optional() });
type WeeklyPosition = z.infer<typeof weeklyPosition>;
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
type PersonalGrant = (owner: string, now: number) => boolean;
type Inputs = Omit<Reader, "after" | "weeklyAfter" | "rawChanges"> & {
  scheduled?: { allowsPersonal?: PersonalGrant };
  requestId(): string;
};
type Scan = Awaited<ReturnType<typeof readCodexNoticeEvidence>>;
type Result =
  | { state: "baseline" | "current"; recorded: number; pendingEvidence?: true }
  | {
      state: "unavailable";
      reason: Extract<Scan, { state: "unavailable" }>["reason"] | "concurrent" | "storage";
    };

type Reservation =
  | { action: "waiting" | "unavailable" }
  | { action: "submit"; requestId: string; change: Change; expiresAtMs: number }
  | { action: "status"; requestId: string };

// A later scan can advance beyond the week which caused a pending notice.
// Keep only the checked offsets and digests, never the observations themselves.
const evidencePage = z.strictObject({
  index: revision,
  offset: z.int().positive(),
  prefix: digest,
  sealed: z.boolean(),
});
type EvidencePage = z.infer<typeof evidencePage>;

// A raw reader can see the second matching sample before the minute job.
// Keep just the verified facts and their original page proofs in the sealed
// checkpoint. No request or personal delivery exists until a scheduled scan.
const deferredBatch = z.strictObject({
  changes: z.array(facts).nonempty(),
  pages: z.array(evidencePage).nonempty(),
});
const deferredWeeks = z.array(deferredBatch).nonempty();
type DeferredBatch = z.infer<typeof deferredBatch>;
const deferredQueueState = z.strictObject({
  head: z.int().nonnegative(),
  tail: z.int().nonnegative(),
});
// Pair a position with its own observation source. A replacement history can have the very
// same times. Neither the account nor a reusable account identifier belongs in the outbox.
const checkpointBody = z.strictObject({
  position,
  seal: digest,
  prefix: digest.optional(),
});
const checkpointStored = checkpointBody.extend({ deferred: deferredWeeks.optional() });
type Checkpoint = z.infer<typeof checkpointBody> & {
  revision: number;
  weeklyAfter: WeeklyPosition | null;
};

function deferredBatchName(id: number) {
  return `codex-deferred-batch:${id}`;
}

function readDeferredQueue(db: Database) {
  const row = db
    .query<{ value: string }, [string]>("SELECT value FROM kept WHERE name = ?1")
    .get(DEFERRED_QUEUE);
  return row ? deferredQueueState.parse(JSON.parse(row.value)) : { head: 0, tail: 0 };
}

function writeDeferredQueue(db: Database, state: z.infer<typeof deferredQueueState>) {
  db.run(
    `INSERT INTO kept (name, value) VALUES (?1, ?2)
     ON CONFLICT(name) DO UPDATE SET value = excluded.value`,
    [DEFERRED_QUEUE, JSON.stringify(state)]
  );
}

function deferredQueueSeal(db: Database) {
  const { head, tail } = readDeferredQueue(db);
  return head === tail ? "" : `:deferred:${head}:${tail}`;
}

function loadDeferredHead(db: Database): DeferredBatch | null {
  const queue = readDeferredQueue(db);
  if (queue.head >= queue.tail) return null;
  const row = db
    .query<{ value: string }, [string]>("SELECT value FROM kept WHERE name = ?1")
    .get(deferredBatchName(queue.head));
  if (!row) throw new Error("Missing deferred Codex batch");
  return deferredBatch.parse(JSON.parse(row.value));
}

function appendDeferredBatch(db: Database, batch: DeferredBatch) {
  const queue = readDeferredQueue(db);
  db.run(`INSERT INTO kept (name, value) VALUES (?1, ?2)`, [
    deferredBatchName(queue.tail),
    JSON.stringify(batch),
  ]);
  writeDeferredQueue(db, { head: queue.head, tail: queue.tail + 1 });
}

function consumeDeferredHead(db: Database) {
  const queue = readDeferredQueue(db);
  if (queue.head >= queue.tail) return;
  db.run("DELETE FROM kept WHERE name = ?1", [deferredBatchName(queue.head)]);
  writeDeferredQueue(db, { head: queue.head + 1, tail: queue.tail });
}

function rotateDeferredHead(db: Database) {
  const queue = readDeferredQueue(db);
  if (queue.head >= queue.tail) return;
  const row = db
    .query<{ value: string }, [string]>("SELECT value FROM kept WHERE name = ?1")
    .get(deferredBatchName(queue.head));
  if (!row) throw new Error("Missing deferred Codex batch");
  db.run("DELETE FROM kept WHERE name = ?1", [deferredBatchName(queue.head)]);
  db.run(`INSERT INTO kept (name, value) VALUES (?1, ?2)`, [
    deferredBatchName(queue.tail),
    row.value,
  ]);
  writeDeferredQueue(db, { head: queue.head + 1, tail: queue.tail + 1 });
}

function legacyDeferredInCheckpoint(db: Database) {
  const row = db
    .query<{ value: string }, [string]>("SELECT value FROM kept WHERE name = ?1")
    .get(POSITION);
  if (!row) return null;
  return checkpointStored.parse(JSON.parse(row.value)).deferred ?? null;
}

function migrateLegacyCheckpoint(
  db: Database,
  owner: string,
  weeklyAfter: WeeklyPosition | null,
  legacy: z.infer<typeof deferredWeeks>
) {
  for (const batch of legacy) appendDeferredBatch(db, batch);
  const row = db
    .query<{ value: string }, [string]>("SELECT value FROM kept WHERE name = ?1")
    .get(POSITION);
  if (!row) return;
  const stored = checkpointStored.parse(JSON.parse(row.value));
  const { deferred: _, ...body } = stored;
  const next = {
    ...body,
    seal: seal(owner, body.position, weeklyAfter, body.prefix, db),
  };
  db.run(
    `INSERT INTO kept (name, value) VALUES (?1, ?2)
     ON CONFLICT(name) DO UPDATE SET value = excluded.value`,
    [POSITION, JSON.stringify(next)]
  );
}

function seal(
  owner: string,
  { page, offset, observedAt }: CodexNoticePosition,
  held: WeeklyPosition | null,
  consumed: string | undefined,
  db: Database
) {
  const extra = held ? `:${held.page}:${held.offset}:${held.observedAt}` : "";
  const week = held?.end === undefined ? "" : `:${held.end}`;
  const prefix = held?.prefix ? `:${held.prefix}` : "";
  const cursorTag = consumed ? `:cursor:${consumed}` : "";
  const pending = deferredQueueSeal(db);
  return createHash("sha256")
    .update(
      `notice:${page}:${offset}:${observedAt}:${owner}${extra}${week}${prefix}${cursorTag}${pending}`
    )
    .digest("hex");
}

function cursor(db: Database): Checkpoint | null {
  // Capture both in one snapshot. A failed read can revoke permission without
  // moving the position or consuming an outstanding reference.
  const row = db
    .query<
      { value: string; revoked: string | null; held: string | null },
      [string, string, string]
    >(
      `SELECT value, (SELECT value FROM kept WHERE name = ?2) AS revoked,
      (SELECT value FROM kept WHERE name = ?3) AS held FROM kept WHERE name = ?1`
    )
    .get(POSITION, REVOCATION, WEEKLY_POSITION);
  if (row) {
    const stored = checkpointStored.parse(JSON.parse(row.value));
    const { deferred: _, ...body } = stored;
    return {
      ...checkpointBody.parse(body),
      weeklyAfter: row.held === null ? null : weeklyPosition.parse(JSON.parse(row.held)),
      revision: row.revoked === null ? 0 : revision.parse(JSON.parse(row.revoked)),
    };
  }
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

function supports(value: CodexPage | null | undefined, expected: EvidencePage) {
  if (!value) return false;
  const page = parseCodexPage(value);
  return (
    page.index === expected.index &&
    page.records.length >= expected.offset &&
    (!expected.sealed || page.records.length === expected.offset) &&
    consumedPrefix(page, expected.offset) === expected.prefix
  );
}

// Only revisit one raw batch per scheduled scan. It can pin a page for
// each step and one older settled week. A missing page stays retryable.
async function supportsBatch(input: Inputs, pins: EvidencePage[], head: CodexPage | null) {
  if (!head || pins.length > input.maxPages + 1) return false;
  try {
    for (const pin of pins) {
      const page = pin.index === head.index ? head : await input.read(pin.index);
      if (!supports(page, pin)) return false;
    }
    return true;
  } catch {
    // intentional-swallow: an unreadable private archive proves no deferred fact.
    return false;
  }
}

function file(db: Database, changes: Change[], input: Inputs, now: number, pages: EvidencePage[]) {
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
  if (pages.length)
    db.run(
      `INSERT INTO kept (name, value)
       SELECT 'codex-proof:' || (value ->> '$.change.key'), ?2 FROM json_each(?1)
       UNION ALL
       SELECT 'codex-pending:' || (value ->> '$.change.key'), value ->> '$.change.key'
       FROM json_each(?1)`,
      [rows, JSON.stringify(pages)]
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
  let verified: {
    checkpoint: Checkpoint;
    binding: string;
    checkedAt: number;
    validUntil: number;
    archives: EvidencePage[];
    scheduled: boolean;
    personal: (now: number) => boolean;
  } | null = null;
  let generation = 0;

  function current(now: number, forPersonal = true) {
    if (
      !verified ||
      !Number.isSafeInteger(now) ||
      now < verified.checkedAt ||
      now >= verified.validUntil
    )
      return false;
    try {
      return (
        (!forPersonal || verified.personal(now)) && Bun.deepEquals(verified.checkpoint, cursor(db))
      );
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
      const legacy = legacyDeferredInCheckpoint(db);
      if (legacy?.length) {
        const owner = await input.owner();
        if (!owner) return { state: "unavailable", reason: "changed" };
        immediate(db, () => migrateLegacyCheckpoint(db, owner, saved?.weeklyAfter ?? null, legacy));
        saved = cursor(db);
      }
      const after = saved?.position ?? null;
      let binding = "";
      let mismatch = false;
      let readAt = 0;
      const archives: EvidencePage[] = [];
      let head: CodexPage | null = null;
      const evidence = await readCodexNoticeEvidence({
        after: after && saved?.prefix ? { ...after, prefix: saved.prefix } : after,
        rawChanges: !input.scheduled,
        ...(input.scheduled || saved?.weeklyAfter || saved?.prefix
          ? { weeklyAfter: saved?.weeklyAfter ?? null }
          : {}),
        async read(index) {
          const value = await input.read(index);
          if (index === undefined) head = value;
          if (index === undefined || !value) return value;
          const page = parseCodexPage(value);
          const offset = page.records.length;
          archives.push({ index, offset, prefix: consumedPrefix(page, offset), sealed: true });
          return page;
        },
        maxPages: input.maxPages,
        now: () => (readAt = input.now()),
        async owner() {
          const owner = await input.owner();
          if (
            owner &&
            saved &&
            seal(owner, saved.position, saved.weeklyAfter, saved.prefix, db) !== saved.seal
          ) {
            mismatch = true;
            return null;
          }
          binding = owner ?? "";
          return owner;
        },
      });
      const queueBefore = readDeferredQueue(db);
      const batch = input.scheduled ? loadDeferredHead(db) : undefined;
      let ready = false;
      if (batch && evidence.state === "current") {
        ready = await supportsBatch(input, batch.pages, head);
        // The extra archive reads must not outlive this scan's authority.
        if (
          !matchesNoticeHead(await input.read(), evidence.position) ||
          (await input.owner()) !== binding
        )
          mismatch = true;
      }
      return immediate(db, (): Result => {
        if (scan !== generation || !Bun.deepEquals(saved, cursor(db)))
          return { state: "unavailable", reason: "concurrent" };
        if (mismatch) return invalidate(db, saved, "changed");
        if (evidence.state === "unavailable") return invalidate(db, saved, evidence.reason);
        const { changes } = evidence;
        const { prefix, ...next } = evidence.position;
        const now = input.now();
        if (!Number.isSafeInteger(now) || now < readAt) return invalidate(db, saved, "clock");
        if (now >= evidence.validUntil) return invalidate(db, saved, "stale");
        const weeklyAfter = evidence.weeklyAfter ?? null;
        const pages = prefix
          ? [...archives, { index: next.page, offset: next.offset, prefix, sealed: false }]
          : [];
        const pendingCount = queueBefore.tail - queueBefore.head;
        if (batch && (ready || pendingCount > 1)) {
          // Rotate missing evidence so another verified batch can progress.
          if (ready) consumeDeferredHead(db);
          else rotateDeferredHead(db);
        }
        if (evidence.deferred) appendDeferredBatch(db, { changes: evidence.deferred, pages });
        const progress = {
          position: next,
          seal: seal(binding, next, weeklyAfter, prefix, db),
          ...(prefix ? { prefix } : {}),
        };
        if (!after) initialize(db);
        // File the verified batch and advance the checkpoint together.
        // The sender checks the original pins again before delivery.
        let recorded = changes.length;
        if (batch && ready) {
          file(db, batch.changes, input, now, batch.pages);
          recorded += batch.changes.length;
        }
        if (changes.length) file(db, changes, input, now, input.scheduled ? pages : []);
        const moved = !Bun.deepEquals(saved?.weeklyAfter ?? null, weeklyAfter);
        if (moved) {
          if (weeklyAfter)
            db.run(
              "INSERT INTO kept (name, value) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value",
              [WEEKLY_POSITION, JSON.stringify(weeklyAfter)]
            );
          else db.run("DELETE FROM kept WHERE name = ?", [WEEKLY_POSITION]);
        }
        const queueAfter = readDeferredQueue(db);
        if (
          moved ||
          !Bun.deepEquals(queueBefore, queueAfter) ||
          saved?.prefix !== prefix ||
          !Bun.deepEquals(after, next)
        ) {
          db.run(
            `INSERT INTO kept (name, value) VALUES (?, ?)
             ON CONFLICT(name) DO UPDATE SET value = excluded.value`,
            [POSITION, JSON.stringify(progress)]
          );
        }
        // Enrollment to record evidence grants neither personal delivery nor
        // coordinator dispatch. Check the channel's independent grant at claim.
        const scheduled = input.scheduled;
        verified = {
          archives,
          scheduled: Boolean(scheduled),
          personal: (at) => !scheduled || scheduled.allowsPersonal?.(binding, at) === true,
          binding,
          checkpoint: { ...progress, weeklyAfter, revision: saved?.revision ?? 0 },
          checkedAt: now,
          validUntil: evidence.validUntil,
        };
        if (batch && !ready) return { state: evidence.state, recorded, pendingEvidence: true };
        return { state: evidence.state, recorded };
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
        // A fresh head or a personal delivery cannot authorize a scheduled
        // coordinator submission. Its protected route must check the original
        // pages and the recipient separately. Legacy raw reservations stay local.
        const scheduled = db
          .query<
            { present: number },
            [string]
          >("SELECT 1 AS present FROM kept WHERE name IN ('codex-proof:' || ?1, 'codex-pending:' || ?1)")
          .get(row.key);
        if (scheduled) return { action: "waiting" };
        if (!current(now, false) || !stamp.safeParse(expiresAtMs).success || expiresAtMs <= now)
          return { action: "waiting" };
        db.run("UPDATE codex_reference SET lookup_only = 1 WHERE request_id = ?", [requestId]);
        return { action: "submit", requestId, change, expiresAtMs };
      });
    } catch {
      // intentional-swallow: no new effect on an uncertain reference or commit.
      return { action: "unavailable" };
    }
  }

  // Pin the verification that allowed this claim. A later scan on this connection
  // cannot lend its permission to a send still waiting on channel credentials.
  function deliveryCheck(key: string) {
    const claimed = verified;
    function evidence() {
      const row = db
        .query<{ value: string }, [string]>("SELECT value FROM kept WHERE name = ?")
        .get(`codex-proof:${key}`);
      if (!row || !claimed) throw new Error("Missing Codex notice evidence");
      return [
        ...z.array(evidencePage).nonempty().parse(JSON.parse(row.value)),
        ...claimed.archives,
      ];
    }
    return () => {
      const pins = evidence();
      const indices = [...new Set(pins.map((p) => p.index))].filter(
        (i) => i !== claimed?.checkpoint.position.page
      );
      return {
        indices,
        current(
          owner: string | null,
          head: CodexPage,
          archives: readonly (CodexPage | null)[],
          now: () => number
        ) {
          return (
            claimed !== null &&
            claimed.scheduled &&
            claimed === verified &&
            owner === claimed.binding &&
            matchesNoticeHead(head, {
              ...claimed.checkpoint.position,
              prefix: claimed.checkpoint.prefix,
            }) &&
            Bun.deepEquals(pins, evidence()) &&
            pins.every((pin) =>
              supports(head.index === pin.index ? head : archives[indices.indexOf(pin.index)], pin)
            ) &&
            current(now())
          );
        },
      };
    };
  }

  function deliveryScope(now: number) {
    if (!current(now)) return "none";
    return verified?.scheduled ? "scheduled" : "raw";
  }

  return { record, since, reserve, current, deliveryScope, deliveryCheck };
}

export type CodexNoticeProgress = Omit<
  ReturnType<typeof codexProgress>,
  "current" | "deliveryScope"
>;
