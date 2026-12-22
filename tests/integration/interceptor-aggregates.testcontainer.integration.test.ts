/**
 * The interceptor figures from one read of `guard_events`, on a real Postgres
 * (mt#5955): the same figures as the three queries they replace, a third of the
 * pages, and no read at all while nothing asks.
 *
 * Gate: RUN_INTEGRATION_TESTS=1 and RUN_TESTCONTAINER_TESTS=1. The database is a
 * throwaway container. INTERCEPTOR_TEST_EVENTS sets the number of events; the
 * task was measured with 2,000,000:
 *
 *   RUN_INTEGRATION_TESTS=1 RUN_TESTCONTAINER_TESTS=1 INTERCEPTOR_TEST_EVENTS=2000000 \
 *     bun test --preload ./tests/setup.ts --timeout=600000 \
 *       tests/integration/interceptor-aggregates.testcontainer.integration.test.ts
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import {
  CATALOG_WINDOW_DAYS,
  fetchFireLogDecisionCounts,
  fetchFireLogDurations,
  fetchFireLogWindow,
  type FireLogOverrideRow,
  type FireLogWindowFigures,
} from "../../packages/domain/src/guard-events/aggregates";
import { rebuildFireLogLifetimeRollup } from "../../packages/domain/src/guard-events/fire-log-rollup";
import {
  docker,
  IMAGE,
  newHandle,
  removeThrowawayPostgres,
  startThrowawayPostgres,
  type Docker,
} from "../../scripts/lib/throwaway-postgres";
import {
  fetchGuardDetail,
  OnDemandSnapshot,
  refreshInterceptorAggregates,
} from "../../src/cockpit/interceptor-aggregates-cache";

const EVENTS = Number(process.env.INTERCEPTOR_TEST_EVENTS ?? 50_000);
const DAY_MS = 24 * 60 * 60 * 1000;
/** The events cover 26 days, so about 27% of them are in the window, as in production. */
const HISTORY_DAYS = 26;

/** The columns and indexes of `guard_events` and its lifetime table that matter here. */
const DDL = `
  create table guard_events (
    id uuid primary key default gen_random_uuid(),
    stream text not null,
    family text not null,
    guard_name text,
    session_id text,
    project_id uuid,
    occurred_at timestamp with time zone,
    decision text,
    event text,
    duration_ms integer,
    payload jsonb not null,
    dedupe_key text not null,
    source_path text,
    ingested_at timestamp with time zone not null default now()
  );
  create table guard_event_fire_log_rollup (
    guard_name text primary key,
    total_fires integer default 0 not null,
    first_fire_at timestamp with time zone,
    last_fire_at timestamp with time zone,
    updated_at timestamp with time zone default now() not null
  );
`;
const INDEXES = `
  create index on guard_events (guard_name, occurred_at);
  create index on guard_events (stream, occurred_at);
  vacuum analyze guard_events;
`;

/**
 * Guards of very different sizes, long-tailed durations, and the odd cases: other
 * streams, no guard, no decision, an unknown decision, no duration, no time, and
 * late events, which arrive long after they happened.
 */
const SEED = `
  insert into guard_events
    (stream, family, guard_name, occurred_at, decision, duration_ms, payload, dedupe_key)
  select
    case when i % 40 = 0 then 'guard-health' else 'fire-log' end,
    'fire-log',
    case when i % 997 = 0 then null else guard end,
    case
      when i % 1009 = 0 then null
      when i % 97 = 0 then now() - random() * interval '${HISTORY_DAYS} days'
      else now() - (1 - i::float8 / $1) * interval '${HISTORY_DAYS} days'
    end,
    (array['allow','allow','allow','allow','allow','allow','warn','deny','ask',null])[1 + i % 10],
    case
      when i % 13 = 0 then null
      when i % 50021 = 0 then 240021
      else floor(-ln(1 - random()) * 25)::int
    end,
    jsonb_build_object('guardName', guard, 'sessionId', md5(i::text), 'cwd', repeat('d', 180))
      || case i % 401
           when 0 then '{"overrideEnvVar": "MINSKY_SKIP_A"}'::jsonb
           when 1 then '{"overrideEnvVar": "MINSKY_SKIP_B"}'::jsonb
           when 2 then '{"overrideEnvVar": null}'::jsonb
           else '{}'::jsonb
         end,
    md5('key' || i)
  from (
    select i, 'guard-' || floor(power(random(), 3) * 140) as guard
    from generate_series(1, $1::int) as i
  ) as events
`;

/** The three queries as they were before mt#5955. Two of them still serve single guards. */
async function formerFigures(db: PostgresJsDatabase, since: Date): Promise<FireLogWindowFigures> {
  const decisionCounts = await fetchFireLogDecisionCounts(db, since);
  const durations = await fetchFireLogDurations(db, since);
  const overrides = await db.execute(sql`
    select guard_name as "guardName", payload->>'overrideEnvVar' as "overrideEnvVar",
           count(*)::int as fires
    from guard_events
    where stream = 'fire-log' and guard_name is not null
      and occurred_at >= ${since.toISOString()}
      and payload->>'overrideEnvVar' is not null
    group by 1, 2`);
  return {
    decisionCounts,
    durations,
    overrides: [...overrides] as unknown as FireLogOverrideRow[],
  };
}

/**
 * Neither side promises an order. The two divisions, average and percentile, may
 * be rounded differently in the last of a double's 16 digits, so they are
 * compared to a billionth of a millisecond; everything else must be equal.
 */
function comparable(figures: FireLogWindowFigures): FireLogWindowFigures {
  const rounded = (ms: number | null) => (ms === null ? null : Number(ms.toFixed(9)));
  const sorted = <T>(rows: T[]) =>
    [...rows].sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
  return {
    decisionCounts: sorted(figures.decisionCounts),
    durations: figures.durations
      .map((row) => ({ ...row, avgMs: rounded(row.avgMs), p95Ms: rounded(row.p95Ms) }))
      .sort((a, b) => (a.guardName < b.guardName ? -1 : 1)),
    overrides: sorted(figures.overrides),
  };
}

const fires = (figures: FireLogWindowFigures) =>
  figures.decisionCounts.reduce((sum, row) => sum + row.fires, 0);

if (process.env.RUN_INTEGRATION_TESTS === "1" && process.env.RUN_TESTCONTAINER_TESTS === "1") {
  describe("interceptor figures on a real Postgres", () => {
    const purpose = "interceptor-aggregates";
    const handle = newHandle(purpose);
    let client: postgres.Sql;
    let db: PostgresJsDatabase;
    let since: Date;

    beforeAll(async () => {
      // The helper never pulls, and a CI machine starts without the image.
      if (process.env.CI) docker(["pull", IMAGE]);
      // The data directory is in memory, so two million events need more than the usual 1g.
      const roomy: Docker = (args) => docker(args.map((arg) => (arg === "1g" ? "4g" : arg)));
      const run = EVENTS > 200_000 ? roomy : docker;
      const { port } = await startThrowawayPostgres(handle, purpose, "postgres", run);
      // One connection, so that its counters are complete before they are read.
      client = postgres(`postgresql://postgres@127.0.0.1:${port}/postgres`, {
        max: 1,
        onnotice: () => {},
      });
      db = drizzle(client);
      await client.unsafe(DDL);
      await client.unsafe("select setseed(0.5)");
      await client.unsafe(SEED, [EVENTS]);
      for (const statement of INDEXES.split(";").filter((s) => s.trim())) {
        await client.unsafe(statement);
      }
      await rebuildFireLogLifetimeRollup(db);
      const nowMs = Date.now();
      since = new Date(nowMs - CATALOG_WINDOW_DAYS * DAY_MS);
    });

    afterAll(async () => {
      await client?.end({ timeout: 5 });
      removeThrowawayPostgres(handle);
    });

    /** What `work` cost: pages and scans of `guard_events`, and temporary files. */
    async function costOf(work: () => Promise<unknown>) {
      const counters = async () => {
        await client`select pg_stat_force_next_flush()`;
        const [row] = await client`
          select (io.heap_blks_read + io.heap_blks_hit)::float8 as pages,
                 (t.seq_scan + coalesce(t.idx_scan, 0))::float8 as scans,
                 (select temp_bytes from pg_stat_database where datname = current_database())::float8
                   as "tempBytes"
          from pg_statio_user_tables io join pg_stat_user_tables t using (relid)
          where io.relname = 'guard_events'`;
        return row as { pages: number; scans: number; tempBytes: number };
      };
      const before = await counters();
      const startedAt = performance.now();
      await work();
      const ms = Math.round(performance.now() - startedAt);
      const after = await counters();
      return {
        pages: after.pages - before.pages,
        scans: after.scans - before.scans,
        tempBytes: after.tempBytes - before.tempBytes,
        ms,
      };
    }

    test("the events include late ones and ones without a time", async () => {
      const [odd] = await client`
        select count(*) filter (where occurred_at is null)::int as untimed,
               count(*) filter (where occurred_at < earlier)::int as late
        from (
          select occurred_at, lag(occurred_at) over (order by ctid) as earlier from guard_events
        ) as e`;
      expect(odd?.untimed).toBeGreaterThan(10);
      expect(odd?.late).toBeGreaterThan(100);
    });

    test("one read gives the figures of the three queries", async () => {
      const former = await formerFigures(db, since);
      expect(former.durations.length).toBeGreaterThan(100);
      expect(former.overrides.length).toBeGreaterThan(20);
      expect(comparable(await fetchFireLogWindow(db, since))).toEqual(comparable(former));
    });

    test("a day that leaves the window leaves the figures", async () => {
      const dayLater = new Date(since.getTime() + DAY_MS);
      const [left] = await client`
        select count(*)::int as events from guard_events
        where stream = 'fire-log' and guard_name is not null
          and occurred_at >= ${since.toISOString()} and occurred_at < ${dayLater.toISOString()}`;
      const today = await fetchFireLogWindow(db, since);
      const tomorrow = await fetchFireLogWindow(db, dayLater);
      expect(left?.events).toBeGreaterThan(0);
      expect(fires(today) - fires(tomorrow)).toBe(left?.events);
      expect(comparable(tomorrow)).toEqual(comparable(await formerFigures(db, dayLater)));
    });

    test("nothing is read until somebody asks, and then once per five minutes", async () => {
      let nowMs = Date.now();
      const figures = new OnDemandSnapshot(
        () => refreshInterceptorAggregates(async () => db),
        60_000,
        () => nowMs
      );
      const former = await costOf(() => formerFigures(db, since));
      nowMs += DAY_MS;
      const closed = await costOf(() => Bun.sleep(2_000));
      const opened = await costOf(() => Promise.all([figures.get(), figures.get()]));
      const polled = await costOf(() => figures.get());
      nowMs += 5 * 60_000;
      const renewed = await costOf(() => figures.get());
      process.stdout.write(
        `${JSON.stringify({ events: EVENTS, former, closed, opened, polled, renewed })}\n`
      );

      expect(closed.pages).toBe(0);
      expect(closed.scans).toBe(0);
      expect(opened.pages).toBeGreaterThan(0);
      expect(opened.pages * 2.5).toBeLessThan(former.pages);
      expect(polled.pages).toBe(0);
      expect(renewed.pages).toBe(opened.pages);
    });

    test("a refresh names a source that failed and keeps the rest", async () => {
      // This database has no canary table.
      const { ok, snapshot } = await refreshInterceptorAggregates(async () => db);
      expect(ok).toBe(true);
      expect(snapshot?.sourceFailures).toContain("canary");
      expect(snapshot?.rows.length).toBeGreaterThan(100);
    });

    test("the page of one interceptor asks for the snapshot, which has its overrides", async () => {
      const { snapshot } = await refreshInterceptorAggregates(async () => db);
      const inCatalog = snapshot?.rows.find((row) => row.guardName === "guard-0");
      if (!snapshot || !inCatalog) throw new Error("guard-0 is not in the snapshot");
      const { row, snapshotComputedAt } = await fetchGuardDetail(
        "guard-0",
        async () => db,
        async () => snapshot
      );
      expect(inCatalog.fireLog.window.overrides.total).toBeGreaterThan(0);
      expect(row?.fireLog.window.overrides).toEqual(inCatalog.fireLog.window.overrides);
      expect(row?.fireLog.lifetime).toEqual(inCatalog.fireLog.lifetime);
      expect(snapshotComputedAt).toBe(snapshot.computedAt);
    });
  });
}
