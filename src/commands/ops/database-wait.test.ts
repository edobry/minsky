/**
 * The ops loops and a database that is away (mt#6042): what is held back, what is
 * tried again, and that nothing runs twice. `scripts/verify-ops-database-wait.ts`
 * checks the same with a real daemon and a real Postgres.
 */
import { describe, expect, test } from "bun:test";
import type { AppContainerInterface } from "@minsky/domain/composition/types";
import {
  PersistenceUnavailableError,
  UnconfiguredPersistenceProvider,
} from "@minsky/domain/persistence/unconfigured-provider";
import { createOpsDatabase, databaseWasTheReason } from "./database-wait";
import {
  createOpsLoopHost,
  OPS_DATABASE_RETRY_LIMIT,
  parsePersistedState,
  type HostedLoopDefinition,
  type PersistedState,
} from "./loop-host";
import { createRequiredState } from "./required-state";

const START_MS = Date.parse("2026-12-22T12:00:00.000Z");
const MINUTE_MS = 60_000;
const INTERVAL_MS = 15 * MINUTE_MS;
const JOB = "package-lifecycle";
const REFUSED = "connection refused";

/** What a query gets when Postgres drops the connection: the driver's error inside Drizzle's. */
const connectionLost = (): Error =>
  new Error('Failed query: select "id" from "tasks"', {
    cause: Object.assign(new Error("write CONNECTION_CLOSED 127.0.0.1:5432"), {
      code: "CONNECTION_CLOSED",
    }),
  });

function world() {
  const w = {
    nowMs: START_MS,
    saved: {} as PersistedState,
    ticks: 0,
    fails: false,
    /** What a failing tick throws. */
    error: new Error(REFUSED) as unknown,
    /** Set to hold the tick until the test settles it. */
    held: null as { reject: (error: unknown) => void } | null,
    holds: false,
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
          if (w.holds) {
            await new Promise<void>((_resolve, reject) => {
              w.held = { reject };
            });
          }
          if (w.fails) throw w.error;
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

  // Updating test expectation (review 6491005198): this test threw an error whose text
  // said "connection refused" and expected no early retry, which made a short outage
  // cost a whole interval. A job's own failure is what must wait, so it throws one.
  test("waits its interval when the job failed for its own reason", async () => {
    const w = world();
    w.fails = true;
    w.error = new Error("the chat folder is missing");
    const loops = host(w);
    await loops.attempt(JOB);
    for (let minute = 1; minute <= 13; minute++) {
      w.nowMs += MINUTE_MS;
      await loops.attempt(JOB);
    }
    expect(w.ticks).toBe(1);
    expect(w.saved[JOB]?.failedForDatabase).toBeUndefined();
    expect(loops.health()[0]?.waitsForDatabase).toBeUndefined();
  });

  test("is due again when the error names the database, though it answers again by then", async () => {
    const w = world();
    w.fails = true;
    w.error = connectionLost();
    const loops = host(w);
    await loops.attempt(JOB);
    expect(w.saved[JOB]?.failedForDatabase).toBe(true);

    w.fails = false;
    w.nowMs += MINUTE_MS;
    await loops.attempt(JOB);
    expect(w.ticks).toBe(2);
    expect(w.saved[JOB]?.failedForDatabase).toBeUndefined();
    expect(w.saved[JOB]?.databaseRetries).toBeUndefined();
  });

  test("is tried early a limited number of times while the database comes and goes", async () => {
    const w = world();
    w.fails = true;
    w.error = connectionLost();
    const loops = host(w);
    await loops.attempt(JOB);
    for (let minute = 1; minute <= 12; minute++) {
      w.nowMs += MINUTE_MS;
      await loops.attempt(JOB);
    }
    // The regular start and the early ones, the last of them at minute 5.
    expect(w.ticks).toBe(1 + OPS_DATABASE_RETRY_LIMIT);
    expect(w.saved[JOB]?.failedForDatabase).toBeUndefined();
    expect(loops.health()[0]?.waitsForDatabase).toBeUndefined();

    // A restart does not hand out new early tries.
    w.nowMs += MINUTE_MS;
    await host(w).attempt(JOB);
    expect(w.ticks).toBe(1 + OPS_DATABASE_RETRY_LIMIT);

    // Its regular turn, an interval after the last start, starts the count again.
    w.nowMs = START_MS + OPS_DATABASE_RETRY_LIMIT * MINUTE_MS + INTERVAL_MS;
    await loops.attempt(JOB);
    expect(w.ticks).toBe(2 + OPS_DATABASE_RETRY_LIMIT);
    expect(w.saved[JOB]?.failedForDatabase).toBe(true);
  });

  test("is due again when a tick given up on ends with a database error", async () => {
    const w = world();
    w.fails = true;
    w.holds = true;
    w.error = connectionLost();
    const loops = host(w);
    const gaveUp = new AbortController();
    const attempt = loops.attempt(JOB, gaveUp.signal);
    while (!w.held) await Bun.sleep(1);
    gaveUp.abort();
    w.held.reject(w.error);
    await attempt;
    expect(w.saved[JOB]?.failedForDatabase).toBe(true);

    w.holds = false;
    w.fails = false;
    w.nowMs += MINUTE_MS;
    await loops.attempt(JOB);
    expect(w.ticks).toBe(2);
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

  test("keeps its mark and its count in the state file a moved Ops must start from", () => {
    const record = {
      lastStartedAt: new Date(START_MS).toISOString(),
      startedByPid: 1,
      lastRunAt: new Date(START_MS - INTERVAL_MS).toISOString(),
      lastErrorAt: new Date(START_MS).toISOString(),
      failedForDatabase: true,
      databaseRetries: 2,
    };
    const text = JSON.stringify({ [JOB]: record });
    const digest = new Bun.CryptoHasher("sha256").update(text).digest("hex");
    const files: Record<string, string> = { "/state/loops.json": text };
    const required = createRequiredState(
      "/state/loops.json",
      digest,
      (path) => {
        const found = files[path];
        if (found === undefined) throw Object.assign(new Error("no file"), { code: "ENOENT" });
        return found;
      },
      (path, next) => {
        files[path] = next;
      }
    );
    // The receipt says this Ops wrote the file itself, so a failed last attempt is allowed.
    files["/state/loops.json.handoff"] = digest;
    expect(required.load()[JOB]).toEqual(record as never);
  });
});

describe("whether an error says that the database was the reason", () => {
  const coded = (code: string): Error => Object.assign(new Error(code), { code });

  test("yes for a connection that was refused, timed out or lost, also when wrapped", () => {
    for (const code of ["ECONNREFUSED", "CONNECT_TIMEOUT", "ECONNRESET", "CONNECTION_CLOSED"]) {
      expect(databaseWasTheReason(new Error("job failed", { cause: coded(code) }))).toBe(true);
    }
  });

  test("yes when Postgres says that it is stopping or starting", () => {
    expect(databaseWasTheReason(coded("57P01"))).toBe(true);
    expect(databaseWasTheReason(coded("57P03"))).toBe(true);
    expect(databaseWasTheReason(coded("08006"))).toBe(true);
  });

  test("yes for the provider's own error while the database has not been reached", () => {
    const error = new Error("job failed", { cause: new PersistenceUnavailableError(REFUSED) });
    expect(databaseWasTheReason(error)).toBe(true);
  });

  test("no for a job's own failure, whatever its text says", () => {
    expect(databaseWasTheReason(new Error(REFUSED))).toBe(false);
    // A violated constraint, a cancelled slow statement, a rejected password.
    for (const code of ["23505", "57014", "28P01"]) {
      expect(databaseWasTheReason(coded(code))).toBe(false);
    }
    expect(databaseWasTheReason("text")).toBe(false);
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
    expect(database.awayBecause()).toBe("not-set-up");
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
    expect(database.awayBecause()).toBe("no-answer");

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
