import { describe, expect, test } from "bun:test";
import { POSTGRES_TLS_DIR_ENV } from "@minsky/domain/persistence/postgres-tls";
import { createReviewerSql } from "./client";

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
