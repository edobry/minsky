#!/usr/bin/env bun
/**
 * Run against a Postgres server this script creates in a throwaway Docker container and removes
 * again, never the configured DB. Takes no argument: there is no address to get wrong.
 */
import { importHistory } from "../packages/domain/src/capacity/history-import";
import { createCodexHistoryPreview } from "../packages/domain/src/capacity/history-preview";
import { Database } from "bun:sqlite";
import { SqliteSnapshotStore } from "../packages/domain/src/capacity/sqlite-snapshot-store";
import { adviseCapacity } from "../packages/domain/src/capacity/advice";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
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
import { codexEventToFrame } from "../packages/domain/src/capacity/codex-source";
import { prepareQuota } from "../packages/domain/src/capacity/history-store";
import { readingsFromFrame } from "../packages/domain/src/capacity/snapshot-cache";
import { buildCalibrationReport } from "../packages/domain/src/capacity/calibration-job";
import { buildConditionalReplayReport } from "../packages/domain/src/capacity/conditional-replay";
import { PLAN_TYPES } from "../packages/domain/src/capacity/plan-evidence";
import {
  docker,
  newHandle,
  preflight,
  removeThrowawayPostgres,
  startThrowawayPostgres,
} from "./lib/throwaway-postgres";

const PURPOSE = "smoke-capacity-history";
const USER = "smoke";
const SIGNALS = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 } as const;
const IDENTITY_QUERY = "select system_identifier::text as id from pg_control_system()";

/** The connected server must be the one inside the container this run created. */
async function assertServerIsDisposable(sql: postgres.Sql, containerId: string): Promise<void> {
  const inside = docker([
    "exec",
    containerId,
    "psql",
    "--username",
    USER,
    "--dbname",
    "postgres",
    "--no-psqlrc",
    "--tuples-only",
    "--no-align",
    "--command",
    IDENTITY_QUERY,
  ]);
  const [row] = await sql.unsafe(IDENTITY_QUERY);
  if (!inside.ok || !inside.stdout || row?.id !== inside.stdout) {
    throw new Error("Refusing: the connected server is not the one in this run's container");
  }
}

if (process.argv.length > 2) {
  throw new Error("This script takes no argument: it starts its own throwaway Postgres");
}
preflight(); // before anything exists that would need removing
const handle = newHandle(PURPOSE);
// A signal skips the `finally` below, so each one removes the container itself.
for (const [signal, code] of Object.entries(SIGNALS)) {
  process.on(signal, () => {
    try {
      removeThrowawayPostgres(handle);
    } finally {
      process.exit(code);
    }
  });
}
const server = await startThrowawayPostgres(handle, PURPOSE, USER);
const client = postgres({
  host: "127.0.0.1",
  port: server.port,
  database: "postgres",
  username: USER,
  max: 1,
});
try {
  await assertServerIsDisposable(client, server.id);
  await client`CREATE TEMP TABLE capacity_smoke_guard (id int)`;
  await client`SET search_path TO pg_temp`;
  for (const migration of [
    "0122_capacity_history",
    "0123_capacity_subscriptions",
    "0124_capacity_native_identity",
    "0125_capacity_plan_evidence",
    "0127_breezy_baron_zemo",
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
  const history = createCodexHistoryPreview();
  async function* source(session: string | null, count: number) {
    yield {
      kind: "line" as const,
      terminated: true,
      text: JSON.stringify({
        type: "session_meta",
        payload: { id: session, creator_account_id: conflict.accountRef, account_scoped: true },
      }),
    };
    for (let i = 0; i < count; i++)
      yield {
        kind: "line" as const,
        terminated: true,
        text: JSON.stringify({
          type: "event_msg",
          timestamp: new Date(Date.UTC(2026, 11, 1) + i).toISOString(),
          payload: {
            type: "token_count",
            rate_limits: { limit_id: "codex", primary: { window_minutes: 300, used_percent: 10 } },
          },
        }),
      };
  }
  await history.addFile("active", source(other.sessionRef, 1000));
  await history.addFile("archived", source(row.sessionRef, 1));
  assert.equal(history.report().acceptedEvents, 1001);
  assert.equal([...history.quotaRows()].at(-1)?.sessionRef, row.sessionRef);
  await assert.rejects(importHistory(history, [], store), conflictError);
  assert.equal((await db.select().from(quotaHistory)).length, 2);
  console.log("PASS late pre-bound session conflict leaves the first 1,000 quota rows uncommitted");
  const readings = await db.select().from(quotaHistory);
  assert.equal(readings.length, 2);
  for (const reading of readings) {
    const {
      id,
      subscriptionId,
      nativeSessionId,
      eventKey,
      accountRef,
      sessionRef,
      planType,
      ...fields
    } = reading;
    // Rows written without plan evidence read back as unknown, never as a default plan.
    assert.equal(planType, null);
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
  await planEvidenceSmoke();
  console.log(
    "Migration, conflicting attribution, overlap, independent series, live advice isolation, partial consumption, rollback and retry passed"
  );
} finally {
  try {
    await client.end();
  } finally {
    removeThrowawayPostgres(handle);
  }
}

/**
 * Plan evidence (mt#5623), proved on the disposable cluster only. Runs in its own schema so the
 * assertions above keep their empty-history premise, and rehearses the real upgrade: migrations
 * 0122-0124 first, a legacy row and a granted view, then 0125 and the 0127 widening (mt#5630).
 */
async function planEvidenceSmoke() {
  // Unique per invocation. CREATE (never IF NOT EXISTS) fails on a collision, and cleanup
  // below drops only what this invocation created: nothing pre-existing is ever dropped.
  const suffix = randomBytes(8).toString("hex");
  const schema = `capacity_plan_rehearsal_${suffix}`;
  const role = `capacity_plan_smoke_${suffix}`;
  const q = (text: string) => client.unsafe(text).simple();
  let createdSchema = false;
  let createdRole = false;
  try {
    await q(`CREATE SCHEMA ${schema}`);
    createdSchema = true;
    await q(`CREATE ROLE ${role} NOLOGIN`);
    createdRole = true;
    await q(`SET search_path TO ${schema}, pg_temp`);
    const apply = async (migration: string) => {
      const ddl = await Bun.file(
        new URL(`../packages/domain/src/storage/migrations/pg/${migration}.sql`, import.meta.url)
      ).text();
      await q(ddl.replaceAll('"public".', `"${schema}".`));
    };
    for (const m of ["0122_capacity_history", "0123_capacity_subscriptions"]) await apply(m);
    await apply("0124_capacity_native_identity");

    // Legacy history written before the column existed.
    const account = "52345678-5555-4555-8555-000000000000";
    const legacy: QuotaObservation = {
      provider: "openai",
      accountRef: account,
      sessionRef: null,
      source: CODEX_SESSION_LOG_SOURCE,
      limitId: "codex",
      scope: "none",
      durationMinutes: 300,
      usedPercent: 97,
      observedAt: Date.UTC(2026, 11, 1, 12, 0),
      receivedAt: null,
      resetAt: Date.UTC(2026, 11, 1, 17, 0),
      epoch: null,
      share: null,
    };
    const [legacyEvent] = prepareQuota([legacy]);
    assert(legacyEvent);
    const [acct] = await client`insert into capacity_accounts (provider, native_id)
      values ('openai', ${account}) returning id`;
    const [sub] = await client`insert into capacity_subscriptions (provider, account_id)
      values ('openai', ${acct?.id}) returning id`;
    await client`insert into capacity_quota_history (id, provider, subscription_id, event_key,
      source, limit_id, scope, duration_minutes, used_percent, observed_at_ms, reset_at_ms)
      values (${legacyEvent.id}, 'openai', ${sub?.id}, ${legacyEvent.id}, ${legacy.source},
      'codex', 'none', 300, 97, ${legacy.observedAt}, ${legacy.resetAt})`;
    await q(`GRANT SELECT ON capacity_resolved_quota_history TO ${role}`);
    const viewOid = () =>
      client`select 'capacity_resolved_quota_history'::regclass::oid::int as oid`.then(
        (r) => r[0]?.oid
      );
    const oidBefore = await viewOid();

    await apply("0125_capacity_plan_evidence");

    // Upgrade is additive: same rows, unknown plan, same view object and privileges.
    assert.equal(await viewOid(), oidBefore, "view must be replaced in place, not recreated");
    const [granted] = await client`select has_table_privilege(${role},
      'capacity_resolved_quota_history', 'select') as ok`;
    assert.equal(granted?.ok, true, "view grant survives the migration");
    const [viaView] = await client`select count(*)::int as n, count(plan_type)::int as plans
      from capacity_resolved_quota_history`;
    assert.deepEqual(viaView, { n: 1, plans: 0 });
    await assert.rejects(
      client`update capacity_quota_history set plan_type = 'not-a-plan'`,
      /capacity_quota_plan_type/
    );
    // 0127 widens the same constraint for the Claude names and leaves stored rows alone.
    const setUltra = () => client`update capacity_quota_history set plan_type = 'ultra'`;
    await assert.rejects(setUltra(), /capacity_quota_plan_type/);
    await apply("0127_breezy_baron_zemo");
    await setUltra();
    await client`update capacity_quota_history set plan_type = 'other'`;
    await client`update capacity_quota_history set plan_type = null`;
    await assert.rejects(
      client`update capacity_quota_history set plan_type = 'not-a-plan'`,
      /capacity_quota_plan_type/
    );

    const db = drizzle(client);
    const store = createPostgresHistoryStore(db);
    // Enrichment: an identical measurement that carries a plan fills it, once.
    const prolite = {
      ...legacy,
      receivedAt: legacy.observedAt + 1_000,
      planType: "prolite" as const,
    };
    assert.equal(await store.appendQuota([prolite]), 0);
    const planOf = async () =>
      (await client`select plan_type, received_at_ms::float8 as r from capacity_quota_history`)[0];
    assert.deepEqual(await planOf(), { plan_type: "prolite", r: prolite.receivedAt });
    assert.equal(await store.appendQuota([{ ...prolite, planType: "pro" as const }]), 0);
    assert.equal((await planOf())?.plan_type, "prolite", "a known plan is never replaced");
    assert.equal(await store.appendQuota([{ ...legacy, receivedAt: null }]), 0);
    assert.equal((await planOf())?.plan_type, "prolite", "unknown never erases a plan");

    // Sampler projection: a live Codex event with plan_type, converted exactly as `collectSample`
    // does, lands in Postgres with its plan and its legacy identity untouched.
    const at = Date.UTC(2026, 11, 1, 12, 5);
    const event = (used: number, plan: unknown, resets: number) => ({
      type: "event_msg",
      timestamp: new Date(at).toISOString(),
      payload: {
        type: "token_count",
        rate_limits: {
          limit_id: "codex",
          plan_type: plan,
          primary: { used_percent: used, window_minutes: 300, resets_at: resets },
        },
      },
    });
    const sample = (used: number, plan: unknown, resets: number, receivedAt: number) => {
      const frame = codexEventToFrame(event(used, plan, resets), {
        receivedAt,
        account: { kind: "bound", accountRef: account },
      });
      assert(frame.kind === "frame");
      const converted = readingsFromFrame(frame.frame, []);
      assert(converted.kind === "readings");
      return converted.readings.map(
        ({ accountRef, epoch: _epoch, ...r }): QuotaObservation => ({
          ...r,
          accountRef,
          sessionRef: null,
          epoch: null,
        })
      );
    };
    const sampled = sample(0, "pro", Math.floor((legacy.resetAt ?? 0) / 1000), at + 1_000);
    assert.equal(sampled[0]?.planType, "pro");
    assert.equal(await store.appendQuota(sampled), 1);
    assert.equal(
      await store.appendQuota(sample(1, "platinum-ultra", 1_790_000_000, at + 2_000)),
      1
    );
    const stored = await client`select used_percent, plan_type from capacity_quota_history
      order by observed_at_ms, used_percent desc`;
    assert.deepEqual(
      stored.map((r) => [r.used_percent, r.plan_type]),
      [
        [97, "prolite"],
        [1, null],
        [0, "pro"],
      ]
    );

    // Replay: prolite at 97% then pro at 0% under one unchanged reset never share a forecast.
    const cutoff = at + 60_000;
    const rows = client`select subscription_id as "subscriptionId", provider,
      subscription_id as "accountRef", native_session_id as "sessionRef", source,
      limit_id as "limitId", scope, duration_minutes::float8 as "durationMinutes",
      used_percent as "usedPercent", observed_at_ms::float8 as "observedAt",
      received_at_ms::float8 as "receivedAt", reset_at_ms::float8 as "resetAt", epoch, share,
      plan_type as "planType" from capacity_quota_history`;
    const batch = async function* () {
      yield await rows;
    };
    const report = await buildCalibrationReport(batch(), cutoff);
    const planned = report.groups.filter((g) => g.basis === "receipt").map((g) => g.planType);
    assert(planned.includes("prolite") && planned.includes("pro"), JSON.stringify(planned));
    const replayed = await buildConditionalReplayReport(batch(), cutoff);
    assert.equal(replayed.fromMs <= cutoff, true);
    const script = await Bun.file(new URL("./calibrate-capacity.ts", import.meta.url)).text();
    assert(script.includes('plan_type as "planType"'), "calibrate-capacity selects plan_type");
    assert(PLAN_TYPES.includes("prolite"));
  } finally {
    await q(`SET search_path TO pg_temp`);
    if (createdSchema) await q(`DROP SCHEMA ${schema} CASCADE`);
    if (createdRole) await q(`DROP ROLE ${role}`);
  }
  console.log(
    "PASS plan evidence: legacy upgrade, view grants, enrichment, sampler projection, replay"
  );
}
