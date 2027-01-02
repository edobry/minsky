/* eslint-disable custom/no-real-fs-in-tests -- the subject is the real private SQLite file, its
   owner-only permissions and its per-account isolation; an in-memory mock could show none. */
/**
 * Tests for the local promotion history store (mt#5692). Synthetic records only; each test uses
 * its own temporary private directory.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectPromotions, projectedIsolator } from "./promotion-projection";
import {
  createFilePromotionStore,
  PROMOTION_STORE_FILE_NAME,
  readPromotionEvents,
} from "./promotion-store";
import { foldPromotions, planPromotionChange, promotionChangeSchema } from "./promotions";

const A = "0123456789abcdef";
const B = "fedcba9876543210";
const NOW = Date.parse("2026-12-21T23:30:00Z");
const dirs: string[] = [];
const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "promotion-store-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const record = promotionChangeSchema.parse({
  action: "record",
  record: {
    id: "grant-1",
    provider: "anthropic",
    plan: null,
    source: "operator-observed",
    observedAt: NOW - 60_000,
    timezone: "America/New_York",
    start: { exact: null, notBefore: null, notAfter: NOW - 60_000 },
    endsAt: NOW + 86_400_000,
    terms: { kind: "reset-grant", count: 1, resetScope: null, models: null, surfaces: null },
  },
});

describe("file promotion store", () => {
  test("reads empty without creating anything", async () => {
    const dir = tempDir();
    const store = createFilePromotionStore(dir);
    expect(await store.events(A)).toEqual([]);
    expect((await store.everything()).events.size).toBe(0);
    expect(() => statSync(join(dir, PROMOTION_STORE_FILE_NAME))).toThrow();
  });

  test("appends per account in an owner-only file and never shows one account another's", async () => {
    const dir = tempDir();
    const store = createFilePromotionStore(dir);
    const applied = await store.apply(A, NOW, (events) => {
      const plan = planPromotionChange(foldPromotions(events), record, NOW);
      return { value: plan, change: plan.kind === "apply" ? plan.change : null };
    });
    expect(applied.kind).toBe("apply");
    expect(await store.events(A)).toEqual([{ seq: 1, appliedAt: NOW, change: record }]);
    expect(await store.events(B)).toEqual([]);
    expect(statSync(join(dir, PROMOTION_STORE_FILE_NAME)).mode & 0o077).toBe(0);
  });

  test("a decision that applies nothing writes nothing", async () => {
    const store = createFilePromotionStore(tempDir());
    await store.apply(A, NOW, () => ({ value: null, change: null }));
    expect(await store.events(A)).toEqual([]);
  });

  function boostFixture() {
    if (record.action !== "record") throw new Error("expected a record");
    const id = "boost-1";
    const boost = promotionChangeSchema.parse({
      action: "record",
      record: {
        ...record.record,
        id,
        terms: {
          kind: "usage-boost",
          maxFactor: 2,
          provenFactor: null,
          pools: null,
          models: null,
          surfaces: null,
          peakExceptions: "unknown",
          meterBasis: "unknown",
        },
      },
    });
    const withdraw = promotionChangeSchema.parse({ action: "withdraw", id });
    const mark = {
      recordId: id,
      provider: "anthropic",
      limitId: "claude",
      scope: "all",
      durationMinutes: 10_080,
      observedAt: NOW,
    };
    return { boost, withdraw, mark };
  }

  test("marks are idempotent and released with the whole history", async () => {
    const store = createFilePromotionStore(tempDir());
    const { boost, mark } = boostFixture();
    // A sampler mark refers to the boost already recorded for this account.
    await store.apply(A, NOW, () => ({ value: null, change: boost }));
    expect(await store.mark(A, [mark, mark])).toBe(1);
    expect(await store.mark(A, [mark])).toBe(0);
    expect((await store.everything()).marks).toEqual([{ ...mark, binding: A }]);
  });

  test("rejects a withdrawal without a prior offer during grouped read", async () => {
    const store = createFilePromotionStore(tempDir());
    const { withdraw } = boostFixture();
    await store.apply(A, NOW, () => ({ value: null, change: withdraw }));

    await expect(store.everything()).rejects.toThrow("invalid promotion history");
  });

  test.each([
    { recordId: "unrecorded" },
    { provider: "openai" },
    { scope: "unrecognized" },
    { durationMinutes: 0 },
  ])("rejects an inconsistent or malformed mark during grouped read: %j", async (damage) => {
    const store = createFilePromotionStore(tempDir());
    const { boost, mark } = boostFixture();
    await store.apply(A, NOW, () => ({ value: null, change: boost }));
    await store.mark(A, [{ ...mark, ...damage }]);

    await expect(store.everything()).rejects.toThrow();
  });

  test("a boost recorded on a different account cannot validate a mark", async () => {
    const store = createFilePromotionStore(tempDir());
    const { boost, mark } = boostFixture();
    await store.apply(B, NOW, () => ({ value: null, change: boost }));
    await store.mark(A, [mark]);

    await expect(store.everything()).rejects.toThrow("invalid promotion mark");
  });

  test("calibration reads each binding in sequence order alongside its own marks", async () => {
    const store = createFilePromotionStore(tempDir());
    const { boost, withdraw, mark } = boostFixture();
    await store.apply(B, NOW, () => ({ value: null, change: boost }));
    await store.apply(A, NOW, () => ({ value: null, change: boost }));
    await store.apply(B, NOW + 1, () => ({ value: null, change: withdraw }));
    await store.mark(A, [mark]);
    const { events, marks } = await store.everything();
    const first = { seq: 1, appliedAt: NOW, change: boost };
    expect([...events]).toEqual([
      [A, [first]],
      [B, [first, { seq: 2, appliedAt: NOW + 1, change: withdraw }]],
    ]);
    expect(marks).toEqual([{ binding: A, ...mark }]);
    const isolate = projectedIsolator(projectPromotions({ events, marks }));
    expect(isolate(mark)).toBe(true);
    expect(isolate({ ...mark, observedAt: NOW + 1 })).toBe(false);
  });

  test.each([
    "UPDATE promotion_events_v1 SET seq = 2",
    "UPDATE promotion_events_v1 SET binding = 'invalid'",
    "UPDATE promotion_events_v1 SET applied_at = -1",
    "DROP TABLE promotion_marks_v1",
    "DROP TABLE promotion_events_v1",
  ])("rejects damaged history during calibration: %s", async (damage) => {
    const dir = tempDir();
    const store = createFilePromotionStore(dir);
    await store.apply(A, NOW, () => ({ value: null, change: record }));
    const db = new Database(join(dir, PROMOTION_STORE_FILE_NAME));
    try {
      db.exec(damage);
    } finally {
      db.close(false);
    }
    await expect(store.everything()).rejects.toThrow();
  });

  test("a hand-edited row with free text fails the read instead of being trusted", async () => {
    const dir = tempDir();
    const store = createFilePromotionStore(dir);
    await store.apply(A, NOW, () => ({ value: null, change: record }));
    const db = new Database(join(dir, PROMOTION_STORE_FILE_NAME));
    if (record.action !== "record") throw new Error("expected a record change");
    const tampered = { ...record, record: { ...record.record, note: "popup text" } };
    db.query("UPDATE promotion_events_v1 SET change = ?").run(JSON.stringify(tampered));
    db.close(false);
    await expect(store.events(A)).rejects.toThrow();
  });

  test("a fresh reader fetches only the latest confirmed meter terms and reuses their index through expiry", async () => {
    const dir = tempDir();
    const store = createFilePromotionStore(dir);
    if (record.action !== "record") throw new Error("missing example");
    const endsAt = NOW + 1_000;
    const boost = (maxFactor: number) =>
      promotionChangeSchema.parse({
        action: "record",
        record: {
          ...record.record,
          id: "discount",
          endsAt,
          terms: {
            kind: "usage-boost",
            maxFactor,
            provenFactor: maxFactor,
            pools: ["all"],
            models: ["opus"],
            surfaces: ["cli"],
            peakExceptions: "none",
            meterBasis: "includes-boost",
          },
        },
      });
    const shown = promotionChangeSchema.parse({
      action: "confirm",
      id: "discount",
      confirmedAt: NOW,
      availability: "shown",
    });
    for (const change of [record, boost(2), shown, boost(3), shown])
      await store.apply(A, NOW, () => ({ value: null, change }));
    let cache: string | undefined;
    let builds = 0;
    const read = async (now: number, binding = A) =>
      (
        await readPromotionEvents(dir, binding, {
          now,
          load: () => cache,
          save(value: string) {
            builds++;
            cache = value;
          },
        })
      ).map((event) => event.seq);
    expect(await read(NOW)).toEqual([4, 5]);
    expect(await read(NOW + 10)).toEqual([4, 5]);
    // An expired discount still explains earlier samples.
    expect(await read(endsAt)).toEqual([4, 5]);
    expect(builds).toBe(1);
    expect(cache).not.toContain("discount");
    cache = "broken hint";
    expect(await read(NOW + 5)).toEqual([4, 5]);
    expect(builds).toBe(2);
    if (!cache) throw new Error("missing saved cursor");
    const cursor = JSON.parse(cache);
    expect(cursor.rows).toEqual([4, 5]);
    for (const rows of [[4, 99], [4], [], [2, 3], [4, 4], [5, 4]]) {
      cache = JSON.stringify({ ...cursor, rows });
      const prior = builds;
      expect(await read(NOW + 5)).toEqual([4, 5]);
      expect(builds).toBe(prior + 1);
      expect(JSON.parse(cache).rows).toEqual([4, 5]);
    }
    expect(await read(NOW, B)).toEqual([]);
    expect(await readPromotionEvents(dir, A)).toHaveLength(5);
    await store.apply(A, endsAt + 20, () => ({
      value: null,
      change: { action: "withdraw", id: "discount" },
    }));
    expect(await read(endsAt + 19)).toEqual([4, 5]);
    expect(await read(endsAt + 20)).toEqual([]);
    expect(await read(NOW)).toEqual([4, 5]);
    // Losing the confirmation from the log must not replace a good hint with an
    // apparent withdrawal. Leave the later sequence number in the source.
    const priorHint = cache;
    const priorBuilds = builds;
    {
      using broken = new Database(join(dir, PROMOTION_STORE_FILE_NAME));
      broken.query("DELETE FROM promotion_events_v1 WHERE binding = ? AND seq = 5").run(A);
    }
    await expect(read(NOW)).rejects.toThrow("invalid promotion sequence");
    await expect(read(NOW + 10)).rejects.toThrow("invalid promotion sequence");
    expect(cache).toBe(priorHint);
    expect(builds).toBe(priorBuilds);
    {
      using repaired = new Database(join(dir, PROMOTION_STORE_FILE_NAME));
      repaired
        .query("INSERT INTO promotion_events_v1 (binding,seq,applied_at,change) VALUES (?,5,?,?)")
        .run(A, NOW, JSON.stringify(shown));
    }
    expect(await read(NOW)).toEqual([4, 5]);
    // A malformed older row at an unchanged sequence must invalidate the index, too.
    using db = new Database(join(dir, PROMOTION_STORE_FILE_NAME));
    db.query("UPDATE promotion_events_v1 SET change = ? WHERE seq = 1").run("invalid");
    await expect(read(NOW)).rejects.toThrow();
  });

  test("an unchanged history drops only the pairs that left the weekly lookback", async () => {
    const dir = tempDir();
    const store = createFilePromotionStore(dir);
    await store.apply(A, NOW, () => ({ value: null, change: record }));
    if (record.action !== "record") throw new Error("missing example");
    const endsAt = NOW + 1_000;
    const lastSample = endsAt + 7 * 86_400_000;
    const pairs = Array.from({ length: 499 }, (_, i) => {
      const id = `offer-${i}`;
      return [
        {
          action: "record",
          record: {
            ...record.record,
            id,
            endsAt: i === 0 ? endsAt : endsAt + 500,
            terms: {
              kind: "usage-boost",
              maxFactor: 2,
              provenFactor: 2,
              pools: ["all"],
              models: ["opus"],
              surfaces: ["cli"],
              peakExceptions: "none",
              meterBasis: "includes-boost",
            },
          },
        },
        { action: "confirm", id, confirmedAt: NOW, availability: "shown" },
      ];
    }).flat();
    {
      using db = new Database(join(dir, PROMOTION_STORE_FILE_NAME));
      db.query(
        `INSERT INTO promotion_events_v1 (binding, seq, applied_at, change)
          SELECT ?, key + 2, ?, value FROM json_each(?)`
      ).run(A, NOW, JSON.stringify(pairs));
    }
    let cache: string | undefined;
    let builds = 0;
    const read = async (now: number) =>
      (
        await readPromotionEvents(dir, A, {
          now,
          load: () => cache,
          save(value) {
            builds++;
            cache = value;
          },
        })
      ).map((event) => event.seq);
    const all = pairs.map((_, i) => i + 2);
    expect(await read(NOW)).toEqual(all);
    expect(await read(lastSample - 1)).toEqual(all);
    expect(builds).toBe(1);
    expect(await read(lastSample)).toEqual(all.slice(2));
    expect(await read(lastSample + 1)).toEqual(all.slice(2));
    expect(builds).toBe(2);
    expect(await read(lastSample + 500)).toEqual([]);
    expect(await read(lastSample + 501)).toEqual([]);
    expect(builds).toBe(3);
    expect(await read(NOW)).toEqual(all);
  });

  test("rejects an invalid binding and a symlinked file", async () => {
    const dir = tempDir();
    const store = createFilePromotionStore(dir);
    await expect(store.events("not-a-binding")).rejects.toThrow(/binding/);
    const other = tempDir();
    writeFileSync(join(other, "target"), "");
    symlinkSync(join(other, "target"), join(dir, PROMOTION_STORE_FILE_NAME));
    await expect(store.events(A)).rejects.toThrow();
    await expect(store.apply(A, NOW, () => ({ value: null, change: record }))).rejects.toThrow();
  });
});
