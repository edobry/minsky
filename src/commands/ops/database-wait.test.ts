/**
 * The ops loops and a database that is away (mt#6042): what is held back, what is
 * tried again, and that nothing runs twice. `scripts/verify-ops-database-wait.ts`
 * checks the same with a real daemon and a real Postgres.
 */
import { describe, expect, test } from "bun:test";
import type { AppContainerInterface } from "@minsky/domain/composition/types";
import { UnconfiguredPersistenceProvider } from "@minsky/domain/persistence/unconfigured-provider";
import { createOpsDatabase } from "./database-wait";
import {
  createOpsLoopHost,
  parsePersistedState,
  type HostedLoopDefinition,
  type PersistedState,
} from "./loop-host";

const START_MS = Date.parse("2026-12-22T12:00:00.000Z");
const MINUTE_MS = 60_000;
const INTERVAL_MS = 15 * MINUTE_MS;
const JOB = "package-lifecycle";
const REFUSED = "connection refused";

function world() {
  const w = {
    nowMs: START_MS,
    saved: {} as PersistedState,
    ticks: 0,
    fails: false,
    away: false,
    answers: true,
  };
  return w;
}

function host(w: ReturnType<typeof world>, extra: Partial<HostedLoopDefinition> = {}) {
  return createOpsLoopHost({
    definitions: [
      {
        name: JOB,
        envPrefix: "PACKAGE_LIFECYCLE",
        defaultIntervalMs: INTERVAL_MS,
        tick: async () => {
          w.ticks++;
          if (w.fails) throw new Error(REFUSED);
        },
        ...extra,
      },
    ],
    buildContainer: async () => ({}) as AppContainerInterface,
    schedule: () => () => {},
    env: {},
    now: () => w.nowMs,
    stateStore: {
      load: () => structuredClone(w.saved),
      save: (state) => {
        w.saved = structuredClone(state);
      },
    },
    database: { away: () => w.away, answers: async () => w.answers },
  });
}

describe("a loop that is due while the database is away", () => {
  test("is not started, is named as waiting, and starts once when the database is back", async () => {
    const w = world();
    w.away = true;
    const loops = host(w);

    await loops.attempt(JOB);
    expect(w.ticks).toBe(0);
    expect(w.saved).toEqual({});
    expect(loops.health()[0]).toMatchObject({ waitsForDatabase: true, errorCount: 0 });

    w.away = false;
    w.nowMs += MINUTE_MS;
    await loops.attempt(JOB);
    await loops.attempt(JOB);
    expect(w.ticks).toBe(1);
    expect(loops.health()[0]?.waitsForDatabase).toBeUndefined();
  });

  test("is not named while it is not due", async () => {
    const w = world();
    const loops = host(w);
    await loops.attempt(JOB);

    w.away = true;
    w.nowMs += MINUTE_MS;
    expect(loops.health()[0]?.waitsForDatabase).toBeUndefined();
    w.nowMs += INTERVAL_MS;
    expect(loops.health()[0]?.waitsForDatabase).toBe(true);
  });

  test("starts all the same when it does not need the database", async () => {
    const w = world();
    w.away = true;
    await host(w, { needsDatabase: false }).attempt(JOB);
    expect(w.ticks).toBe(1);
  });
});

describe("a tick that failed because the database did not answer", () => {
  test("is due again at once, also after a restart, and not again after it succeeded", async () => {
    const w = world();
    w.fails = true;
    w.answers = false;
    const first = host(w);
    await first.attempt(JOB);
    expect(w.saved[JOB]?.failedForDatabase).toBe(true);
    expect(first.health()[0]?.waitsForDatabase).toBe(true);
    first.stop();

    // Ops restarts while the database is still away: the loop is held, and stays owed.
    w.away = true;
    w.nowMs += MINUTE_MS;
    const second = host(w);
    await second.attempt(JOB);
    expect(w.ticks).toBe(1);
    expect(second.health()[0]?.waitsForDatabase).toBe(true);

    w.away = false;
    w.fails = false;
    w.answers = true;
    w.nowMs += MINUTE_MS;
    await second.attempt(JOB);
    expect(w.ticks).toBe(2);
    expect(w.saved[JOB]?.failedForDatabase).toBeUndefined();

    w.nowMs += MINUTE_MS;
    await second.attempt(JOB);
    await host(w).attempt(JOB);
    expect(w.ticks).toBe(2);
  });

  test("waits its interval when the database does answer", async () => {
    const w = world();
    w.fails = true;
    const loops = host(w);
    await loops.attempt(JOB);
    w.nowMs += MINUTE_MS;
    await loops.attempt(JOB);
    expect(w.ticks).toBe(1);
    expect(w.saved[JOB]?.failedForDatabase).toBeUndefined();
  });

  test("keeps its mark when the record is read back", () => {
    const record = {
      lastStartedAt: new Date(START_MS).toISOString(),
      startedByPid: 1,
      lastRunAt: null,
      lastErrorAt: new Date(START_MS).toISOString(),
      failedForDatabase: true,
    };
    expect(parsePersistedState(JSON.stringify({ [JOB]: record }))[JOB]).toEqual(record as never);
  });
});

describe("what Ops knows about the database", () => {
  function containerWith(initial: unknown) {
    const state = { provider: initial, recovered: () => {} };
    const container = {
      has: () => true,
      get: () => state.provider,
      onRecovered: (_key: string, listener: () => void) => {
        state.recovered = listener;
        return () => {};
      },
    } as unknown as AppContainerInterface;
    return { state, container };
  }

  const provider = (query: () => Promise<unknown>) => ({
    capabilities: { sql: true },
    getDatabaseConnection: async () => ({}),
    getRawSqlConnection: async () => query,
  });

  test("is away while the container holds the substitute, and returns when it recovers", async () => {
    const { state, container } = containerWith(new UnconfiguredPersistenceProvider(REFUSED, true));
    const database = createOpsDatabase(container);
    let returned = 0;
    database.onReturned(() => returned++);

    expect(database.away()).toBe(true);
    expect(await database.answers()).toBe(false);

    state.provider = provider(async () => []);
    state.recovered();
    expect(returned).toBe(1);
    expect(database.away()).toBe(false);
  });

  test("notices a database that stops and returns under the real provider", async () => {
    let up = true;
    const { container } = containerWith(
      provider(async () => {
        if (!up) throw new Error(REFUSED);
        return [];
      })
    );
    const database = createOpsDatabase(container);
    let returned = 0;
    database.onReturned(() => returned++);
    expect(await database.answers()).toBe(true);

    up = false;
    expect(await database.answers()).toBe(false);
    expect(database.away()).toBe(true);

    up = true;
    expect(await database.answers()).toBe(true);
    expect(database.away()).toBe(false);
    expect(returned).toBe(1);
  });

  test("has nothing to wait for when no database is configured", async () => {
    const { container } = containerWith(new UnconfiguredPersistenceProvider("none", false));
    const database = createOpsDatabase(container);
    expect(database.away()).toBe(false);
    expect(await database.answers()).toBe(true);
  });
});
