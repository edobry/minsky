#!/usr/bin/env bun
/** Run against a fresh disposable cluster's Unix socket, never the configured DB. */
import { Database } from "bun:sqlite";
import { SqliteSnapshotStore } from "../packages/domain/src/capacity/sqlite-snapshot-store";
import { adviseCapacity } from "../packages/domain/src/capacity/advice";
import assert from "node:assert/strict";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { createPostgresHistoryStore } from "../packages/domain/src/capacity/postgres-history-store";
import { toCapacityState } from "../packages/domain/src/capacity/snapshot-cache";
import { type QuotaObservation } from "../packages/domain/src/capacity/history-store";
import { CLAUDE_USAGE_SOURCE } from "../packages/domain/src/capacity/claude-source";
import { CODEX_SESSION_LOG_SOURCE } from "../packages/domain/src/capacity/codex-source";
import {
  quotaHistory,
  claudeConsumption,
} from "../packages/domain/src/storage/schemas/capacity-history-schema";

const socket = process.argv[2];
if (!socket?.startsWith("/")) throw new Error("Pass disposable Postgres socket directory");
const client = postgres({ host: socket, database: "postgres", max: 1, port: 5432 });
try {
  await client`CREATE TEMP TABLE capacity_smoke_guard (id int)`;
  await client`SET search_path TO pg_temp`;
  for (const migration of [
    "0122_capacity_history",
    "0123_capacity_subscriptions",
    "0124_capacity_native_identity",
  ]) {
    const ddl = await Bun.file(
      new URL(`../packages/domain/src/storage/migrations/pg/${migration}.sql`, import.meta.url)
    ).text();
    await client.unsafe(ddl.replaceAll('"public".', '"pg_temp".')).simple();
  }
  const db = drizzle(client);
  const store = createPostgresHistoryStore(db);
  const account = "12345678-1111-4111-8111-000000000000";
  const row: QuotaObservation = {
    provider: "openai",
    accountRef: account,
    sessionRef: "32345678-3333-4333-8333-000000000000",
    source: CODEX_SESSION_LOG_SOURCE,
    limitId: "codex",
    scope: "none",
    durationMinutes: 300,
    usedPercent: 0,
    observedAt: 100,
    receivedAt: null,
    resetAt: null,
    epoch: null,
    share: null,
  };
  const conflict = { ...row, accountRef: "22345678-2222-4222-8222-000000000000" };
  const other = { ...conflict, sessionRef: "42345678-4444-4444-8444-000000000000" };
  const conflictError = /Conflicting quota attribution/;
  await assert.rejects(store.appendQuota([row, conflict]), conflictError);
  await assert.rejects(
    store.appendQuota([...Array<QuotaObservation>(1000).fill(row), conflict]),
    conflictError
  );
  assert.deepEqual(await db.select().from(quotaHistory), []);
  const live = { receivedAt: 200, epoch: null };
  assert.equal(await store.appendQuota([row, { ...other, ...live }]), 2);
  assert.equal(await store.appendQuota([{ ...row, ...live }, other]), 0);
  await assert.rejects(store.appendQuota([{ ...conflict, receivedAt: 150 }]), conflictError);
  await assert.rejects(store.appendQuota([{ ...conflict, observedAt: 500 }]), conflictError);
  const readings = await db.select().from(quotaHistory);
  assert.equal(readings.length, 2);
  for (const reading of readings) {
    const { id, subscriptionId, nativeSessionId, eventKey, accountRef, sessionRef, ...fields } =
      reading;
    assert.equal(eventKey, id);
    assert.equal(accountRef, null);
    assert.equal(sessionRef, null);
    const [owner] =
      await client`select a.native_id from capacity_accounts a join capacity_subscriptions s on s.account_id=a.id where s.id=${subscriptionId}`;
    assert(owner);
    const actual = { ...fields, accountRef: owner.native_id, sessionRef: nativeSessionId };
    assert.equal(id.length, 64);
    assert.deepEqual(actual, { ...(actual.accountRef === row.accountRef ? row : other), ...live });
  }
  const claude: QuotaObservation = {
    ...row,
    provider: "anthropic",
    accountRef: account,
    sessionRef: null,
    limitId: "claude",
    source: CLAUDE_USAGE_SOURCE,
    scope: "model:opus",
    usedPercent: null,
    share: 0.5,
  };
  assert.equal(await store.appendQuota([claude, { ...claude, scope: "model:fable" }]), 2);
  const sqlite = new Database(":memory:");
  try {
    const cache = new SqliteSnapshotStore(sqlite);
    const now = 300;
    const account = { provider: row.provider, accountRef: row.accountRef };
    const seed = { ...row, resetAt: 10_000, receivedAt: 200, epoch: 0 };
    cache.write(account, [seed], now);
    const assess = () =>
      adviseCapacity(toCapacityState(cache.read(account, now)), {
        account,
        authorizedAccounts: [account],
        model: { kind: "unknown" },
        demand: [
          {
            limitId: row.limitId,
            scope: row.scope,
            durationMinutes: row.durationMinutes,
            percentPoints: 10,
          },
        ],
        horizons: { [row.source]: 90_000 },
        assessedAt: now,
      });
    const before = assess();
    assert(before.kind === "advice");
    assert.equal(before.action.kind, "proceed");
    const exhausted = { ...row, resetAt: seed.resetAt, observedAt: 250, usedPercent: 100 };
    assert.equal(await store.appendQuota([exhausted]), 1);
    assert.deepEqual(assess(), before);
    // Positive control: the same measurement in SQLite changes the advice.
    cache.write(account, [{ ...exhausted, receivedAt: now, epoch: 0 }], now);
    const after = assess();
    assert(after.kind === "advice");
    assert.equal(after.action.kind, "wait-for-reset");
  } finally {
    sqlite.close();
  }
  const slice = { at: 100, tokens: 1, cost: 0.0000001, costComplete: false, tokensComplete: true };
  assert.equal(await store.appendConsumption([slice, slice]), 1);
  assert.equal(await store.appendConsumption([slice]), 0);
  const stored = await db.select().from(claudeConsumption);
  assert.deepEqual(stored, [{ ...slice, id: stored[0]?.id }]);
  await client`ALTER TABLE capacity_claude_consumption ADD CHECK (tokens < 2)`;
  const bulk = Array.from({ length: 3000 }, (_, at) => ({ ...slice, at }));
  await assert.rejects(store.appendConsumption([...bulk, { ...slice, tokens: 2 }]));
  assert.equal((await db.select().from(claudeConsumption)).length, 1);
  assert.equal(await store.appendConsumption(bulk), 2999);
  console.log(
    "Migration, conflicting attribution, overlap, independent series, live advice isolation, partial consumption, rollback and retry passed"
  );
} finally {
  await client.end();
}
