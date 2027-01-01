import { describe, expect, test } from "bun:test";
import {
  APPROVAL_REQUIRED_CODE,
  MIGRATION_JOB_DATABASE_ENV_VAR,
  MIGRATION_JOB_TLS_DIR,
  MigrationApprovalRequiredError,
  MigrationRefusedError,
  type TerminationMessageSink,
} from "@minsky/domain/persistence/migration-approval-message";
import type { ReviewerDb } from "../src/db/client";
import { runReviewerMigrationScript } from "./migrate";

const FAKE_DB_URL = "postgres://migrate@db.local:5432/minsky";
const REVIEWER_ARGV = ["/usr/local/bin/bun", "/app/services/reviewer/scripts/migrate.ts"];
const DROP_COLUMN_TAG = "0008_drop_column";

function makeReviewerJobEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    KUBERNETES_SERVICE_HOST: "10.96.0.1",
    KUBERNETES_SERVICE_PORT: "443",
    HOME: "/tmp",
    NODE_ENV: "production",
    PORT: "3000",
    MINSKY_PERSISTENCE_BACKEND: "postgres",
    MINSKY_PERSISTENCE_POSTGRES_TLS_DIR: MIGRATION_JOB_TLS_DIR,
    [MIGRATION_JOB_DATABASE_ENV_VAR]: FAKE_DB_URL,
  };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete env[key];
    } else {
      env[key] = value;
    }
  }
  return env;
}

function makeFakeDb(endFn?: () => Promise<void> | void): ReviewerDb {
  return {
    $client: {
      end: endFn ?? (async () => {}),
    },
  } as unknown as ReviewerDb;
}

describe("runReviewerMigrationScript", () => {
  test("emits compact v1 approval message in Reviewer Job context and exits 1", async () => {
    const written: string[] = [];
    const sink: TerminationMessageSink = {
      write(payload) {
        written.push(payload);
        return { written: true, bytesWritten: Buffer.byteLength(payload, "utf8") };
      },
    };
    const exitCode = await runReviewerMigrationScript({
      env: makeReviewerJobEnv(),
      argv: REVIEWER_ARGV,
      resolveLocalMigrationLogin: () => null,
      createMigrationDb: () => makeFakeDb(),
      applyMigrations: async () => {
        throw new MigrationApprovalRequiredError("needs approval", [
          "0008_drop_column",
          "0009_rewrite-table",
        ]);
      },
      terminationSink: sink,
      log: () => {},
      logError: () => {},
    });

    expect(exitCode).toBe(1);
    expect(written).toEqual([
      `{"code":"${APPROVAL_REQUIRED_CODE}","tags":["0008_drop_column","0009_rewrite-table"]}`,
    ]);
  });

  test("preserves best-effort pool shutdown on both approval refusal and success", async () => {
    for (const endFn of [
      () => {
        throw new Error("sync close boom");
      },
      async () => {
        throw new Error("async close boom");
      },
    ]) {
      const writtenOnRefusal: string[] = [];
      const refusalExit = await runReviewerMigrationScript({
        env: makeReviewerJobEnv(),
        argv: REVIEWER_ARGV,
        resolveLocalMigrationLogin: () => null,
        createMigrationDb: () => makeFakeDb(endFn),
        applyMigrations: async () => {
          throw new MigrationApprovalRequiredError("needs approval", [DROP_COLUMN_TAG]);
        },
        terminationSink: {
          write(payload) {
            writtenOnRefusal.push(payload);
            return { written: true, bytesWritten: Buffer.byteLength(payload, "utf8") };
          },
        },
        log: () => {},
        logError: () => {},
      });
      expect(refusalExit).toBe(1);
      expect(writtenOnRefusal).toEqual([
        `{"code":"${APPROVAL_REQUIRED_CODE}","tags":["${DROP_COLUMN_TAG}"]}`,
      ]);

      const writtenOnSuccess: string[] = [];
      const successExit = await runReviewerMigrationScript({
        env: makeReviewerJobEnv(),
        argv: REVIEWER_ARGV,
        resolveLocalMigrationLogin: () => null,
        createMigrationDb: () => makeFakeDb(endFn),
        applyMigrations: async () => {},
        terminationSink: {
          write(payload) {
            writtenOnSuccess.push(payload);
            return { written: true, bytesWritten: Buffer.byteLength(payload, "utf8") };
          },
        },
        log: () => {},
        logError: () => {},
      });
      expect(successExit).toBe(0);
      expect(writtenOnSuccess).toEqual([]);
    }
  });

  test("stays silent on non-approval refusals, unexpected errors, missing DB env, and success", async () => {
    const written: string[] = [];
    const sink: TerminationMessageSink = {
      write(payload) {
        written.push(payload);
        return { written: true, bytesWritten: Buffer.byteLength(payload, "utf8") };
      },
    };

    const failures: unknown[] = [
      new MigrationRefusedError("timed out"),
      new Error("connection reset"),
    ];
    for (const err of failures) {
      const code = await runReviewerMigrationScript({
        env: makeReviewerJobEnv(),
        argv: REVIEWER_ARGV,
        resolveLocalMigrationLogin: () => null,
        createMigrationDb: () => makeFakeDb(),
        applyMigrations: async () => {
          throw err;
        },
        terminationSink: sink,
        log: () => {},
        logError: () => {},
      });
      expect(code).toBe(1);
    }

    const noDbCode = await runReviewerMigrationScript({
      env: makeReviewerJobEnv({ [MIGRATION_JOB_DATABASE_ENV_VAR]: undefined }),
      argv: REVIEWER_ARGV,
      resolveLocalMigrationLogin: () => null,
      createMigrationDb: () => makeFakeDb(),
      applyMigrations: async () => {},
      terminationSink: sink,
      log: () => {},
      logError: () => {},
    });
    expect(noDbCode).toBe(1);

    const okCode = await runReviewerMigrationScript({
      env: makeReviewerJobEnv(),
      argv: REVIEWER_ARGV,
      resolveLocalMigrationLogin: () => null,
      createMigrationDb: () => makeFakeDb(),
      applyMigrations: async () => {},
      terminationSink: sink,
      log: () => {},
      logError: () => {},
    });
    expect(okCode).toBe(0);
    expect(written).toEqual([]);
  });

  test("stays silent in normal chart, local login, and non-Job contexts", async () => {
    const written: string[] = [];
    const sink: TerminationMessageSink = {
      write(payload) {
        written.push(payload);
        return { written: true, bytesWritten: Buffer.byteLength(payload, "utf8") };
      },
    };
    const throwApproval = async () => {
      throw new MigrationApprovalRequiredError("needs approval", [DROP_COLUMN_TAG]);
    };

    // Normal reviewer Deployment chart environment
    expect(
      await runReviewerMigrationScript({
        env: makeReviewerJobEnv({
          MINSKY_PERSISTENCE_POSTGRES_TLS_DIR: "/run/db-tls",
          MINSKY_LOG_MODE: "STRUCTURED",
          MINSKY_REVIEWER_MIGRATIONS: "verify",
          REVIEWER_DRAIN_TIMEOUT_MS: "280000",
        }),
        argv: REVIEWER_ARGV,
        resolveLocalMigrationLogin: () => null,
        createMigrationDb: () => makeFakeDb(),
        applyMigrations: throwApproval,
        terminationSink: sink,
        log: () => {},
        logError: () => {},
      })
    ).toBe(1);

    // Local CLI login override
    expect(
      await runReviewerMigrationScript({
        env: makeReviewerJobEnv(),
        argv: REVIEWER_ARGV,
        resolveLocalMigrationLogin: () => ({
          url: FAKE_DB_URL,
          tlsDir: "/tmp/local-tls",
        }),
        createMigrationDb: () => makeFakeDb(),
        applyMigrations: throwApproval,
        terminationSink: sink,
        log: () => {},
        logError: () => {},
      })
    ).toBe(1);

    // Non-Job DB variable
    expect(
      await runReviewerMigrationScript({
        env: makeReviewerJobEnv({
          [MIGRATION_JOB_DATABASE_ENV_VAR]: undefined,
          DATABASE_URL: FAKE_DB_URL,
        }),
        argv: REVIEWER_ARGV,
        resolveLocalMigrationLogin: () => null,
        createMigrationDb: () => makeFakeDb(),
        applyMigrations: throwApproval,
        terminationSink: sink,
        log: () => {},
        logError: () => {},
      })
    ).toBe(1);

    expect(written).toEqual([]);
  });

  test("logs the full MigrationRefusedError text without log-summary truncation", async () => {
    const tailMarker = "OPERATOR_TAIL_MARKER";
    const longMessage = `${"pending-metadata-".repeat(140)}${tailMarker}`;
    expect(longMessage.length).toBeGreaterThan(2000);

    const logged: string[] = [];
    const exitCode = await runReviewerMigrationScript({
      env: makeReviewerJobEnv(),
      argv: REVIEWER_ARGV,
      resolveLocalMigrationLogin: () => null,
      createMigrationDb: () => makeFakeDb(),
      applyMigrations: async () => {
        throw new MigrationRefusedError(longMessage);
      },
      terminationSink: { write: () => ({ written: true, bytesWritten: 1 }) },
      log: () => {},
      logError: (line) => logged.push(line),
    });

    expect(exitCode).toBe(1);
    expect(logged).toHaveLength(1);
    const loggedLine = logged[0];
    if (loggedLine === undefined) {
      throw new Error("expected one log line");
    }
    expect(loggedLine).toContain(tailMarker);
    expect(loggedLine.length).toBeGreaterThan(longMessage.length);
  });

  test("preserves exit code 1 when the termination sink fails or throws", async () => {
    const failedSinkExit = await runReviewerMigrationScript({
      env: makeReviewerJobEnv(),
      argv: REVIEWER_ARGV,
      resolveLocalMigrationLogin: () => null,
      createMigrationDb: () => makeFakeDb(),
      applyMigrations: async () => {
        throw new MigrationApprovalRequiredError("needs approval", [DROP_COLUMN_TAG]);
      },
      terminationSink: {
        write: () => ({ written: false, reason: "write-failed" }),
      },
      log: () => {},
      logError: () => {},
    });
    expect(failedSinkExit).toBe(1);

    const throwingSinkExit = await runReviewerMigrationScript({
      env: makeReviewerJobEnv(),
      argv: REVIEWER_ARGV,
      resolveLocalMigrationLogin: () => null,
      createMigrationDb: () => makeFakeDb(),
      applyMigrations: async () => {
        throw new MigrationApprovalRequiredError("needs approval", [DROP_COLUMN_TAG]);
      },
      terminationSink: {
        write: () => {
          throw new Error("EACCES");
        },
      },
      log: () => {},
      logError: () => {},
    });
    expect(throwingSinkExit).toBe(1);
  });
});
