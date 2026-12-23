/**
 * Tests for the SQLite snapshot store (mt#5510), run against an in-memory database.
 *
 * The merge rule lives in the upsert itself, so a writer holding stale readings
 * cannot replace newer ones no matter when it commits; retention and the
 * account / row caps bound growth.
 */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { CLAUDE_USAGE_SOURCE } from "./claude-source";
import { CODEX_SESSION_LOG_SOURCE } from "./codex-source";
import { HOUR, MINUTE, T0, WEEK_MINUTES } from "./fixtures";
import {
  CACHE_RETENTION_MS,
  EMPTY_ACCOUNT_STATE,
  MAX_ACCOUNTS_PER_PROVIDER,
  MAX_READINGS_PER_ACCOUNT,
  SnapshotCommitAborted,
  type CachedReading,
} from "./snapshot-cache";
import { SqliteSnapshotStore } from "./sqlite-snapshot-store";
import type { AccountRef } from "./types";

const ACCOUNT: AccountRef = { provider: "openai", accountRef: "oa_a" };
const NOW = T0 + HOUR;
/** Past retention for rows received at `T0 + MINUTE`. */
const ACCOUNT_EXPIRY = T0 + MINUTE + CACHE_RETENTION_MS + 1;
/** A lock wait this short cannot overrun the 100 ms minimum collection deadline. */
const MAX_BUSY_WAIT_MS = 25;

function row(overrides: Partial<CachedReading> = {}): CachedReading {
  return {
    ...ACCOUNT,
    limitId: "codex",
    scope: "none",
    durationMinutes: WEEK_MINUTES,
    source: CODEX_SESSION_LOG_SOURCE,
    usedPercent: 40,
    observedAt: T0,
    resetAt: T0 + 48 * HOUR,
    receivedAt: T0 + MINUTE,
    share: null,
    epoch: 0,
    ...overrides,
  };
}

const openStore = () => new SqliteSnapshotStore(new Database(":memory:"));

describe("SqliteSnapshotStore", () => {
  test("round-trips allowlisted rows and keeps windows and sources independent", () => {
    const store = openStore();
    const rows = [
      row(),
      row({ durationMinutes: 300, usedPercent: 12.5, resetAt: null }),
      row({ source: CLAUDE_USAGE_SOURCE, share: 0.5 }),
    ];
    expect(store.write(ACCOUNT, rows, NOW)).toHaveLength(3);
    expect(
      [...store.read(ACCOUNT, NOW)].sort((a, b) => a.durationMinutes - b.durationMinutes)
    ).toEqual(expect.arrayContaining(rows));
  });

  test("a stale writer committing last never replaces a newer reading", () => {
    const store = openStore();
    // Writer B observed later but commits first; writer A carries the older reading.
    store.write(ACCOUNT, [row({ observedAt: T0 + 2 * MINUTE, usedPercent: 70 })], NOW);
    store.write(ACCOUNT, [row({ observedAt: T0, usedPercent: 40 })], NOW);
    expect(store.read(ACCOUNT, NOW)).toEqual([
      row({ observedAt: T0 + 2 * MINUTE, usedPercent: 70 }),
    ]);
  });

  test("re-reading an unchanged value keeps the original receipt time", () => {
    const store = openStore();
    store.write(ACCOUNT, [row()], NOW);
    store.write(ACCOUNT, [row({ receivedAt: T0 + 30 * MINUTE })], NOW);
    expect(store.read(ACCOUNT, NOW)).toEqual([row()]);
  });

  test("a later epoch wins even with an older observation", () => {
    const store = openStore();
    store.write(ACCOUNT, [row({ observedAt: T0 + MINUTE })], NOW);
    store.write(ACCOUNT, [row({ epoch: 1, observedAt: T0, usedPercent: 1 })], NOW);
    expect(store.read(ACCOUNT, NOW)).toEqual([row({ epoch: 1, observedAt: T0, usedPercent: 1 })]);
  });

  test("reads only the requested account and provider", () => {
    const store = openStore();
    const other: AccountRef = { provider: "anthropic", accountRef: "oa_a" };
    store.write(ACCOUNT, [row()], NOW);
    expect(store.read(other, NOW)).toEqual([]);
    expect(store.read({ provider: "openai", accountRef: "oa_b" }, NOW)).toEqual([]);
  });

  test("refuses rows belonging to another account", () => {
    const store = openStore();
    expect(() => store.write(ACCOUNT, [row({ accountRef: "oa_b" })], NOW)).toThrow();
    expect(store.read({ provider: "openai", accountRef: "oa_b" }, NOW)).toEqual([]);
  });

  test("drops rows received outside the retention window", () => {
    const store = openStore();
    store.write(ACCOUNT, [row()], NOW);
    const later = T0 + MINUTE + CACHE_RETENTION_MS + 1;
    expect(store.read(ACCOUNT, later)).toEqual([]);
    store.write({ provider: "openai", accountRef: "oa_b" }, [], later);
    expect(store.rowCount()).toBe(0);
  });

  test("bounds rows per account, evicting the least recently observed", () => {
    const store = openStore();
    const rows = Array.from({ length: MAX_READINGS_PER_ACCOUNT + 3 }, (_, i) =>
      row({ limitId: `limit-${i}`, observedAt: T0 + i })
    );
    const kept = store.write(ACCOUNT, rows, NOW);
    expect(kept).toHaveLength(MAX_READINGS_PER_ACCOUNT);
    expect(kept.map((r) => r.limitId)).not.toContain("limit-0");
  });

  test("bounds accounts per provider, evicting the least recently received", () => {
    const store = openStore();
    for (let i = 0; i <= MAX_ACCOUNTS_PER_PROVIDER; i++) {
      const account: AccountRef = { provider: "openai", accountRef: `oa_${i}` };
      store.write(account, [row({ ...account, receivedAt: T0 + i })], NOW);
    }
    expect(store.read({ provider: "openai", accountRef: "oa_0" }, NOW)).toEqual([]);
    expect(store.read({ provider: "openai", accountRef: "oa_1" }, NOW)).toHaveLength(1);
    expect(store.rowCount()).toBe(MAX_ACCOUNTS_PER_PROVIDER);
  });

  test("stores no column outside the allowlist", () => {
    const db = new Database(":memory:");
    new SqliteSnapshotStore(db).write(ACCOUNT, [row()], NOW);
    const columns = db
      .query<{ name: string }, []>("SELECT name FROM pragma_table_info('capacity_reading')")
      .all()
      .map((c) => c.name)
      .sort();
    expect(columns).toEqual(
      [
        "account_ref",
        "duration_minutes",
        "epoch",
        "limit_id",
        "observed_at",
        // The one allowlisted addition (mt#5623): a closed set, re-validated on every read.
        "plan_type",
        "provider",
        "received_at",
        "reset_at",
        "scope",
        "share",
        "source",
        "used_percent",
      ].sort()
    );
  });
});

describe("SqliteSnapshotStore — account state and commit guard", () => {
  const answer = (receivedAt: number) => ({
    receivedAt,
    allowanceKeys: ['["codex","none",10080]'],
  });

  test("persists account state and merges it inside the write", () => {
    const store = openStore();
    expect(store.readState(ACCOUNT)).toEqual(EMPTY_ACCOUNT_STATE);
    const boundaries = { '["codex","none",10080]': [T0 - HOUR] };
    store.write(ACCOUNT, [row()], NOW, {
      state: { latestAnswer: answer(T0 + MINUTE), boundaries },
    });
    store.write(ACCOUNT, [row()], NOW, { state: { latestAnswer: answer(T0) } });
    expect(store.readState(ACCOUNT)).toEqual({ latestAnswer: answer(T0 + MINUTE), boundaries });
    expect(store.readState({ provider: "anthropic", accountRef: "oa_a" })).toEqual(
      EMPTY_ACCOUNT_STATE
    );
  });

  test("a refused commit leaves rows and state untouched", () => {
    const store = openStore();
    store.write(ACCOUNT, [row()], NOW);
    expect(() =>
      store.write(ACCOUNT, [row({ observedAt: T0 + MINUTE, usedPercent: 99 })], NOW, {
        state: { latestAnswer: answer(T0 + MINUTE) },
        beforeCommit: () => false,
      })
    ).toThrow(SnapshotCommitAborted);
    expect(store.read(ACCOUNT, NOW)).toEqual([row()]);
    expect(store.readState(ACCOUNT)).toEqual(EMPTY_ACCOUNT_STATE);
  });

  test("an unreadable stored state reads as empty", () => {
    const db = new Database(":memory:");
    const store = new SqliteSnapshotStore(db);
    store.write(ACCOUNT, [row()], NOW, { state: { latestAnswer: answer(T0) } });
    db.run("UPDATE capacity_account_state SET latest_answer = '{not json', boundaries = '[]'");
    expect(store.readState(ACCOUNT)).toEqual(EMPTY_ACCOUNT_STATE);
  });

  test("state for an evicted account is removed with its rows", () => {
    const db = new Database(":memory:");
    const store = new SqliteSnapshotStore(db);
    store.write(ACCOUNT, [row()], NOW, { state: { latestAnswer: answer(T0) } });
    store.write({ provider: "openai", accountRef: "oa_b" }, [], ACCOUNT_EXPIRY);
    expect(db.query("SELECT COUNT(*) AS n FROM capacity_account_state").get()).toEqual({ n: 0 });
  });

  test("waits only briefly for another writer's lock", () => {
    const db = new Database(":memory:");
    new SqliteSnapshotStore(db);
    const pragma = db.query<{ timeout: number }, []>("PRAGMA busy_timeout").get();
    expect(pragma?.timeout).toBeLessThanOrEqual(MAX_BUSY_WAIT_MS);
  });
});

describe("SqliteSnapshotStore — plan evidence (mt#5623)", () => {
  test("round-trips an allowlisted plan and leaves unknown plans absent", () => {
    const store = openStore();
    store.write(
      ACCOUNT,
      [row({ planType: "prolite" }), row({ durationMinutes: 300, resetAt: null })],
      NOW
    );
    const read = [...store.read(ACCOUNT, NOW)].sort(
      (a, b) => a.durationMinutes - b.durationMinutes
    );
    expect(read[0]?.planType).toBeUndefined();
    expect(read[1]?.planType).toBe("prolite");
  });

  test("a newer reading replaces the plan, including with unknown", () => {
    const store = openStore();
    store.write(ACCOUNT, [row({ planType: "prolite" })], NOW);
    store.write(ACCOUNT, [row({ planType: "pro", observedAt: T0 + MINUTE })], NOW);
    expect(store.read(ACCOUNT, NOW)[0]?.planType).toBe("pro");
    store.write(ACCOUNT, [row({ observedAt: T0 + 2 * MINUTE })], NOW);
    expect(store.read(ACCOUNT, NOW)[0]?.planType).toBeUndefined();
  });

  test("a stored value outside the allowlist reads as unknown", () => {
    const db = new Database(":memory:");
    const store = new SqliteSnapshotStore(db);
    store.write(ACCOUNT, [row({ planType: "pro" })], NOW);
    db.run("UPDATE capacity_reading SET plan_type = 'injected free text'");
    expect(store.read(ACCOUNT, NOW)[0]?.planType).toBeUndefined();
  });

  test("a cache created before the column existed is upgraded in place, rows intact", () => {
    const db = new Database(":memory:");
    db.run(`CREATE TABLE capacity_reading (
      provider TEXT NOT NULL CHECK (provider IN ('openai', 'anthropic')),
      account_ref TEXT NOT NULL, limit_id TEXT NOT NULL, scope TEXT NOT NULL,
      duration_minutes INTEGER NOT NULL, source TEXT NOT NULL, used_percent REAL,
      observed_at INTEGER NOT NULL, reset_at INTEGER, received_at INTEGER NOT NULL,
      share REAL, epoch INTEGER NOT NULL,
      PRIMARY KEY (provider, account_ref, limit_id, scope, duration_minutes, source)
    ) STRICT`);
    db.run(
      `INSERT INTO capacity_reading VALUES ('openai', 'oa_a', 'codex', 'none', ${WEEK_MINUTES},
        '${CODEX_SESSION_LOG_SOURCE}', 40, ${T0}, ${T0 + 48 * HOUR}, ${T0 + MINUTE}, NULL, 0)`
    );
    const store = new SqliteSnapshotStore(db);
    expect(store.read(ACCOUNT, NOW)).toEqual([row()]);
    store.write(ACCOUNT, [row({ planType: "pro", observedAt: T0 + MINUTE })], NOW);
    expect(store.read(ACCOUNT, NOW)[0]?.planType).toBe("pro");
    // Reopening an already upgraded file is a no-op.
    expect(() => new SqliteSnapshotStore(db)).not.toThrow();
  });
});

describe("SqliteSnapshotStore — same-measurement plan enrichment (mt#5623)", () => {
  test("a re-read of the same measurement fills a missing plan", () => {
    const store = openStore();
    store.write(ACCOUNT, [row()], NOW);
    store.write(ACCOUNT, [row({ planType: "pro" })], NOW);
    expect(store.read(ACCOUNT, NOW)[0]?.planType).toBe("pro");
  });

  test("enrichment never replaces a known plan, nor edits another field", () => {
    const store = openStore();
    store.write(ACCOUNT, [row({ planType: "plus" })], NOW);
    store.write(ACCOUNT, [row({ planType: "pro" })], NOW);
    expect(store.read(ACCOUNT, NOW)[0]?.planType).toBe("plus");
  });

  test("a different measurement at the same instant is not an enrichment", () => {
    const store = openStore();
    store.write(ACCOUNT, [row({ usedPercent: 40 })], NOW);
    store.write(ACCOUNT, [row({ usedPercent: 55, planType: "pro" })], NOW);
    const [stored] = store.read(ACCOUNT, NOW);
    expect(stored?.usedPercent).toBe(40);
    expect(stored?.planType).toBeUndefined();
  });

  test("an older reading cannot enrich a newer row", () => {
    const store = openStore();
    store.write(ACCOUNT, [row({ observedAt: T0 + MINUTE })], NOW);
    store.write(ACCOUNT, [row({ planType: "pro" })], NOW);
    expect(store.read(ACCOUNT, NOW)[0]?.planType).toBeUndefined();
  });
});

test("a full set of allowance keys survives an account state round trip", () => {
  const store = openStore();
  const allowanceKeys = Array.from({ length: 32 }, (_, i) =>
    JSON.stringify(["codex", "none", i + 1])
  );
  const latestAnswer = { receivedAt: T0, allowanceKeys };
  store.write(ACCOUNT, [row()], NOW, { state: { latestAnswer } });
  expect(store.readState(ACCOUNT).latestAnswer).toEqual(latestAnswer);
});
