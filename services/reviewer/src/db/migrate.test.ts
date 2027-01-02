/**
 * Tests for mt#1967's post-migration self-check.
 *
 * The integration test that exercises applyMigrations() end-to-end against
 * a real Postgres is out of scope for unit tests (covered by the
 * reconcile-schema.ts script's dry-run path). These unit tests pin the
 * exported contract — REVIEWER_EXPECTED_TABLES, the dedicated table name,
 * and the verifyExpectedTables() behavior against a stub DB.
 */

import { describe, test, expect } from "bun:test";
import { PgDialect } from "drizzle-orm/pg-core";
import {
  REVIEWER_EXPECTED_TABLES,
  REVIEWER_MIGRATIONS_TABLE,
  REVIEWER_MIGRATIONS_SCHEMA,
  REVIEWER_TABLES_SCHEMA,
  buildExpectedTablesQuery,
  verifyExpectedTables,
  parseMigrationsMode,
  verifyMigrations,
  prepareReviewerDatabase,
} from "./migrate";
import type { MigrationMeta } from "drizzle-orm/migrator";
import type { ReviewerDb } from "./client";

/**
 * Build a minimal stub DB whose `execute()` returns a configurable result
 * set. Only the columns verifyExpectedTables() reads (`tablename`) need
 * to be present.
 */
function stubDbReturning(rows: { tablename: string }[]): ReviewerDb {
  return {
    execute: async (_query: unknown) => rows,
  } as unknown as ReviewerDb;
}

describe("mt#1967 self-check exports", () => {
  test("REVIEWER_EXPECTED_TABLES lists all reviewer tables in migration order", () => {
    expect(REVIEWER_EXPECTED_TABLES).toEqual([
      "reviewer_convergence_metrics",
      "reviewer_webhook_events",
      "reviewer_inflight_reviews",
      "review_timing",
      "reviewer_submission_failures",
      "reviewer_findings",
      "reviewer_pass_evidence",
    ]);
  });

  test("REVIEWER_MIGRATIONS_TABLE is the service-scoped tracking table", () => {
    // The dedicated name is the load-bearing fix; main Minsky uses the
    // default `__drizzle_migrations`. Renaming this constant breaks the
    // silent-skip fix unless the new name is also reflected in the
    // production tracking table.
    expect(REVIEWER_MIGRATIONS_TABLE).toBe("__drizzle_migrations_reviewer");
  });

  test("REVIEWER_MIGRATIONS_SCHEMA stays in the drizzle schema (table name is the discriminator)", () => {
    expect(REVIEWER_MIGRATIONS_SCHEMA).toBe("drizzle");
  });
});

describe("mt#1967 verifyExpectedTables", () => {
  test("resolves silently when all expected tables are present", async () => {
    const db = stubDbReturning(REVIEWER_EXPECTED_TABLES.map((tablename) => ({ tablename })));
    // Should not throw.
    await verifyExpectedTables(db);
  });

  test("throws with structured message when one expected table is missing", async () => {
    // Simulate missing reviewer_webhook_events specifically — the mt#1967
    // originating case (42P01 on insert into that table).
    const db = stubDbReturning([
      { tablename: "reviewer_convergence_metrics" },
      { tablename: "reviewer_inflight_reviews" },
      { tablename: "review_timing" },
      { tablename: "reviewer_submission_failures" },
      { tablename: "reviewer_findings" },
      { tablename: "reviewer_pass_evidence" },
    ]);
    await expect(verifyExpectedTables(db)).rejects.toThrow(/self-check FAILED/);
    await expect(verifyExpectedTables(db)).rejects.toThrow(/1 expected/);
    await expect(verifyExpectedTables(db)).rejects.toThrow(/reviewer_webhook_events/);
    // Diagnostic must point operators at the tracking table and runbook.
    await expect(verifyExpectedTables(db)).rejects.toThrow(new RegExp(REVIEWER_MIGRATIONS_TABLE));
    await expect(verifyExpectedTables(db)).rejects.toThrow(/services\/reviewer\/DEPLOY\.md/);
  });

  test("throws listing all missing tables when none are present (fresh DB case)", async () => {
    const db = stubDbReturning([]);
    // The evidence table joins the six existing tables.
    await expect(verifyExpectedTables(db)).rejects.toThrow(/7 expected/);
    for (const expectedTable of REVIEWER_EXPECTED_TABLES) {
      await expect(verifyExpectedTables(db)).rejects.toThrow(new RegExp(expectedTable));
    }
  });
});

describe("mt#2008 buildExpectedTablesQuery SQL shape", () => {
  // Regression coverage for the production crash on commit fb96637a33 / mt#1967
  // (PR #1197): drizzle-orm's `sql` template spreads a JS array passed inside
  // `ANY(${arr})` into separate parameters with surrounding parens, producing
  // `ANY(($2, $3, $4))`. PostgreSQL interprets the inner parens as a record /
  // composite type (not an array), rejects the query (42601), the reviewer
  // service's migrate handler throws, server.ts exits 1, Railway respawns,
  // and the service crash-loops. The fix switches to `IN (...)` with
  // `sql.join` so the compiled SQL is unambiguously valid Postgres.
  const dialect = new PgDialect();

  test("compiled SQL uses IN (...) form, never ANY((...))", () => {
    const compiled = dialect.sqlToQuery(
      buildExpectedTablesQuery(REVIEWER_TABLES_SCHEMA, REVIEWER_EXPECTED_TABLES)
    );
    // The pre-mt#2008 bug pattern: `ANY(($2, $3, ...))` — the doubled
    // open-paren is what PostgreSQL reads as a record/composite type.
    expect(compiled.sql).not.toMatch(/ANY\s*\(\s*\(/);
    // The fix pattern: `IN ($2, $3, $4)`.
    expect(compiled.sql).toMatch(/tablename\s+IN\s*\(\s*\$/);
  });

  test("schema + every expected table name appears in the parameter list", () => {
    const compiled = dialect.sqlToQuery(
      buildExpectedTablesQuery(REVIEWER_TABLES_SCHEMA, REVIEWER_EXPECTED_TABLES)
    );
    // 1 schema param + N table params = N+1 total.
    expect(compiled.params).toHaveLength(1 + REVIEWER_EXPECTED_TABLES.length);
    expect(compiled.params[0]).toBe(REVIEWER_TABLES_SCHEMA);
    for (const expectedTable of REVIEWER_EXPECTED_TABLES) {
      expect(compiled.params).toContain(expectedTable);
    }
  });

  test("regression: compiled SQL does NOT match the pre-mt#2008 ANY(record) shape", () => {
    // Belt-and-suspenders: the exact failing-query pattern observed in the
    // 2026-05-21 production Railway logs was
    //   `tablename = ANY(($2, $3, $4))`
    // — equality + record-type-as-ANY-operand. Assert neither component is
    // present.
    const compiled = dialect.sqlToQuery(
      buildExpectedTablesQuery(REVIEWER_TABLES_SCHEMA, REVIEWER_EXPECTED_TABLES)
    );
    expect(compiled.sql).not.toMatch(/tablename\s*=\s*ANY/);
    expect(compiled.sql).not.toMatch(/ANY\s*\(\s*\(\s*\$/);
  });
});

// ---------------------------------------------------------------------------
// MINSKY_REVIEWER_MIGRATIONS=verify (pre-migrated installations)
// ---------------------------------------------------------------------------

const BUNDLED: MigrationMeta[] = [
  { sql: ["a"], folderMillis: 1000, hash: "hash-a", bps: true },
  { sql: ["b"], folderMillis: 2000, hash: "hash-b", bps: true },
];

type LedgerRow = { hash: string; created_at: string | number };
const LEDGER_OK: LedgerRow[] = [
  { hash: "hash-a", created_at: "1000" },
  { hash: "hash-b", created_at: "2000" },
];

/** Stub DB recording every statement; routes ledger vs pg_tables reads. */
function recordingDb(opts: { ledger?: LedgerRow[]; tables?: string[]; ledgerError?: Error }) {
  const statements: string[] = [];
  const dialect = new PgDialect();
  const db = {
    execute: async (query: Parameters<PgDialect["sqlToQuery"]>[0]) => {
      const text = dialect.sqlToQuery(query).sql;
      statements.push(text);
      if (text.includes("pg_tables")) {
        return (opts.tables ?? [...REVIEWER_EXPECTED_TABLES]).map((tablename) => ({ tablename }));
      }
      if (opts.ledgerError) throw opts.ledgerError;
      return opts.ledger ?? LEDGER_OK;
    },
  } as unknown as ReviewerDb;
  return { db, statements };
}

describe("parseMigrationsMode", () => {
  test("unset means apply (current behavior preserved)", () => {
    expect(parseMigrationsMode(undefined)).toBe("apply");
  });

  test("verify is recognized", () => {
    expect(parseMigrationsMode("verify")).toBe("verify");
    expect(parseMigrationsMode("report")).toBe("report");
  });

  test("unknown and empty values are rejected", () => {
    for (const bad of ["", "VERIFY", "skip", "true", "1", " verify"]) {
      expect(() => parseMigrationsMode(bad)).toThrow(/MINSKY_REVIEWER_MIGRATIONS/);
    }
  });
});

describe("verifyMigrations", () => {
  test("an empty bundled journal cannot validate an empty ledger", async () => {
    const { db } = recordingDb({ ledger: [] });
    await expect(verifyMigrations(db, [])).rejects.toThrow(/empty/);
  });

  test("a ledger timestamp must be an integer or its exact decimal text", async () => {
    const { db } = recordingDb({
      ledger: [
        { hash: "hash-a", created_at: "1e3" },
        { hash: "hash-b", created_at: 2000 },
      ],
    });
    await expect(verifyMigrations(db, BUNDLED)).rejects.toThrow(/mismatch/);
  });

  test("passes when ledger matches bundled journal exactly and tables exist", async () => {
    const { db } = recordingDb({});
    await verifyMigrations(db, BUNDLED);
  });

  test("rejects pending migrations (ledger shorter than journal)", async () => {
    const { db } = recordingDb({ ledger: LEDGER_OK.slice(0, 1) });
    await expect(verifyMigrations(db, BUNDLED)).rejects.toThrow(/pending/);
  });

  test("rejects an empty ledger", async () => {
    const { db } = recordingDb({ ledger: [] });
    await expect(verifyMigrations(db, BUNDLED)).rejects.toThrow(/pending/);
  });

  test("an older version starts again after a newer one has added a migration", async () => {
    const { db } = recordingDb({
      ledger: [...LEDGER_OK, { hash: "hash-z", created_at: "3000" }],
    });
    expect(await verifyMigrations(db, BUNDLED)).toEqual({ pending: 0, newer: 1 });
  });

  test("a trial start accepts pending migrations, but not a ledger that differs", async () => {
    const pending = recordingDb({ ledger: LEDGER_OK.slice(0, 1), tables: [] });
    const found = await verifyMigrations(pending.db, BUNDLED, "accept");
    expect(found).toEqual({ pending: 1, newer: 0 });
    const other = [{ hash: "other", created_at: "1000" }];
    const differing = recordingDb({ ledger: other });
    await expect(verifyMigrations(differing.db, BUNDLED, "accept")).rejects.toThrow(/mismatch/);
  });

  test("rejects a hash mismatch at the same position", async () => {
    const { db } = recordingDb({
      ledger: [LEDGER_OK[0], { hash: "other", created_at: "2000" }] as LedgerRow[],
    });
    await expect(verifyMigrations(db, BUNDLED)).rejects.toThrow(/mismatch/);
  });

  test("rejects a timestamp mismatch even when hashes match", async () => {
    const { db } = recordingDb({
      ledger: [LEDGER_OK[0], { hash: "hash-b", created_at: "2001" }] as LedgerRow[],
    });
    await expect(verifyMigrations(db, BUNDLED)).rejects.toThrow(/mismatch/);
  });

  test("rejects reordered rows", async () => {
    const { db } = recordingDb({ ledger: [LEDGER_OK[1], LEDGER_OK[0]] as LedgerRow[] });
    await expect(verifyMigrations(db, BUNDLED)).rejects.toThrow(/mismatch/);
  });

  test("rejects a non-numeric timestamp", async () => {
    const { db } = recordingDb({
      ledger: [LEDGER_OK[0], { hash: "hash-b", created_at: "soon" }] as LedgerRow[],
    });
    await expect(verifyMigrations(db, BUNDLED)).rejects.toThrow(/mismatch/);
  });

  test("rejects schema drift (expected table missing) after a clean ledger", async () => {
    const { db } = recordingDb({ tables: REVIEWER_EXPECTED_TABLES.slice(0, 1) });
    await expect(verifyMigrations(db, BUNDLED)).rejects.toThrow(/self-check FAILED/);
  });

  test("ledger read failure is rejected without leaking the driver message", async () => {
    const secret = "postgres://user:hunter2@db.internal:5432/app";
    const { db } = recordingDb({ ledgerError: new Error(`connect failed ${secret}`) });
    let caught: unknown;
    try {
      await verifyMigrations(db, BUNDLED);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    const message = (caught as Error).message;
    expect(message).toMatch(/unreadable/);
    expect(message).not.toContain("hunter2");
    expect(message).not.toContain(secret);
  });

  test("issues only SELECT statements (no DDL, no writes)", async () => {
    const { db, statements } = recordingDb({});
    await verifyMigrations(db, BUNDLED);
    expect(statements.length).toBeGreaterThan(0);
    for (const text of statements) {
      expect(text.trim().toUpperCase().startsWith("SELECT")).toBe(true);
      expect(text).not.toMatch(/\b(CREATE|ALTER|DROP|INSERT|UPDATE|DELETE)\b/i);
    }
  });

  test("reads the dedicated reviewer ledger table", async () => {
    const { db, statements } = recordingDb({});
    await verifyMigrations(db, BUNDLED);
    expect(statements.some((s) => s.includes(REVIEWER_MIGRATIONS_TABLE))).toBe(true);
  });
});

describe("prepareReviewerDatabase", () => {
  function recordingDeps() {
    const calls: string[] = [];
    return {
      calls,
      deps: {
        applyMigrations: async () => {
          calls.push("apply");
        },
        verifyMigrations: async () => {
          calls.push("verify");
          return { pending: 0, newer: 0 };
        },
        reportMigrations: async () => {
          calls.push("report");
          return { pending: 2, newer: 0 };
        },
      },
    };
  }

  test("verify refuses inherited shared migration opt-in before any database work", async () => {
    const { calls, deps } = recordingDeps();
    for (const value of ["true", "1", " YES ", "On"]) {
      await expect(
        prepareReviewerDatabase({} as ReviewerDb, "verify", deps, value)
      ).rejects.toThrow("MINSKY_AUTO_MIGRATE");
    }
    expect(calls).toEqual([]);
  });

  test("unset applies migrations", async () => {
    const { calls, deps } = recordingDeps();
    await prepareReviewerDatabase({} as ReviewerDb, undefined, deps);
    expect(calls).toEqual(["apply"]);
  });

  test("report neither applies nor refuses", async () => {
    const { calls, deps } = recordingDeps();
    // Named as what it is, so that nobody takes a pending migration for a checked schema.
    expect(await prepareReviewerDatabase({} as ReviewerDb, "report", deps)).toEqual({
      ...{ mode: "report", pending: 2, newer: 0 },
    });
    expect(calls).toEqual(["report"]);
  });

  test("verify only verifies and never applies", async () => {
    const { calls, deps } = recordingDeps();
    await prepareReviewerDatabase({} as ReviewerDb, "verify", deps);
    expect(calls).toEqual(["verify"]);
  });

  test("unknown mode rejects before touching the database", async () => {
    const { calls, deps } = recordingDeps();
    await expect(prepareReviewerDatabase({} as ReviewerDb, "bogus", deps)).rejects.toThrow(
      /MINSKY_REVIEWER_MIGRATIONS/
    );
    expect(calls).toEqual([]);
  });

  test("failed verification propagates (caller exits before listening)", async () => {
    await expect(
      prepareReviewerDatabase({} as ReviewerDb, "verify", {
        ...recordingDeps().deps,
        verifyMigrations: async () => {
          throw new Error("drift");
        },
      })
    ).rejects.toThrow(/drift/);
  });
});
