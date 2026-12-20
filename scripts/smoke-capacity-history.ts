#!/usr/bin/env bun
/** Run against a fresh disposable cluster's Unix socket, never the configured DB. */
import assert from "node:assert/strict";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { createPostgresHistoryStore } from "../packages/domain/src/capacity/postgres-history-store";
import {
  deriveAccountRef,
  ACCOUNT_REF_KEY_BYTES,
} from "../packages/domain/src/capacity/snapshot-cache";
import {
  deriveSessionRef,
  type QuotaObservation,
} from "../packages/domain/src/capacity/history-store";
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
  const ddl = await Bun.file(
    new URL(
      "../packages/domain/src/storage/migrations/pg/0122_capacity_history.sql",
      import.meta.url
    )
  ).text();
  await client.unsafe(ddl).simple();
  const db = drizzle(client);
  const store = createPostgresHistoryStore(db);
  const key = new Uint8Array(ACCOUNT_REF_KEY_BYTES);
  const row: QuotaObservation = {
    provider: "openai",
    accountRef: deriveAccountRef("openai", "test", key),
    sessionRef: deriveSessionRef("local", key),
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
  const other = { ...row, accountRef: deriveAccountRef("openai", "other", key) };
  const live = { receivedAt: 200, epoch: 1 };
  assert.equal(await store.appendQuota([row, { ...other, ...live }]), 2);
  assert.equal(await store.appendQuota([{ ...row, ...live }, other]), 0);
  const readings = await db.select().from(quotaHistory);
  assert.equal(readings.length, 2);
  for (const reading of readings) {
    const { id, ...fields } = reading;
    assert.equal(id.length, 64);
    assert.deepEqual(fields, { ...row, accountRef: reading.accountRef, ...live });
  }
  const claude: QuotaObservation = {
    ...row,
    provider: "anthropic",
    accountRef: deriveAccountRef("anthropic", "test", key),
    sessionRef: null,
    limitId: "claude",
    source: CLAUDE_USAGE_SOURCE,
    scope: "model:opus",
    usedPercent: null,
    share: 0.5,
  };
  assert.equal(await store.appendQuota([claude, { ...claude, scope: "model:fable" }]), 2);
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
    "Migration, overlap, independent series, partial consumption, rollback and retry passed"
  );
} finally {
  await client.end();
}
