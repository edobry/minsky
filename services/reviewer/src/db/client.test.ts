import { describe, expect, test } from "bun:test";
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
