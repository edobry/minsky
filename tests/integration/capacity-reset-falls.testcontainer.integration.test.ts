/**
 * What the capacity history readers return from a real Postgres (mt#6091). The comparison of each reading with
 * the one before lives in SQL, so a fake query runner cannot show that it is right or bounded.
 *
 * Two-level gate, as for the sibling Docker tests:
 *   RUN_INTEGRATION_TESTS=1 RUN_TESTCONTAINER_TESTS=1 \
 *     bun test --preload ./tests/setup.ts --timeout=180000 \
 *       tests/integration/capacity-reset-falls.testcontainer.integration.test.ts
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import postgres from "postgres";
import { GenericContainer, type StartedTestContainer, type WaitStrategy } from "testcontainers";
import {
  evaluatePromotions,
  foldPromotions,
  promotionChangeSchema,
} from "@minsky/domain/capacity/promotions";
import type { RecentSql } from "@minsky/domain/capacity/recent-history";
import { readWeekFalls } from "@minsky/domain/capacity/reset-falls";
import { readResetHistory } from "@minsky/domain/capacity/reset-history";
import {
  resetUsesSeen,
  type CountingGrant,
  type WeekReading,
} from "@minsky/domain/capacity/reset-use";

const ENABLED =
  process.env.RUN_INTEGRATION_TESTS === "1" && process.env.RUN_TESTCONTAINER_TESTS === "1";

const MINUTE = 60_000;
const DAY = 86_400_000;
const WEEK = 7 * DAY;
/** The end of the last week, on a renewal. */
const END = Date.UTC(2026, 11, 29, 7, 0, 0);
const STEP = 12 * MINUTE;
const OWNER = "aabbccdd-0000-4444-8333-000000000001";
const OTHER = "aabbccdd-0000-4444-8333-000000000002";
const MIGRATIONS = [
  "0122_capacity_history",
  "0123_capacity_subscriptions",
  "0124_capacity_native_identity",
  "0125_capacity_plan_evidence",
];

// Every built-in wait strategy of testcontainers hangs under Bun; the SQL probe below decides.
const noWait: WaitStrategy = {
  waitUntilReady: async () => {},
  withStartupTimeout: () => noWait,
  isStartupTimeoutSet: () => true,
  getStartupTimeout: () => 60_000,
};

/**
 * Every weekly reading from `from` to `END`. Fable climbs to 98% each week and the shared week to
 * 70%, with a small correction downwards now and then. In the last week a reset is used twice.
 */
function readingsSince(from: number): WeekReading[] {
  const out: WeekReading[] = [];
  const uses = [END - 5 * DAY, END - 2 * DAY];
  for (let at = from; at < END; at += STEP) {
    const resetAt = END - Math.floor((END - at - 1) / WEEK) * WEEK;
    const start = Math.max(resetAt - WEEK, ...uses.filter((u) => u <= at));
    const grown = (at - start) / WEEK;
    const correction = (at / STEP) % 97 === 0 ? 0.4 : 0;
    const row = (scope: string, usedPercent: number) => ({
      scope,
      durationMinutes: 10_080,
      usedPercent: Math.max(0, usedPercent - correction),
      resetAt,
      observedAt: at,
    });
    out.push(row("all", 70 * grown), row("model:fable", 98 * grown));
  }
  return out;
}

/** A confirmed Fable grant and what the judge makes of these readings. */
function usesIn(readings: readonly WeekReading[], confirmedAt: number) {
  const changes = [
    {
      action: "record",
      record: {
        id: "fable-reset",
        provider: "anthropic",
        plan: null,
        source: "operator-observed",
        observedAt: confirmedAt,
        timezone: "America/New_York",
        start: { exact: confirmedAt, notBefore: null, notAfter: null },
        endsAt: END + 30 * DAY,
        terms: {
          kind: "reset-grant",
          count: 3,
          resetScope: ["model:fable"],
          models: null,
          surfaces: null,
        },
      },
    },
    { action: "confirm", id: "fable-reset", confirmedAt, availability: "shown" },
  ].map((raw, i) => ({
    seq: i + 1,
    appliedAt: confirmedAt,
    change: promotionChangeSchema.parse(raw),
  }));
  const { grants } = evaluatePromotions(foldPromotions(changes), { now: END, nextRenewalAt: null });
  const counting = grants.filter((g): g is CountingGrant => g.confirmedShownAt !== null);
  return resetUsesSeen({ now: END, counting, recorded: grants, readings, share: 0.5 });
}

describe.skipIf(!ENABLED)("capacity reset history on real Postgres", () => {
  let container: StartedTestContainer;
  let client: ReturnType<typeof postgres>;
  let queries = 0;
  const sql: RecentSql = (strings, ...values) => {
    queries++;
    return client(strings, ...(values as never[]));
  };

  async function store(owner: string, readings: readonly WeekReading[]) {
    const [account] = await client`insert into capacity_accounts (id, provider, native_id)
      values (gen_random_uuid(), 'anthropic', ${owner}::uuid) returning id`;
    const [subscription] = await client`
      insert into capacity_subscriptions (id, provider, account_id)
      values (gen_random_uuid(), 'anthropic', ${account?.id}) returning id`;
    await client`insert into capacity_quota_history
        (id, provider, subscription_id, event_key, source, limit_id, scope, duration_minutes,
         used_percent, observed_at_ms, received_at_ms, reset_at_ms)
      select gen_random_uuid()::text, 'anthropic', ${subscription?.id}, gen_random_uuid()::text,
        'fixture', r.scope, r.scope, r."durationMinutes", r."usedPercent", r."observedAt",
        r."observedAt", r."resetAt"
      from jsonb_to_recordset(${client.json(readings as never)}) as r
        (scope text, "durationMinutes" bigint, "usedPercent" float8, "observedAt" bigint,
         "resetAt" bigint)`;
  }

  beforeAll(async () => {
    container = await new GenericContainer("pgvector/pgvector:pg17")
      .withEnvironment({ POSTGRES_PASSWORD: "fixture", POSTGRES_DB: "minsky" })
      .withExposedPorts(5432)
      .withWaitStrategy(noWait)
      .start();
    client = postgres({
      host: container.getHost(),
      port: container.getMappedPort(5432),
      user: "postgres",
      password: "fixture",
      database: "minsky",
      max: 1,
      connect_timeout: 2,
      onnotice: () => {},
    });
    for (let attempt = 0; ; attempt++) {
      try {
        await client`select 1`;
        break;
      } catch (error) {
        if (attempt > 60) throw error;
        await Bun.sleep(500);
      }
    }
    const folder = join(import.meta.dir, "../../packages/domain/src/storage/migrations/pg");
    for (const name of MIGRATIONS) await client.file(join(folder, `${name}.sql`));
    await store(OWNER, readingsSince(END - 52 * WEEK));
    // Another account whose Fable falls all the time must not show up.
    const falling = readingsSince(END - WEEK).map((r, i) => ({ ...r, usedPercent: 90 - (i % 80) }));
    await store(OTHER, falling);
  });

  afterAll(async () => {
    await client?.end({ timeout: 5 });
    await container?.stop();
  });

  test("a newer short limit in the SQL snapshot invalidates the earlier balance", async () => {
    const accountId = "aabbccdd-0000-4444-8333-000000000003";
    const before = END - 1000;
    const after = END + 1;
    // The sampler commits the second pair after the caller checks its clock, before SQL runs.
    await client`with owner as (
        insert into capacity_accounts (id, provider, native_id)
        values (gen_random_uuid(), 'openai', ${accountId}::uuid) returning id
      ), enrolled as (
        insert into capacity_subscriptions (id, provider, account_id)
        select gen_random_uuid(), 'openai', id from owner returning id
      ), bound as (
        insert into capacity_sessions (provider, native_session_id, subscription_id)
        select 'openai', gen_random_uuid(), id from enrolled
        returning native_session_id, subscription_id
      )
      insert into capacity_quota_history
        (id, provider, subscription_id, native_session_id, event_key, source, limit_id, scope,
         plan_type, duration_minutes, used_percent, observed_at_ms, received_at_ms, reset_at_ms)
      select gen_random_uuid()::text, 'openai', b.subscription_id, b.native_session_id,
        gen_random_uuid()::text, 'codex-session-log', 'codex', 'none', 'plus',
        r.duration, r.used, r.stamp, r.stamp, ${END + MINUTE}::bigint
      from bound b cross join (values
        (10080, 34, ${before}::bigint), (300, 82, ${before}::bigint),
        (10080, 34, ${after}::bigint), (300, 100, ${after}::bigint)
      ) as r(duration, used, stamp)`;

    const current = await readResetHistory(sql, accountId, after);
    expect(current).toHaveLength(4);
    expect(current).toContainEqual(
      expect.objectContaining({ observedAt: after, durationMinutes: 300, usedPercent: 100 })
    );
    const initialQueries = queries;
    expect(await readResetHistory(sql, accountId, END)).toBeNull();
    expect(queries - initialQueries).toBe(1);
  });

  test("a year of readings gives no more to read than a week, in one query", async () => {
    const week = await readWeekFalls(sql, OWNER, { sinceMs: END - WEEK, untilMs: END });
    queries = 0;
    const year = await readWeekFalls(sql, OWNER, { sinceMs: END - 52 * WEEK, untilMs: END });
    expect(queries).toBe(1);
    // Two falls, both sides, both weeks. The 51 renewals and the small corrections are not in it.
    expect(week).toHaveLength(8);
    expect(year).toEqual(week);
  });

  test("the judge finds the same uses in it as in every reading", async () => {
    for (const since of [END - WEEK, END - 10 * WEEK]) {
      const falls = await readWeekFalls(sql, OWNER, { sinceMs: since, untilMs: END });
      const uses = usesIn(falls ?? [], since);
      expect(uses).toHaveLength(2);
      expect(uses).toEqual(usesIn(readingsSince(since), since));
    }
  });

  test("a range between the falls holds none", async () => {
    const quiet = { sinceMs: END - 4 * DAY, untilMs: END - 3 * DAY };
    expect(await readWeekFalls(sql, OWNER, quiet)).toEqual([]);
  });
});
