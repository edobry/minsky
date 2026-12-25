import { describe, expect, test } from "bun:test";
import { clock, untilTrue } from "@minsky/shared/test-support/fake-clock";
import {
  authority,
  identity,
  material,
  startFront,
  startRelay,
} from "@minsky/domain/persistence/postgres-bounded-socket.harness";
import { POSTGRES_REQUIRE_SYNC_COMMIT_ENV } from "@minsky/domain/persistence/postgres-sync-commit";
import { POSTGRES_TLS_DIR_ENV } from "@minsky/domain/persistence/postgres-tls";
import { ALL_DATABASE_ADDRESS_VARIABLES } from "@minsky/domain/configuration/database-address";
import { CONNECTION_STRING_ENV_VARS, createReviewerSql } from "./client";

const TLS_DIR = "/run/db-tls";
const PEM = "-----BEGIN CERTIFICATE-----\nQQ==\n-----END CERTIFICATE-----\n";
const DSN = "postgresql://reviewer_role:rv-pw@postgres.local-minsky.svc.cluster.local:5432/minsky";

function recordingFactory() {
  const calls: unknown[][] = [];
  const factory = ((...args: unknown[]) => {
    calls.push(args);
    return {};
  }) as never;
  return { calls, factory };
}

test("a silent TLS link rejects the Reviewer's query within the shared detection window", async () => {
  const ca = await authority("reviewer-ca");
  const server = await identity(ca, "localhost", true);
  const client = await identity(ca, "reviewer");
  const front = await startFront(server, { kind: "stand-in" });
  const relay = await startRelay(front.port);
  clock.useFakeTimers();
  const sql = createReviewerSql(
    `postgresql://reviewer:fixture@localhost:${relay.port}/sample?sslmode=verify-full`,
    undefined,
    material(client)
  );
  try {
    let ready = false;
    const first = sql.unsafe("select 1").then(() => {
      ready = true;
    });
    await untilTrue(() => {
      clock.advanceTimersByTime(0);
      return ready;
    });
    await first;
    expect(front.secured).toBe(1);

    relay.freeze();
    let rejected = false;
    const pending = sql.unsafe("select 2").then(
      () => {
        throw new Error("frozen link returned a result");
      },
      () => {
        rejected = true;
      }
    );
    await untilTrue(() => relay.links[0]?.dropped === true);
    // TLS permits 120 s of silence, plus at most two 30 s sampling intervals.
    clock.advanceTimersByTime(180_000);
    await untilTrue(() => rejected);
    await pending;
  } finally {
    clock.useRealTimers();
    await sql.end({ timeout: 1 });
    await relay.close();
    await front.close();
  }
}, 15000);

test("runtime connections are bounded but migration statements may stay silent", () => {
  const { calls, factory } = recordingFactory();
  createReviewerSql(DSN, factory, { env: {} });
  createReviewerSql(DSN, factory, { env: {} }, "migration");
  expect(calls[0]?.[1]).toMatchObject({ connect_timeout: 10, socket: expect.any(Function) });
  expect(calls[1]?.[1]).not.toHaveProperty("socket");
});

describe("createReviewerSql (mt#5605)", () => {
  test("without the opt-in the connection string reaches postgres-js unchanged", () => {
    const { calls, factory } = recordingFactory();
    createReviewerSql(DSN, factory, { env: {} });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.[0]).toBe(DSN);
  });

  test("with the opt-in it hands postgres-js one verified-TLS options object", () => {
    const { calls, factory } = recordingFactory();
    createReviewerSql(`${DSN}?sslmode=verify-full`, factory, {
      env: { [POSTGRES_TLS_DIR_ENV]: TLS_DIR },
      isDirectory: (path) => path === TLS_DIR,
      readFile: () => PEM,
    });
    expect(calls[0]).toHaveLength(1);
    expect(calls[0]?.[0]).toMatchObject({
      host: "postgres.local-minsky.svc.cluster.local",
      port: 5432,
      username: "reviewer_role",
      database: "minsky",
      ssl: {
        rejectUnauthorized: true,
        servername: "postgres.local-minsky.svc.cluster.local",
      },
    });
  });

  test("with the opt-in and a DSN that is not strict verify-full it throws before connecting", () => {
    const { calls, factory } = recordingFactory();
    expect(() =>
      createReviewerSql(DSN, factory, {
        env: { [POSTGRES_TLS_DIR_ENV]: TLS_DIR },
        isDirectory: () => true,
        readFile: () => PEM,
      })
    ).toThrow();
    expect(calls).toHaveLength(0);
  });
});

describe("createReviewerSql managed commit-durability profile (mt#5674)", () => {
  const MANAGED = { [POSTGRES_TLS_DIR_ENV]: TLS_DIR, [POSTGRES_REQUIRE_SYNC_COMMIT_ENV]: "true" };
  const TLS_DSN = `${DSN}?sslmode=verify-full`;
  const tlsDeps = (env: Record<string, string>) => ({
    env,
    isDirectory: (path: string) => path === TLS_DIR,
    readFile: () => PEM,
  });

  test("a managed client carries no synchronous_commit startup override", () => {
    const { calls, factory } = recordingFactory();
    createReviewerSql(TLS_DSN, factory, tlsDeps(MANAGED));
    expect(calls).toHaveLength(1);
    expect(JSON.stringify(Object.keys((calls[0]?.[0] as object) ?? {}))).not.toContain(
      "synchronous"
    );
  });

  test("the flag without verified TLS fails before the driver is called", () => {
    const { calls, factory } = recordingFactory();
    expect(() =>
      createReviewerSql(DSN, factory, { env: { [POSTGRES_REQUIRE_SYNC_COMMIT_ENV]: "true" } })
    ).toThrow();
    expect(calls).toHaveLength(0);
  });

  test("a PGOPTIONS override fails before the driver is called", () => {
    const { calls, factory } = recordingFactory();
    expect(() =>
      createReviewerSql(
        TLS_DSN,
        factory,
        tlsDeps({ ...MANAGED, PGOPTIONS: "-c synchronous_commit=on" })
      )
    ).toThrow();
    expect(calls).toHaveLength(0);
  });
});

test("a program that changes a database knows every name that the Reviewer reads (mt#6086)", () => {
  expect(ALL_DATABASE_ADDRESS_VARIABLES).toEqual(
    expect.arrayContaining([...CONNECTION_STRING_ENV_VARS])
  );
});
