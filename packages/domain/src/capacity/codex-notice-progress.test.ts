/* eslint-disable custom/no-real-fs-in-tests -- Verify a private outbox upgrade and its separate
   read-only wait client after an actual close and reopen. */
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  parseCodexPage,
  recordCodexObservation,
  type CodexObservation,
  type CodexObservations,
} from "./codex-observation";
import {
  MAX_MESSAGES_PER_DAY,
  noticeOutbox,
  openNoticeOutbox,
  readNoticesForWait,
} from "./notice-outbox";
import { WEEK_MINUTES } from "./reset-use";

const minute = 60_000;
const start = Date.UTC(2026, 11, 28);
const week = start + 3 * 24 * 60 * minute;
const replacement = week + 24 * 60 * minute;
const owner = "a".repeat(64);
const id = (n: number) => `731dc76b-bc60-41c8-b468-${String(n).padStart(12, "0")}`;
type Sample = Extract<CodexObservation, { kind: "observed" }>;

function history() {
  const pages = new Map<number | undefined, string>();
  const store: CodexObservations = {
    limit: 64 * 1024,
    async read(index) {
      const text = pages.get(index);
      return text ? parseCodexPage(JSON.parse(text)) : null;
    },
    async write(page, index) {
      pages.set(index, JSON.stringify(parseCodexPage(page)));
    },
  };
  let now = start;
  let serial = 0;
  return {
    source: {
      owner: async () => owner,
      read: store.read,
      maxPages: 3,
      now: () => now,
      requestId: () => id(++serial),
    },
    async sample(at: number, resetAt = week, extra: Partial<Sample> = {}) {
      now = at;
      await recordCodexObservation(store, await store.read(), {
        kind: "observed",
        binding: owner,
        source: "codex-app-server",
        checkedAt: at,
        observedAt: at,
        plan: "promax",
        availableResetCredits: 16,
        windows: [{ durationMinutes: WEEK_MINUTES, usedPercent: 97, resetAt }],
        ...extra,
      });
    },
    async seal() {
      const page = await store.read();
      if (!page) throw new Error("missing page");
      await store.write(page, page.index);
    },
    async unavailable(
      at: number,
      reason: "stale" | "account" | "changed" | "conflict" | "invalid",
      binding: string | null = reason === "account" || reason === "changed" ? null : owner
    ) {
      now = at;
      await recordCodexObservation(store, await store.read(), {
        kind: "unavailable",
        reason,
        checkedAt: at,
        binding,
      });
    },
  };
}

function writes(db: Database) {
  const row = db.query<{ n: number }, []>("SELECT total_changes() AS n").get();
  if (!row) throw new Error("no change count");
  return row.n;
}

const keptValue = "SELECT value FROM kept WHERE name = ?1";

const at = start + minute;
const later = start + 2 * minute;
const expires = later + minute;

describe("private Codex notice progress", () => {
  test("a restart keeps the same facts, personal outcome and lookup-only request", async () => {
    using db = new Database(":memory:");
    const box = noticeOutbox(db);
    const h = history();
    await h.sample(start);
    expect(await box.codex.record(h.source)).toEqual({ state: "baseline", recorded: 0 });
    expect(box.since(0)).toEqual([]);
    await h.sample(at, replacement);
    await h.seal();
    await h.sample(later, replacement);
    expect(await box.codex.record(h.source)).toEqual({ state: "current", recorded: 1 });
    const before = writes(db);
    expect(await box.codex.record(h.source)).toEqual({ state: "current", recorded: 0 });
    expect(writes(db)).toBe(before);
    const key = `codex:${start}:${at}`;
    const record = {
      requestId: id(1),
      change: {
        key,
        from: start,
        to: at,
        planChanged: false,
        resetCountChanged: false,
        periods: [
          {
            durationMinutes: WEEK_MINUTES,
            previousResetAt: week,
            resetAt: replacement,
            timing: "before-end" as const,
          },
        ],
      },
      personal: null,
      lookupOnly: false,
    };
    expect(box.codex.since(start)).toEqual([record]);
    const claimed = box.claim(later);
    expect(claimed).toMatchObject({ key, kind: "codex-change", triggeredAt: at });
    expect(claimed?.text).not.toMatch(/promax|97|refilled|16 credits|aaaaaa/i);
    box.settle(key, "sent");
    expect(box.codex.reserve(id(1), later, expires)).toEqual({
      action: "submit",
      requestId: id(1),
      change: record.change,
      expiresAtMs: expires,
    });
    using copy = Database.deserialize(db.serialize());
    const reopened = noticeOutbox(copy);
    expect(reopened.codex.since(start)).toEqual([
      { ...record, personal: "sent", lookupOnly: true },
    ]);
    expect(reopened.codex.reserve(id(1), later, expires)).toEqual({
      action: "status",
      requestId: id(1),
    });
    expect(await reopened.codex.record(h.source)).toEqual({ state: "current", recorded: 0 });
    expect(reopened.claim(later)).toBeNull();
    expect(reopened.codex.reserve(id(1), later, expires)).toEqual({
      action: "status",
      requestId: id(1),
    });
  });

  test("a failed position write rolls back both recipients and leaves the same change readable", async () => {
    using db = new Database(":memory:");
    const box = noticeOutbox(db);
    const h = history();
    await h.sample(start);
    await box.codex.record(h.source);
    db.exec(`CREATE TRIGGER interrupt BEFORE UPDATE ON kept
      BEGIN SELECT RAISE(ABORT, 'private error'); END`);
    await h.sample(at, replacement);
    expect(await box.codex.record(h.source)).toEqual({ state: "unavailable", reason: "storage" });
    expect(box.since(0)).toEqual([]);
    expect(box.codex.since(0)).toEqual([]);
    db.exec("DROP TRIGGER interrupt");
    expect(await box.codex.record(h.source)).toEqual({ state: "current", recorded: 1 });
    expect(box.since(0)).toHaveLength(1);
    expect(box.codex.since(0)).toHaveLength(1);
  });

  test("two readers cannot commit the same range twice", async () => {
    using db = new Database(":memory:");
    const box = noticeOutbox(db);
    const other = noticeOutbox(db);
    const h = history();
    await h.sample(start);
    await box.codex.record(h.source);
    await h.sample(at, replacement);
    const results = await Promise.all([box.codex.record(h.source), other.codex.record(h.source)]);
    expect(results).toContainEqual({ state: "current", recorded: 1 });
    expect(results).toContainEqual({ state: "unavailable", reason: "concurrent" });
    expect(box.since(0)).toHaveLength(1);
    expect(other.codex.since(0)).toHaveLength(1);
  });

  test("a failed or stale scan grants nothing and recovery keeps the original ID", async () => {
    using db = new Database(":memory:");
    const box = noticeOutbox(db);
    const h = history();
    await h.sample(start);
    await box.codex.record(h.source);
    await h.sample(at, replacement);
    await box.codex.record(h.source);
    const records = () => ({
      kept: db.query("SELECT * FROM kept WHERE name <> 'codex-revocation'").all(),
      references: db.query("SELECT * FROM codex_reference").all(),
      notices: db.query("SELECT * FROM notice").all(),
    });
    const snapshot = records();
    const before = writes(db);
    const changed = { ...h.source, owner: async () => "b".repeat(64) };
    expect(await box.codex.record(changed)).toEqual({ state: "unavailable", reason: "changed" });
    expect(box.claim(at)).toBeNull();
    expect(box.codex.reserve(id(1), at, expires)).toEqual({ action: "waiting" });
    // A changed owner must revoke other handles. Only that separate record may change.
    expect(records()).toEqual(snapshot);
    expect(db.query("SELECT name FROM kept WHERE name = 'codex-revocation'").all()).toHaveLength(1);
    expect(writes(db)).toBe(before + 1);
    await box.codex.record(h.source);
    expect(box.codex.reserve(id(1), at, at)).toEqual({ action: "waiting" });
    expect(box.codex.reserve(id(1), at - 1, expires)).toEqual({ action: "waiting" });
    expect(box.codex.reserve(id(1), expires, expires + minute)).toEqual({ action: "waiting" });
    expect(box.claim(expires)).toBeNull();
    await h.sample(expires, replacement);
    await box.codex.record(h.source);
    expect(box.codex.reserve(id(1), expires, expires + minute)).toMatchObject({ action: "submit" });
    expect(box.codex.reserve(id(1), expires, expires + minute)).toEqual({
      action: "status",
      requestId: id(1),
    });
    expect(box.claim(expires)?.kind).toBe("codex-change");
  });

  test("the same times in a replacement history cannot release another account's notices", async () => {
    using db = new Database(":memory:");
    const box = noticeOutbox(db);
    const h = history();
    const other = history();
    const binding = "b".repeat(64);
    await h.sample(start);
    await box.codex.record(h.source);
    await h.sample(at, replacement);
    await box.codex.record(h.source);
    await other.sample(start, week, { binding });
    await other.sample(at, replacement, { binding });
    const copy = noticeOutbox(db);
    expect(await copy.codex.record({ ...other.source, owner: async () => binding })).toEqual({
      state: "unavailable",
      reason: "changed",
    });
    expect(copy.codex.reserve(id(1), at, expires)).toEqual({ action: "waiting" });
    expect(copy.claim(at)).toBeNull();
    expect(
      db
        .query("SELECT value FROM kept")
        .all()
        .some((x) => JSON.stringify(x).includes(owner))
    ).toBeFalse();
  });

  test("a missing saved position is not permission to baseline over unresolved notices", async () => {
    using db = new Database(":memory:");
    const box = noticeOutbox(db);
    const h = history();
    await h.sample(start);
    await box.codex.record(h.source);
    await h.sample(at, replacement);
    await box.codex.record(h.source);
    db.run("DELETE FROM kept WHERE name = 'codex-position'");
    const before = writes(db);
    expect(await noticeOutbox(db).codex.record(h.source)).toEqual({
      state: "unavailable",
      reason: "storage",
    });
    expect(writes(db)).toBe(before);
    expect(box.claim(at)).toBeNull();
    expect(box.since(0)).toHaveLength(1);
  });

  test("returning to an earlier clock while committing cannot create a new position", async () => {
    using db = new Database(":memory:");
    const box = noticeOutbox(db);
    const h = history();
    await h.sample(start);
    await box.codex.record(h.source);
    await h.sample(at, replacement);
    let calls = 0;
    expect(await box.codex.record({ ...h.source, now: () => (calls++ ? at : at + 1) })).toEqual({
      state: "unavailable",
      reason: "clock",
    });
    expect(box.since(0)).toEqual([]);
    expect(await box.codex.record(h.source)).toEqual({ state: "current", recorded: 1 });
  });

  test("invalid or reused request IDs roll back a whole batch, preserving each kind of evidence", async () => {
    using db = new Database(":memory:");
    const box = noticeOutbox(db);
    const h = history();
    await h.sample(start);
    await box.codex.record(h.source);
    await h.sample(at, replacement, { plan: "pro", availableResetCredits: 15 });
    await h.sample(later, week, { plan: "pro", availableResetCredits: 15 });
    for (const bad of [id(1), id(1).toUpperCase(), "private material"]) {
      expect(await box.codex.record({ ...h.source, requestId: () => bad })).toEqual({
        state: "unavailable",
        reason: "storage",
      });
      expect(box.codex.since(0)).toEqual([]);
      expect(box.since(0)).toEqual([]);
    }
    expect(await box.codex.record(h.source)).toEqual({ state: "current", recorded: 2 });
    const all = box.codex.since(start);
    expect(all.map((e) => e.requestId)).toEqual([id(1), id(2)]);
    expect(all[0]?.change).toMatchObject({ planChanged: true, resetCountChanged: true });
    expect(box.codex.since(later)[0]?.change.periods[0]?.timing).toBe("correction");
    expect(
      box
        .since(0)
        .map((n) => n.text)
        .join(" ")
    ).not.toMatch(/promax|97%|refilled/i);
  });

  test("a failed scan on a second connection revokes older senders and in-flight scans", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codex-revocation-"));
    try {
      const a = await openNoticeOutbox(dir);
      const b = await openNoticeOutbox(dir);
      const c = await openNoticeOutbox(dir);
      try {
        const h = history();
        await h.sample(start);
        await a.codex.record(h.source);
        await h.sample(at, replacement);
        expect(await a.codex.record(h.source)).toEqual({ state: "current", recorded: 1 });
        const before = a.codex.since(0);
        const gate = Promise.withResolvers<void>();
        const slow = c.codex.record({
          ...h.source,
          owner: async () => {
            await gate.promise;
            return owner;
          },
        });
        const changed = b.codex.record({ ...h.source, owner: async () => "b".repeat(64) });
        const failure = await changed;
        gate.resolve();
        const late = await slow;
        expect(failure).toEqual({ state: "unavailable", reason: "changed" });
        expect(a.claim(at)).toBeNull();
        expect(a.codex.reserve(id(1), at, expires)).toEqual({ action: "waiting" });
        expect(late).toEqual({ state: "unavailable", reason: "concurrent" });
        expect(c.claim(at)).toBeNull();
        expect(b.codex.since(0)).toEqual(before);
        expect(await b.codex.record(h.source)).toEqual({ state: "current", recorded: 0 });
        expect(a.claim(at)).toBeNull();
        expect(b.codex.reserve(id(1), at, expires)).toMatchObject({ action: "submit" });
        await a.codex.record({ ...h.source, owner: async () => null });
        expect(b.claim(at)).toBeNull();
        expect(b.codex.reserve(id(1), at, expires)).toEqual({ action: "status", requestId: id(1) });
      } finally {
        c.close();
        b.close();
        a.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an older failed scan cannot revoke a replacement position", async () => {
    using db = new Database(":memory:");
    const a = noticeOutbox(db);
    const b = noticeOutbox(db);
    const h = history();
    await h.sample(start);
    await a.codex.record(h.source);
    const gate = Promise.withResolvers<void>();
    const late = a.codex.record({
      ...h.source,
      owner: async () => {
        await gate.promise;
        return null;
      },
    });
    await h.sample(at, replacement);
    const next = await b.codex.record(h.source);
    gate.resolve();
    const failure = await late;
    expect(next).toEqual({ state: "current", recorded: 1 });
    expect(failure).toEqual({ state: "unavailable", reason: "concurrent" });
    expect(b.codex.reserve(id(1), at, expires)).toMatchObject({ action: "submit" });
    expect(b.claim(at)?.kind).toBe("codex-change");
  });

  test("a rejected batch cannot leave a prior sender authorized", async () => {
    using db = new Database(":memory:");
    const prior = noticeOutbox(db);
    const other = noticeOutbox(db);
    const h = history();
    await h.sample(start);
    await prior.codex.record(h.source);
    await h.sample(at, replacement);
    await prior.codex.record(h.source);
    await h.sample(later, week);
    expect(await other.codex.record({ ...h.source, requestId: () => id(1) })).toEqual({
      state: "unavailable",
      reason: "storage",
    });
    expect(prior.codex.reserve(id(1), later, expires)).toEqual({ action: "waiting" });
    expect(prior.claim(later)).toBeNull();
    expect(prior.codex.since(0)).toHaveLength(1);
    expect(await other.codex.record(h.source)).toEqual({ state: "current", recorded: 1 });
    expect(other.codex.since(0).map((r) => r.requestId)).toEqual([id(1), id(2)]);
  });

  test("an unknown personal outcome cannot escape through either recipient", async () => {
    using db = new Database(":memory:");
    const box = noticeOutbox(db);
    const h = history();
    await h.sample(start);
    await box.codex.record(h.source);
    await h.sample(at, replacement);
    await box.codex.record(h.source);
    db.run("UPDATE notice SET outcome = 'unexpected-private-text'");
    expect(() => box.codex.since(0)).toThrow("Unreadable Codex notice references");
    expect(box.codex.reserve(id(1), at, expires)).toEqual({ action: "unavailable" });
    expect(() => box.since(0)).toThrow("Unreadable notice outcome");
  });

  test("a Claude-only sender cannot spend the budget of an unverified Codex change", async () => {
    using db = new Database(":memory:");
    const box = noticeOutbox(db);
    const h = history();
    await h.sample(start);
    await box.codex.record(h.source);
    await h.sample(at, replacement);
    await box.codex.record(h.source);
    const day = 24 * 60 * minute;
    for (let i = 0; i < MAX_MESSAGES_PER_DAY; i++) {
      db.run(
        "INSERT INTO notice(key, kind, text, ring, triggered_at, decided_at, sent_at, outcome) VALUES (?, 'renewed', 'Claude', 0, ?2, ?2, ?2, 'sent')",
        [`older/${i}`, at - day + minute]
      );
    }
    const other = noticeOutbox(db);
    expect(other.claim(at)).toBeNull();
    expect(other.codex.since(0)[0]?.personal).toBeNull();
    expect(await other.codex.record(h.source)).toEqual({ state: "current", recorded: 0 });
    expect(other.claim(later)?.kind).toBe("codex-change");
  });

  test("only a fresh eligible scan can expire a stale personal message", async () => {
    using db = new Database(":memory:");
    const box = noticeOutbox(db);
    const h = history();
    await h.sample(start);
    await box.codex.record(h.source);
    await h.sample(at, replacement);
    await box.codex.record(h.source);
    const tomorrow = at + 24 * 60 * minute + 1;
    const sender = noticeOutbox(db);
    expect(sender.claim(tomorrow)).toBeNull();
    expect(sender.codex.since(0)[0]?.personal).toBeNull();
    await h.sample(tomorrow, replacement);
    expect(await sender.codex.record(h.source)).toEqual({ state: "current", recorded: 0 });
    expect(sender.claim(tomorrow)).toBeNull();
    expect(sender.codex.since(0)[0]?.personal).toBe("too-old");
  });

  test("a malformed private record cannot become a submission or leak diagnostics", async () => {
    using db = new Database(":memory:");
    const h = history();
    const box = noticeOutbox(db);
    await h.sample(start);
    await box.codex.record(h.source);
    await h.sample(at, replacement);
    await box.codex.record(h.source);
    db.run("UPDATE codex_reference SET facts = json_set(facts, '$.private', 'sensitive')");
    expect(() => box.codex.since(0)).toThrow("Unreadable Codex notice references");
    expect(box.codex.reserve(id(1), at, expires)).toEqual({ action: "unavailable" });
    db.run("UPDATE kept SET value = 'sensitive' WHERE name = 'codex-position'");
    expect(box.claim(at)).toBeNull();
    expect(await box.codex.record(h.source)).toEqual({ state: "unavailable", reason: "storage" });
  });

  test("a Claude outbox retains its wait events, levels and cap through disk reopen", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codex-progress-"));
    try {
      const old = await openNoticeOutbox(dir);
      const levels = { at: start, renewsAt: week, shared: 0.6, fable: 0.2 };
      old.noteLevels(levels);
      old.noteDatabaseRead(start);
      old.record({ notices: [], judged: ["renewed"], incomplete: false }, start);
      const events = Array.from({ length: MAX_MESSAGES_PER_DAY }, (_, i) => ({
        key: `renewed/${i}`,
        text: "Claude",
        kind: "renewed" as const,
        ring: false,
        triggeredAt: start,
        covers: null,
        trueUntil: null,
      }));
      old.record({ notices: events, judged: ["renewed"], incomplete: false }, start);
      for (const row of events) {
        expect(old.claim(start)?.key).toBe(row.key);
        old.settle(row.key, "sent");
      }
      old.close();
      const before = readNoticesForWait(dir);
      expect(before?.levels).toEqual(levels);
      expect(before?.notices).toHaveLength(MAX_MESSAGES_PER_DAY);
      const box = await openNoticeOutbox(dir);
      const h = history();
      await h.sample(start);
      await box.codex.record(h.source);
      await h.sample(at, replacement);
      await box.codex.record(h.source);
      expect(box.claim(at)).toBeNull();
      expect(box.codex.since(0)[0]?.personal).toBe("over-cap");
      box.close();
      const restored = await openNoticeOutbox(dir);
      expect(restored.databaseReadAt()).toBe(start);
      expect(restored.codex.reserve(id(1), at, expires)).toEqual({ action: "waiting" });
      await restored.codex.record(h.source);
      expect(restored.codex.reserve(id(1), at, expires)).toMatchObject({ action: "submit" });
      restored.close();
      expect(readNoticesForWait(dir)).toEqual(before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.each([false, true])(
    "a restored cursor cannot replace a settled week (confirmed %s)",
    async (confirmed) => {
      using db = new Database(":memory:");
      const h = history();
      const source = { ...h.source, scheduled: {} };
      const box = noticeOutbox(db);
      await h.sample(start);
      expect(await box.codex.record(source)).toEqual({ state: "baseline", recorded: 0 });
      const changed = history();
      if (confirmed) {
        await h.sample(at, replacement);
        await h.sample(later, replacement);
        expect(await box.codex.record(source)).toEqual({ state: "current", recorded: 1 });
        await changed.sample(start);
        await changed.sample(at, replacement);
      }
      const saved = box.codex.since(0);
      const last = confirmed ? later : start;
      const end = confirmed ? replacement : week;
      await changed.sample(last, end + 120 * minute);
      await changed.sample(last + minute, end);
      await changed.sample(last + 2 * minute, end);
      using reopened = Database.deserialize(db.serialize());
      const next = noticeOutbox(reopened);
      expect(
        await next.codex.record({ ...changed.source, scheduled: {}, requestId: source.requestId })
      ).toEqual({
        state: "unavailable",
        reason: "gap",
      });
      expect(next.codex.since(0)).toEqual(saved);
      await h.sample(last + minute, end);
      await h.sample(last + 2 * minute, end);
      expect(await next.codex.record(source)).toEqual({ state: "current", recorded: 0 });
      expect(next.codex.since(0)).toEqual(saved);
      const before = writes(reopened);
      expect(await next.codex.record(source)).toEqual({ state: "current", recorded: 0 });
      expect(writes(reopened)).toBe(before);
    }
  );

  test("a changed candidate at the saved offset cannot confirm a different week", async () => {
    using db = new Database(":memory:");
    const h = history();
    const source = { ...h.source, scheduled: {} };
    const box = noticeOutbox(db);
    await h.sample(start);
    await box.codex.record(source);
    await h.seal();
    await h.sample(at, replacement);
    expect(await box.codex.record(source)).toEqual({ state: "current", recorded: 0 });

    // Same owner, settled week, clock, positions and page boundaries.
    // Only the candidate in the already-consumed part was replaced.
    const changed = history();
    await changed.sample(start);
    await changed.seal();
    await changed.sample(at, replacement + minute);
    await changed.seal();
    await changed.sample(later, replacement + minute);
    using reopened = Database.deserialize(db.serialize());
    const next = noticeOutbox(reopened);
    expect(await next.codex.record({ ...changed.source, scheduled: {} })).toEqual({
      state: "unavailable",
      reason: "gap",
    });
    expect(next.codex.since(0)).toEqual([]);

    await h.seal();
    await h.sample(later, replacement);
    expect(await next.codex.record(source)).toEqual({ state: "current", recorded: 1 });
    expect(next.codex.since(0)).toMatchObject([
      {
        change: {
          from: start,
          to: later,
          periods: [{ previousResetAt: week, resetAt: replacement }],
        },
      },
    ]);
  });

  test.each(["continuous", "restart", "late"])(
    "a settled week stays fixed through incremental expiry drift (%s)",
    async (mode) => {
      using db = new Database(":memory:");
      const h = history();
      const source = { ...h.source, scheduled: {} };
      const box = noticeOutbox(db);
      await h.sample(start);
      expect(await box.codex.record(source)).toEqual({ state: "baseline", recorded: 0 });
      for (let i = 1; i <= 3; i++) {
        if (i !== 2) await h.seal();
        await h.sample(start + i * minute, week + i * minute);
        if (mode !== "late")
          expect(await box.codex.record(source)).toEqual({ state: "current", recorded: 0 });
      }
      using copy = Database.deserialize(db.serialize());
      const next = mode === "restart" ? noticeOutbox(copy) : box;
      const at = start + 4 * minute;
      await h.sample(at, week + 3 * minute);
      expect(await next.codex.record(source)).toEqual({ state: "current", recorded: 1 });
      expect(next.codex.since(0)).toMatchObject([
        {
          change: {
            from: start,
            to: at,
            periods: [{ previousResetAt: week, resetAt: week + 3 * minute }],
          },
        },
      ]);
      expect(await next.codex.record(source)).toEqual({ state: "current", recorded: 0 });
    }
  );

  test("a raw confirmation keeps the original pages and groups sparse facts through rollback", async () => {
    using db = new Database(":memory:");
    const box = noticeOutbox(db);
    const h = history();
    const scheduled = { ...h.source, scheduled: { allowsPersonal: () => true } };
    await h.sample(start);
    await box.codex.record(scheduled);
    await h.seal();
    await h.sample(at, replacement, { availableResetCredits: null });
    expect(await box.codex.record(scheduled)).toEqual({ state: "current", recorded: 0 });
    await h.seal();
    await h.sample(later, replacement, { availableResetCredits: 15 });
    // The credit and weekly facts share both endpoints and one immutable key.
    expect(await box.codex.record(h.source)).toEqual({ state: "current", recorded: 0 });
    expect(box.claim(later)).toBeNull();
    const before = writes(db);
    expect(await box.codex.record(h.source)).toEqual({ state: "current", recorded: 0 });
    expect(writes(db)).toBe(before);
    for (const mode of ["missing", "different"] as const) {
      const requests: number[] = [];
      const read = async (index?: number) => {
        if (index !== undefined) requests.push(index);
        const page = await h.source.read(index);
        if (index !== 0 || !page) return page;
        if (mode === "missing") return null;
        return {
          ...page,
          records: page.records.map((row) =>
            row.kind === "observed" ? { ...row, availableResetCredits: 8 } : row
          ),
        };
      };
      expect(await box.codex.record({ ...scheduled, read })).toEqual({
        state: "current",
        recorded: 0,
        pendingEvidence: true,
      });
      expect(requests).toContain(0);
      expect(requests.length).toBeLessThanOrEqual(scheduled.maxPages + 1);
      expect(box.codex.since(0)).toEqual([]);
      expect(box.claim(later)).toBeNull();
    }
    await h.seal();
    await h.sample(expires, replacement, { availableResetCredits: 15 });
    expect(await box.codex.record({ ...scheduled, requestId: () => "invalid" })).toEqual({
      state: "unavailable",
      reason: "storage",
    });
    expect(box.codex.since(0)).toEqual([]);
    expect(await box.codex.record(scheduled)).toEqual({ state: "current", recorded: 1 });
    const key = `codex:${start}:${later}`;
    expect(box.codex.since(0)).toMatchObject([
      {
        change: {
          key,
          resetCountChanged: true,
          periods: [{ previousResetAt: week, resetAt: replacement }],
        },
      },
    ]);
    const check = box.codex.deliveryCheck(key)();
    expect(check.indices).toContain(0);
    const head = await h.source.read();
    if (!head) throw new Error("Expected the current page");
    const pages = await Promise.all(check.indices.map((index) => h.source.read(index)));
    expect(check.current(owner, head, pages, h.source.now)).toBe(true);
    expect(
      check.current(
        owner,
        head,
        pages.map((p) => (p?.index === 0 ? null : p)),
        h.source.now
      )
    ).toBe(false);
    expect(await box.codex.record(scheduled)).toEqual({ state: "current", recorded: 0 });
  });

  test("a moving week cannot consume the page budget for newly arriving notices", async () => {
    using db = new Database(":memory:");
    const h = history();
    const source = { ...h.source, scheduled: {} };
    const box = noticeOutbox(db);
    await h.sample(start);
    expect(await box.codex.record(source)).toEqual({ state: "baseline", recorded: 0 });
    const settled = replacement + 4 * minute;
    for (let i = 1; i <= 4; i++) {
      await h.seal();
      await h.sample(start + i * minute, replacement + i * minute, {
        availableResetCredits: i === 4 ? 15 : 16,
      });
      expect(await box.codex.record(source)).toEqual({
        state: "current",
        recorded: i === 4 ? 1 : 0,
      });
    }
    using reopened = Database.deserialize(db.serialize());
    const next = noticeOutbox(reopened);
    await h.seal();
    const confirmedAt = start + 5 * minute;
    await h.sample(confirmedAt, settled, { availableResetCredits: 15 });
    expect(await next.codex.record(source)).toEqual({ state: "current", recorded: 1 });
    expect(next.codex.since(0)).toMatchObject([
      { change: { resetCountChanged: true, periods: [] } },
      {
        change: {
          from: start,
          to: confirmedAt,
          periods: [{ durationMinutes: WEEK_MINUTES, previousResetAt: week, resetAt: settled }],
        },
      },
    ]);
    const before = writes(reopened);
    expect(await next.codex.record(source)).toEqual({ state: "current", recorded: 0 });
    expect(writes(reopened)).toBe(before);
  });

  test("an unresolved week survives disk restart, page rotation and interrupted storage beside a credit change", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codex-pending-"));
    const h = history();
    const source = { ...h.source, scheduled: {} };
    const once = async (requestId = source.requestId) => {
      const box = await openNoticeOutbox(dir);
      try {
        const result = await box.codex.record({ ...source, requestId });
        return { result, records: box.codex.since(0) };
      } finally {
        box.close();
      }
    };
    try {
      await h.sample(start);
      expect((await once()).result).toMatchObject({ state: "baseline" });
      await h.seal();
      await h.sample(at, replacement, { availableResetCredits: 15 });
      const first = await once();
      expect(first.records).toMatchObject([
        {
          requestId: id(1),
          personal: null,
          lookupOnly: false,
          change: { resetCountChanged: true, periods: [] },
        },
      ]);
      await h.seal();
      await h.sample(later, replacement, { availableResetCredits: 15 });
      const collision = await once(() => id(1));
      expect(collision.result).toEqual({ state: "unavailable", reason: "storage" });
      expect(collision.records).toEqual(first.records);
      const next = await once();
      expect(next.result).toEqual({ state: "current", recorded: 1 });
      expect(next.records).toMatchObject([
        first.records[0],
        {
          requestId: id(2),
          personal: null,
          lookupOnly: false,
          change: {
            from: start,
            to: later,
            resetCountChanged: false,
            periods: [
              {
                durationMinutes: WEEK_MINUTES,
                previousResetAt: week,
                resetAt: replacement,
              },
            ],
          },
        },
      ]);
      expect((await once()).records).toEqual(next.records);
      expect(readNoticesForWait(dir)?.notices).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.each(["record", "claim"] as const)(
    "a shorter window expiring at %s stops both recipients",
    async (where) => {
      using db = new Database(":memory:");
      const box = noticeOutbox(db);
      const h = history();
      const scheduled = { allowsPersonal: () => true };
      await h.sample(start);
      expect(await box.codex.record({ ...h.source, scheduled })).toMatchObject({
        state: "baseline",
      });
      const cutoff = at + 1000;
      await h.sample(at, week, {
        availableResetCredits: 12,
        windows: [
          { durationMinutes: WEEK_MINUTES, usedPercent: 65, resetAt: week },
          { durationMinutes: 300, usedPercent: 4, resetAt: cutoff },
        ],
      });
      let reads = 0;
      const now = () => (where === "record" && reads++ > 0 ? cutoff : cutoff - 1);
      const result = await box.codex.record({ ...h.source, now, scheduled });
      if (where === "record") {
        expect(result).toEqual({ state: "unavailable", reason: "stale" });
        expect(box.codex.since(0)).toEqual([]);
        return;
      }
      expect(result).toEqual({ state: "current", recorded: 1 });
      expect(box.codex.reserve(id(1), cutoff, expires)).toEqual({ action: "waiting" });
      expect(box.claim(cutoff)).toBeNull();
      expect(box.codex.since(0)).toMatchObject([
        { requestId: id(1), lookupOnly: false, personal: null },
      ]);
    }
  );

  test("the weekly confirmation clock cannot delay or repeat plan and short-window changes", async () => {
    using db = new Database(":memory:");
    const box = noticeOutbox(db);
    const h = history();
    const source = { ...h.source, scheduled: {} };
    const periods = (resetAt: number, short: number) => [
      { durationMinutes: WEEK_MINUTES, usedPercent: 91, resetAt },
      { durationMinutes: 300, usedPercent: 7, resetAt: short },
    ];
    const first = start + 60 * minute;
    const second = first + 30 * minute;
    await h.sample(start, week, { windows: periods(week, first) });
    await box.codex.record(source);
    await h.sample(at, replacement, { plan: "pro", windows: periods(replacement, second) });
    expect(await box.codex.record(source)).toEqual({ state: "current", recorded: 1 });
    const initial = box.codex.since(0);
    expect(initial).toMatchObject([
      {
        change: {
          from: start,
          to: at,
          planChanged: true,
          periods: [
            {
              durationMinutes: 300,
              previousResetAt: first,
              resetAt: second,
            },
          ],
        },
      },
    ]);
    // At the exact freshness boundary the earlier reading is too old to corroborate.
    await h.sample(at + 2 * minute, replacement, {
      plan: "pro",
      windows: periods(replacement, second),
    });
    expect(await box.codex.record(source)).toEqual({ state: "current", recorded: 0 });
    await h.sample(at + 3 * minute, replacement, {
      plan: "pro",
      windows: periods(replacement, second),
    });
    expect(await box.codex.record(source)).toEqual({ state: "current", recorded: 1 });
    expect(box.codex.since(0)).toMatchObject([
      initial[0],
      {
        change: {
          from: start,
          to: at + 3 * minute,
          planChanged: false,
          periods: [
            {
              durationMinutes: WEEK_MINUTES,
              previousResetAt: week,
              resetAt: replacement,
            },
          ],
        },
      },
    ]);
    expect(await box.codex.record(source)).toEqual({ state: "current", recorded: 0 });
  });

  test("a historical stale row re-baselines and later records a real change", async () => {
    using db = new Database(":memory:");
    const box = noticeOutbox(db);
    const h = history();
    const scheduled = { ...h.source, scheduled: {} };
    await h.sample(start);
    expect(await box.codex.record(scheduled)).toEqual({ state: "baseline", recorded: 0 });
    await h.unavailable(at, "stale");
    expect(await box.codex.record(scheduled)).toEqual({ state: "unavailable", reason: "stale" });
    await h.sample(later, week, { plan: "pro" });
    expect(await box.codex.record(scheduled)).toEqual({ state: "baseline", recorded: 0 });
    expect(box.codex.since(0)).toEqual([]);
    await h.sample(later + minute, week, { plan: "pro", availableResetCredits: 12 });
    expect(await box.codex.record(scheduled)).toEqual({ state: "current", recorded: 1 });
    expect(box.codex.since(0)).toMatchObject([
      { change: { from: later, to: later + minute, resetCountChanged: true } },
    ]);
  });

  test("an inline deferred checkpoint is not re-sealed for the current owner", async () => {
    using db = new Database(":memory:");
    const box = noticeOutbox(db);
    const h = history();
    await h.sample(start);
    await box.codex.record(h.source);
    const storedRow = db.query<{ value: string }, [string]>(keptValue).get("codex-position");
    if (!storedRow) throw new Error("Expected a saved Codex position");
    const stored = JSON.parse(storedRow.value);
    db.run("UPDATE kept SET value = ? WHERE name = ?", [
      JSON.stringify({
        ...stored,
        deferred: [
          {
            changes: [
              {
                key: `codex:${start}:${at}`,
                from: start,
                to: at,
                planChanged: true,
                resetCountChanged: false,
                periods: [],
              },
            ],
            pages: [{ index: 0, offset: 1, prefix: "a".repeat(64), sealed: true }],
          },
        ],
      }),
      "codex-position",
    ]);
    const before = db.query<{ value: string }, [string]>(keptValue).get("codex-position");
    if (!before) throw new Error("Expected a rewritten Codex position");
    expect(await box.codex.record(h.source)).toEqual({
      state: "unavailable",
      reason: "storage",
    });
    expect(await box.codex.record({ ...h.source, owner: async () => "b".repeat(64) })).toEqual({
      state: "unavailable",
      reason: "storage",
    });
    expect(db.query<{ value: string }, [string]>(keptValue).get("codex-position")?.value).toBe(
      before.value
    );
    expect(
      db.query("SELECT name FROM kept WHERE name LIKE 'codex-deferred-batch:%'").all()
    ).toEqual([]);
  });

  test("rotating one deferred batch leaves sibling batch rows intact", async () => {
    using db = new Database(":memory:");
    const box = noticeOutbox(db);
    const h = history();
    const scheduled = { ...h.source, scheduled: { allowsPersonal: () => true } };
    const batchJson = (n: number) =>
      JSON.stringify({
        changes: [
          {
            key: `codex:${start}:${at + n * minute}`,
            from: start,
            to: at + n * minute,
            planChanged: false,
            resetCountChanged: true,
            periods: [],
          },
        ],
        pages: [{ index: 0, offset: 1, prefix: "a".repeat(64), sealed: true }],
      });
    await h.sample(start);
    await box.codex.record(scheduled);
    db.run(`INSERT INTO kept (name, value) VALUES ('codex-deferred-queue', ?)`, [
      JSON.stringify({ head: 0, tail: 3 }),
    ]);
    for (let i = 0; i < 3; i++) {
      db.run(`INSERT INTO kept (name, value) VALUES (?, ?)`, [
        `codex-deferred-batch:${i}`,
        batchJson(i),
      ]);
    }
    const stored = JSON.parse(
      db.query<{ value: string }, [string]>(keptValue).get("codex-position")?.value ?? "{}"
    );
    const held = db.query<{ value: string }, [string]>(keptValue).get("codex-weekly-position");
    const weekly = held ? JSON.parse(held.value) : null;
    const extra = weekly ? `:${weekly.page}:${weekly.offset}:${weekly.observedAt}` : "";
    const week = weekly?.end === undefined ? "" : `:${weekly.end}`;
    const weekPrefix = weekly?.prefix ? `:${weekly.prefix}` : "";
    const cursorTag = stored.prefix ? `:cursor:${stored.prefix}` : "";
    const seal = createHash("sha256")
      .update(
        `notice:${stored.position.page}:${stored.position.offset}:${stored.position.observedAt}:${owner}${extra}${week}${weekPrefix}${cursorTag}:deferred:0:3`
      )
      .digest("hex");
    db.run(`UPDATE kept SET value = ? WHERE name = ?`, [
      JSON.stringify({ ...stored, seal }),
      "codex-position",
    ]);
    const siblings = [1, 2].map(
      (i) =>
        db.query<{ value: string }, [string]>(keptValue).get(`codex-deferred-batch:${i}`)?.value
    );
    const touched = new Set<string>();
    const measured = new Proxy(db, {
      get(target, key) {
        const method = Reflect.get(target, key, target);
        if (typeof method !== "function") return method;
        return (...args: unknown[]) => {
          if (
            key === "run" &&
            typeof args[0] === "string" &&
            args[0].includes("codex-deferred-batch")
          ) {
            const params = args[1];
            const name = Array.isArray(params) ? params[0] : params;
            if (typeof name === "string") touched.add(name);
          }
          return Reflect.apply(method, target, args);
        };
      },
    });
    const proxyBox = noticeOutbox(measured);
    expect(
      await proxyBox.codex.record({
        ...scheduled,
        async read(index) {
          if (index === 0) return null;
          return h.source.read(index);
        },
      })
    ).toMatchObject({ state: "current", recorded: 0, pendingEvidence: true });
    expect(touched.has("codex-deferred-batch:1")).toBe(false);
    expect(touched.has("codex-deferred-batch:2")).toBe(false);
    for (const [offset, expected] of siblings.entries()) {
      if (!expected) throw new Error("Expected a sibling deferred batch fixture");
      expect(
        db.query<{ value: string }, [string]>(keptValue).get(`codex-deferred-batch:${offset + 1}`)
          ?.value
      ).toBe(expected);
    }
  });

  test("one new change costs the same writes and statements after a long history", async () => {
    async function run(prior: number) {
      using db = new Database(":memory:");
      let statements = 0;
      const measured = new Proxy(db, {
        get(target, key) {
          const method = Reflect.get(target, key, target);
          if (typeof method !== "function") return method;
          return (...args: unknown[]) => {
            if (key === "query" || key === "run" || key === "exec") statements++;
            return Reflect.apply(method, target, args);
          };
        },
      });
      const box = noticeOutbox(measured);
      const h = history();
      await h.sample(start);
      await box.codex.record(h.source);
      for (let i = 1; i <= prior; i++)
        await h.sample(start + i * minute, i % 2 ? replacement : week);
      statements = 0;
      expect(await box.codex.record(h.source)).toEqual({ state: "current", recorded: prior });
      const batchCalls = statements;
      const before = writes(db);
      await h.sample(start + (prior + 1) * minute, prior % 2 ? week : replacement);
      statements = 0;
      expect(await box.codex.record(h.source)).toEqual({ state: "current", recorded: 1 });
      expect(writes(db)).toBe(before + 3);
      expect(statements).toBeGreaterThan(0);
      expect(statements).toBe(batchCalls);
      return statements;
    }
    expect(await run(90)).toBe(await run(1));
  });
});
