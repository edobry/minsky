/**
 * The merge lock on a real PostgreSQL. The unit tests of the merge turn use a fake that knows its
 * statements by their text; this shows that PostgreSQL understands them the same way.
 *
 * Needs Docker and both variables:
 *   RUN_INTEGRATION_TESTS=1 RUN_TESTCONTAINER_TESTS=1 bun test --preload ./tests/setup.ts \
 *     --timeout=180000 tests/integration/merge-lock.testcontainer.integration.test.ts
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { GenericContainer, type StartedTestContainer, type WaitStrategy } from "testcontainers";
import {
  readHolder,
  withDatabaseLock,
  type LockRequest,
} from "@minsky/domain/session/merge-turn/database-lock";
import { MergeRefusedError, systemClock } from "@minsky/domain/session/merge-turn/patience";

const NAME = "edobry/minsky#main";

/** Testcontainers' own strategies never return under Bun. The queries below wait instead. */
const noWait: WaitStrategy = {
  waitUntilReady: async () => {},
  withStartupTimeout: () => noWait,
  isStartupTimeoutSet: () => true,
  getStartupTimeout: () => 120_000,
};

const isWanted = Boolean(process.env.RUN_INTEGRATION_TESTS && process.env.RUN_TESTCONTAINER_TESTS);

describe.if(isWanted)("the merge lock on PostgreSQL", () => {
  let container: StartedTestContainer | undefined;
  let clients: ReturnType<typeof postgres>[];

  const connect = () => {
    if (!container) throw new Error("the container did not start");
    const url = `postgres://postgres:postgres@${container.getHost()}:${container.getMappedPort(5432)}`;
    const client = postgres(url, { max: 3, prepare: false, onnotice() {} });
    clients.push(client);
    return client;
  };
  const request = (pullRequest: number, more: Partial<LockRequest> = {}): LockRequest => ({
    name: NAME,
    pullRequest,
    clock: systemClock,
    patience: { deadline: systemClock.now() + 60_000 },
    ...more,
  });

  beforeAll(async () => {
    clients = [];
    container = await new GenericContainer("pgvector/pgvector:pg16")
      .withEnvironment({ POSTGRES_PASSWORD: "postgres" })
      .withExposedPorts(5432)
      .withWaitStrategy(noWait)
      .start();
    const probe = connect();
    for (let tries = 0; ; tries++) {
      try {
        await probe`SELECT 1`;
        return;
      } catch (error) {
        if (tries === 120) throw error;
        await Bun.sleep(500);
      }
    }
  });

  afterAll(async () => {
    // One client has lost its connection on purpose, and there is no container when it did not start.
    await Promise.allSettled(clients.map((client) => client.end({ timeout: 1 })));
    await container?.stop();
  });

  test("one at a time, and the one who waits learns who is in front", async () => {
    const order: string[] = [];
    const { promise: isHeld, resolve: held } = Promise.withResolvers<void>();
    const { promise: mayEnd, resolve: end } = Promise.withResolvers<void>();
    const first = withDatabaseLock(drizzle(connect()), request(1), async (lock) => {
      held();
      await mayEnd;
      await lock.confirm();
      order.push("first");
    });
    await isHeld;

    const db = drizzle(connect());
    expect(await readHolder(db, NAME)).toBe(1);
    expect(await readHolder(db, "another/repository#main")).toBeUndefined();
    const second = withDatabaseLock(db, request(2, { onBusy: () => end() }), () => {
      order.push("second");
      return Promise.resolve();
    });
    await Promise.all([first, second]);
    expect(order).toEqual(["first", "second"]);
    expect(await readHolder(db, NAME)).toBeUndefined();
  });

  test("a holder whose connection ends has lost the lock, and learns it before it merges", async () => {
    const db = drizzle(connect());
    const admin = connect();
    const holder = withDatabaseLock(db, request(3), async (lock) => {
      await admin`SELECT pg_terminate_backend(pid) FROM pg_locks WHERE locktype = 'advisory'`;
      const next = await withDatabaseLock(drizzle(connect()), request(4), async () => "next");
      expect(next).toEqual({ result: "next" });
      await lock.confirm();
    });
    expect(await holder.catch((error: unknown) => error)).toBeInstanceOf(MergeRefusedError);
  });
});
