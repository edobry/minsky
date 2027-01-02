import { expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import {
  buildCalibrationReport,
  calibrationRange,
  MAX_ROWS,
} from "../../packages/domain/src/capacity/calibration-job";
import {
  publishCalibration,
  publishProjection,
  type CalibrationBoundary,
} from "../../packages/domain/src/capacity/calibration-publication";
import { CODEX_SESSION_LOG_SOURCE } from "../../packages/domain/src/capacity/codex-source";
import { createPostgresCalibration } from "../../packages/domain/src/capacity/postgres-calibration";
import { createPostgresHistoryStore } from "../../packages/domain/src/capacity/postgres-history-store";
import { projectPromotions } from "../../packages/domain/src/capacity/promotion-projection";
import { promotionChangeSchema } from "../../packages/domain/src/capacity/promotions";
import { applyMigrationsGuarded } from "../../packages/domain/src/persistence/guarded-migrate";
import { bootstrapFreshPostgres } from "../../packages/domain/src/persistence/postgres-bootstrap";
import type { Journal } from "../../packages/domain/src/persistence/postgres-migration-operations";
import { THROWAWAY_CLUSTER_NAME } from "../../packages/domain/src/persistence/live-database";
import { MINSKY_MIGRATIONS } from "../../packages/domain/src/persistence/unmerged-migration-guard";
import { applyMigrations } from "../../services/reviewer/src/db/migrate";
import { reviewerSchema } from "../../services/reviewer/src/db/schema";
import {
  docker,
  newHandle,
  OWNER_LABEL,
  LABEL,
  removeThrowawayPostgres,
  startThrowawayPostgres,
} from "../../scripts/lib/throwaway-postgres";
const ROOT = resolve(import.meta.dir, "../..");
const folder = join(ROOT, MINSKY_MIGRATIONS.sourceDir);
const purpose = "capacity-calibration";
const image = "pgvector/pgvector:pg17";
const admin = "postgres";
const identity = "select system_identifier::text as id from pg_control_system()";
const runtime = [
  "minsky_cli",
  "minsky_mcp",
  "minsky_cockpit",
  "minsky_native_ops",
  "minsky_ops",
  "minsky_reviewer",
  "minsky_native_reviewer",
  "minsky_backup",
  "minsky_clients",
];
const NATIVE_OPS = "minsky_native_ops";
const writers = ["minsky_cli", "minsky_mcp", "minsky_cockpit", NATIVE_OPS] as const;
const calibrationWriters = [
  "public.capacity_store_calibration(jsonb)",
  "public.capacity_store_projection(jsonb,text)",
  "public.capacity_advance_cutoff(bigint)",
  "public.capacity_reserve_promotion(bigint,bigint)",
  "public.capacity_confirm_promotion(bigint,text)",
] as const;

// No configurable target. Verify the exact owned server, even on the loopback port.
async function verify(sql: postgres.Sql, id: string) {
  const inside = docker(["exec", id, "psql", "-XAt", "-U", admin, "-d", admin, "-c", identity]);
  const [row] = await sql.unsafe(identity);
  const [server] = await sql`select current_setting('cluster_name') as mark,
    current_setting('server_version_num')::int / 10000 as version`;
  if (
    !inside.ok ||
    !inside.stdout ||
    row?.id !== inside.stdout ||
    server?.mark !== THROWAWAY_CLUSTER_NAME ||
    server.version !== 17
  ) {
    throw new Error("invalid-calibration-fixture");
  }
}

function connect(port: number, database: string, username = admin) {
  return postgres({
    host: "127.0.0.1",
    port,
    database,
    username,
    password: username === admin ? undefined : "",
    ssl: false,
    max: 1,
    connect_timeout: 5,
    onnotice: () => {},
  });
}

async function isolated(check: (sql: postgres.Sql, port: number) => Promise<void>) {
  const handle = newHandle(purpose);
  const { id, port } = await startThrowawayPostgres(handle, purpose, admin, docker, { image });
  try {
    const mark = docker([
      "inspect",
      "--type",
      "container",
      "--format",
      `{{.Id}} {{.Name}} {{index .Config.Labels "${LABEL}"}} {{index .Config.Labels "${OWNER_LABEL}"}} {{.HostConfig.Memory}} {{.HostConfig.NanoCpus}}`,
      id,
    ]);
    const verified =
      mark.ok &&
      mark.stdout === `${id} /${handle.name} ${purpose} ${handle.owner} 1073741824 2000000000`;
    process.stdout.write(
      `Calibration fixture ${JSON.stringify({ id, name: handle.name, verified })}\n`
    );
    if (!verified) throw new Error("invalid-calibration-container");
    const owner = connect(port, admin);
    try {
      await verify(owner, id);
      for (const upgrade of [false, true]) {
        // The login script checks the database name. Retain the first database unchanged.
        if (upgrade) await owner`alter database minsky rename to checked_fresh`;
        await owner`create database minsky`;
        const sql = connect(port, "minsky");
        try {
          await verify(sql, id);
          await install(sql, upgrade);
          await check(sql, port);
        } finally {
          await sql.end({ timeout: 5 });
        }
      }
    } finally {
      await owner.end({ timeout: 5 });
    }
  } finally {
    removeThrowawayPostgres(handle);
    for (const filter of [
      `id=${id}`,
      `name=^/${handle.name}$`,
      `label=${OWNER_LABEL}=${handle.owner}`,
    ]) {
      const rest = docker(["container", "ls", "--all", "--quiet", "--filter", filter]);
      expect(rest.ok).toBe(true);
      expect(rest.stdout).toBe("");
    }
  }
}

async function assertPrivate(sql: postgres.Sql) {
  const readers = await sql`select rolname from pg_roles
    where rolname in ${sql(runtime)} and has_table_privilege(
      oid, 'public.capacity_calibration', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES')
    order by rolname`;
  expect(readers.map((row) => row.rolname)).toEqual([]);
  for (const role of writers) {
    const [lock] =
      await sql`select has_function_privilege(${role}, 'public.capacity_lock_quota()', 'EXECUTE') as ok`;
    expect(lock?.ok).toBe(true);
  }
  for (const role of runtime) {
    for (const routine of calibrationWriters) {
      const [row] = await sql`select has_function_privilege(${role}, ${routine}, 'EXECUTE') as ok`;
      expect(row?.ok).toBe(false);
    }
  }
  const [row] =
    await sql`select count(*)::int as n from public.capacity_calibration where singleton`;
  expect(row?.n).toBe(1);
}

async function install(sql: postgres.Sql, upgrade: boolean) {
  const journal: Journal = await Bun.file(join(folder, "meta/_journal.json")).json();
  const candidate = journal.entries.find((entry) => entry.tag === "0129_fancy_bedlam");
  if (!candidate) throw new Error("missing-calibration-migration");
  const logins = await Bun.file(join(ROOT, "deploy/minikube/logins.sql")).text();
  await sql`create extension if not exists vector`;
  const base = await bootstrapFreshPostgres(sql, folder, journal);
  if (!base) throw new Error("missing-calibration-bootstrap");
  await applyMigrations(drizzle(sql, { schema: reviewerSchema }));
  // Simulate both sequences. An installed cluster has broad grants on future tables
  // before this migration gets its first chance to close them.
  if (upgrade) {
    await sql.unsafe(logins).simple();
    await sql`set role minsky_migrate`;
  }
  const { applied } = await applyMigrationsGuarded(sql, {
    migrationsFolder: folder,
    tree: MINSKY_MIGRATIONS,
    target: purpose,
    say: () => {},
  });
  expect(applied).toContain(candidate.tag);
  if (upgrade) {
    await sql`reset role`;
    await assertPrivate(sql);
  }
  await sql.unsafe(logins).simple();
  await assertPrivate(sql);
}

const cutoff = Date.UTC(2026, 11, 20);
const observation = {
  provider: "openai",
  source: CODEX_SESSION_LOG_SOURCE,
  scope: "none",
  limitId: "codex",
  accountRef: "11111111-1111-4111-8111-111111111111",
  sessionRef: null,
  durationMinutes: 300,
  observedAt: cutoff - 2_000,
  receivedAt: cutoff,
  share: null,
  epoch: null,
  usedPercent: 10,
  resetAt: cutoff + 3_600_000,
} as const;
const promotionBinding = "0123456789abcdef";
const conflictingProjection = projectPromotions({
  events: new Map([
    [
      promotionBinding,
      [
        {
          seq: 1,
          appliedAt: cutoff - 2_000,
          change: promotionChangeSchema.parse({
            action: "record",
            record: {
              id: "fixture-promo",
              provider: "openai",
              plan: "fixture-plan",
              source: "operator-observed",
              observedAt: cutoff - 2_000,
              timezone: "UTC",
              start: { exact: cutoff - 2_000, notBefore: null, notAfter: null },
              endsAt: cutoff + 3_600_000,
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
          }),
        },
      ],
    ],
  ]),
  marks: [],
});

function pauseCommit(db: CalibrationBoundary) {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const boundary: CalibrationBoundary = {
    read: db.read.bind(db),
    async commit(decide) {
      entered.resolve();
      await release.promise;
      return db.commit(decide);
    },
  };
  return { boundary, entered: entered.promise, release: release.resolve };
}

async function macQuery(sql: postgres.Sql) {
  const { fromMs } = calibrationRange(cutoff);
  return sql`select subscription_id as "subscriptionId", provider, subscription_id as "accountRef",
      native_session_id as "sessionRef", source, limit_id as "limitId", scope,
      duration_minutes::float8 as "durationMinutes", used_percent as "usedPercent",
      observed_at_ms::float8 as "observedAt", received_at_ms::float8 as "receivedAt",
      reset_at_ms::float8 as "resetAt", epoch, share, plan_type as "planType"
    from public.capacity_quota_history where observed_at_ms between ${fromMs} and ${cutoff}
    limit ${MAX_ROWS + 1}`;
}

async function checkPublication(sql: postgres.Sql, port: number) {
  const db = createPostgresCalibration(sql);
  const token = () => db.read(async (view) => view.current);
  const projection = projectPromotions({ events: new Map(), marks: [] });
  const quota = createPostgresHistoryStore(drizzle(sql));
  expect(await token()).toEqual({ quotaRevision: 0, promotionRevision: 0, cutoffMs: 0 });
  expect(await publishCalibration(db, cutoff)).toBe("unavailable");
  await sql`select public.capacity_advance_cutoff(${cutoff})`;
  await sql`select public.capacity_reserve_promotion(0, 0)`;
  const pending = { token: await token(), projection };
  expect(await publishProjection(db, pending)).toBe("unavailable");
  await sql`select public.capacity_confirm_promotion(1, ${projection.checksum})`;
  expect(await publishProjection(db, pending)).toBe("published");
  expect(await publishCalibration(db, cutoff)).toBe("published");
  expect(await publishCalibration(db, cutoff)).toBe("unchanged");

  expect(await quota.appendQuota([observation])).toBe(1);
  const first = await token();
  expect(first).toEqual({ quotaRevision: 1, promotionRevision: 1, cutoffMs: cutoff });
  expect(await publishCalibration(db, cutoff)).toBe("unavailable");
  expect(await publishProjection(db, { token: first, projection })).toBe("published");
  expect(await publishProjection(db, { token: first, projection })).toBe("unchanged");
  expect(await quota.appendQuota([observation])).toBe(0);
  expect(await token()).toEqual(first);
  const native = connect(port, "minsky", NATIVE_OPS);
  try {
    const [who] = await native`select current_user as role`;
    expect(who?.role).toBe(NATIVE_OPS);
    expect(await createPostgresHistoryStore(drizzle(native)).appendQuota([observation])).toBe(0);
    await expect(
      native`update public.capacity_calibration set quota_revision = 0`
    ).rejects.toThrow();
    await expect(native`select public.capacity_store_calibration('{}'::jsonb)`).rejects.toThrow();
  } finally {
    await native.end({ timeout: 5 });
  }
  const reader = connect(port, "minsky", "minsky_mcp");
  try {
    await expect(reader`update public.capacity_calibration set cutoff_ms = 1`).rejects.toThrow();
    await expect(reader`select public.capacity_reserve_promotion(1, 0)`).rejects.toThrow();
  } finally {
    await reader.end({ timeout: 5 });
  }
  const oldWriter = connect(port, "minsky", "minsky_ops");
  try {
    await expect(
      oldWriter`select public.capacity_store_projection('{}'::jsonb, 'x')`
    ).rejects.toThrow();
  } finally {
    await oldWriter.end({ timeout: 5 });
  }

  const second = connect(port, "minsky");
  try {
    const other = createPostgresHistoryStore(drizzle(second));
    const delayed = {
      read: db.read,
      async commit(decide: Parameters<typeof db.commit>[0]) {
        expect(await other.appendQuota([{ ...observation, receivedAt: cutoff - 500 }])).toBe(0);
        return db.commit(decide);
      },
    };
    expect(await publishCalibration(delayed, cutoff)).toBe("stale");
    expect(await token()).toEqual({ ...first, quotaRevision: 2 });
    expect(await publishProjection(db, { token: first, projection })).toBe("stale");
    const [historical] = await sql`select latest #>> '{report,rows}' as rows
      from public.capacity_calibration`;
    expect(historical?.rows).toBe("0");
  } finally {
    await second.end({ timeout: 5 });
  }

  const planless = { ...observation, usedPercent: 12, planType: null };
  expect(await quota.appendQuota([planless])).toBe(1);
  const beforePlan = await token();
  expect(await quota.appendQuota([{ ...planless, planType: "plus" }])).toBe(0);
  expect((await token()).quotaRevision).toBe(beforePlan.quotaRevision + 1);

  const equalA = {
    ...observation,
    usedPercent: 13,
    observedAt: cutoff - 1_000,
    receivedAt: cutoff,
  };
  const equalB = {
    ...observation,
    usedPercent: 14,
    observedAt: cutoff - 1_000,
    receivedAt: cutoff - 100,
  };
  const missingReceipt = { ...observation, usedPercent: 15, receivedAt: null };
  const disputed = { ...observation, usedPercent: 16 };
  expect(await quota.appendQuota([equalA, equalB, missingReceipt, disputed])).toBe(4);

  const mac = connect(port, "minsky", "minsky_cli");
  try {
    const macRows = await macQuery(mac);
    expect(macRows.length).toBeGreaterThan(1);
  } finally {
    await mac.end({ timeout: 5 });
  }

  const updated = { token: await token(), projection };
  expect(await publishProjection(db, updated)).toBe("published");
  const expected = await db.read((view) =>
    buildCalibrationReport(view.batches, cutoff, { readProjection: async () => projection })
  );
  expect(expected.rows).toBeGreaterThan(1);
  expect(await publishCalibration(db, cutoff)).toBe("published");
  const [stored] =
    await sql`select latest->'report' = ${JSON.stringify(expected)}::text::jsonb as ok
    from public.capacity_calibration`;
  expect(stored?.ok).toBe(true);

  const isolatedReport = await db.read((view) =>
    buildCalibrationReport(view.batches, cutoff, {
      readProjection: async () => conflictingProjection,
    })
  );
  expect(isolatedReport.promotional).toEqual({
    status: "applied",
    isolated: expect.any(Number),
  });

  const [owner] = await sql`select subscription_id as id from public.capacity_quota_history
    where used_percent = 10 limit 1`;
  await sql`insert into public.capacity_accounts (provider, native_id)
    values ('openai', '22222222-2222-4222-8222-222222222222')`;
  const [moved] = await sql`insert into public.capacity_subscriptions (provider, account_id)
    select 'openai', id from public.capacity_accounts
    where native_id = '22222222-2222-4222-8222-222222222222'
    returning id`;
  const beforeMove = await token();
  await sql`update public.capacity_quota_history set subscription_id = ${moved?.id}
    where used_percent = 10`;
  expect((await token()).quotaRevision).toBe(beforeMove.quotaRevision + 1);
  expect(owner?.id).toBeDefined();
  expect(await publishCalibration(db, cutoff)).toBe("unavailable");

  const ready = { token: await token(), projection };
  expect(await publishProjection(db, ready)).toBe("published");
  const twin = connect(port, "minsky");
  try {
    const other = createPostgresCalibration(twin);
    const paused = pauseCommit(db);
    const firstPublish = publishCalibration(paused.boundary, cutoff);
    await paused.entered;
    const secondPublish = publishCalibration(other, cutoff);
    paused.release();
    const outcomes = await Promise.all([firstPublish, secondPublish]);
    expect(outcomes.sort()).toEqual(["published", "unchanged"]);
  } finally {
    await twin.end({ timeout: 5 });
  }

  expect(await quota.appendQuota([{ ...observation, usedPercent: 17 }])).toBe(1);
  const readyAfterRace = { token: await token(), projection };
  expect(await publishProjection(db, readyAfterRace)).toBe("published");
  const [kept] = await sql`select latest from public.capacity_calibration where singleton`;
  const failing: CalibrationBoundary = {
    read: db.read.bind(db),
    async commit() {
      throw new Error("aborted");
    },
  };
  await expect(publishCalibration(failing, cutoff)).rejects.toThrow("aborted");
  const [afterFail] = await sql`select latest from public.capacity_calibration where singleton`;
  expect(afterFail?.latest).toEqual(kept?.latest);
  expect(await publishCalibration(db, cutoff)).toBe("published");

  const beforeRollback = await token();
  const rollback = connect(port, "minsky");
  try {
    await rollback`begin`;
    await rollback`insert into public.capacity_quota_history (
      id, provider, account_ref, subscription_id, native_session_id, event_key,
      session_ref, source, limit_id, scope, duration_minutes, used_percent,
      observed_at_ms, received_at_ms, reset_at_ms, epoch, share, plan_type
    ) select 'rollback-row', provider, account_ref, subscription_id, native_session_id,
      'rollback-row', session_ref, source, limit_id, scope, duration_minutes, 18,
      observed_at_ms, received_at_ms, reset_at_ms, epoch, share, plan_type
      from public.capacity_quota_history where used_percent = 10 limit 1`;
    await rollback`rollback`;
  } finally {
    await rollback.end({ timeout: 5 });
  }
  expect(await token()).toEqual(beforeRollback);
  const [rolled] = await sql`select count(*)::int as n from public.capacity_quota_history
      where id = 'rollback-row'`;
  expect(rolled?.n).toBe(0);

  const nextCutoff = cutoff + 3_600_000;
  await sql`select public.capacity_advance_cutoff(${nextCutoff})`;
  expect(await publishCalibration(db, cutoff)).toBe("unavailable");
  expect(await publishProjection(db, { token: await token(), projection })).toBe("published");
  expect(await publishCalibration(db, nextCutoff)).toBe("published");
  const late = connect(port, "minsky");
  try {
    expect(await publishCalibration(createPostgresCalibration(late), cutoff)).toBe("unavailable");
  } finally {
    await late.end({ timeout: 5 });
  }
  await expect(sql`select public.capacity_advance_cutoff(${cutoff})`).rejects.toThrow();

  const pausedRestore = pauseCommit(db);
  const delayedRestore = publishCalibration(pausedRestore.boundary, nextCutoff);
  await pausedRestore.entered;
  await sql`update public.capacity_calibration set reserved_at_boot = '1970-01-01'::timestamptz where singleton`;
  pausedRestore.release();
  expect(await delayedRestore).toBe("stale");
  const afterRestore = await db.read(async (view) => view);
  expect(afterRestore.promotion.status).toBe("pending");
  expect(await publishCalibration(db, nextCutoff)).toBe("unavailable");

  const [promo] =
    await sql`select promotion_revision::int as n from public.capacity_calibration where singleton`;
  await sql`select public.capacity_reserve_promotion(${promo?.n ?? 0}, 0)`;
  await sql`select public.capacity_confirm_promotion(
    (select promotion_revision from public.capacity_calibration where singleton),
    ${projection.checksum})`;
  expect(conflictingProjection.checksum).not.toBe(projection.checksum);
  expect(
    await publishProjection(db, { token: await token(), projection: conflictingProjection })
  ).toBe("conflict");

  const [before] = await sql`select latest from public.capacity_calibration where singleton`;
  const staleToken = await token();
  const [rejected] = await sql`select public.capacity_store_calibration(${JSON.stringify({
    token: { ...staleToken, quotaRevision: 0 },
    checksum: projection.checksum,
    report: expected,
  })}::text::jsonb) as saved`;
  expect(rejected?.saved).toBe(false);
  const [after] = await sql`select latest from public.capacity_calibration where singleton`;
  expect(after?.latest).toEqual(before?.latest);

  const beforeDelete = await token();
  await sql`delete from public.capacity_quota_history`;
  expect((await token()).quotaRevision).toBeGreaterThan(beforeDelete.quotaRevision);
}

if (process.env.RUN_INTEGRATION_TESTS === "1" && process.env.RUN_TESTCONTAINER_TESTS === "1") {
  test("calibration protects fresh and upgraded inputs and only publishes current results", async () => {
    await isolated(checkPublication);
  }, 180_000);
}
