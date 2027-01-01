/**
 * The parts of `guarded-migrate.ts` that decide without a database. What needs a
 * real server (lock, limits, the operator's yes) is in
 * `tests/integration/guarded-migrate.integration.test.ts`.
 */
import { describe, expect, test } from "bun:test";
import {
  applyMigrationsGuarded,
  formatApprovalMetadata,
  formatJudgedMigrations,
  formatLedgerComparison,
  inspectMigrationHistory,
  judgeMigrationFiles,
  MIGRATION_LIMITS,
  MigrationApprovalRequiredError,
  MigrationRefusedError,
  planMigrations,
  type LedgerRow,
  type MigrationClient,
  type MigrationFile,
} from "./guarded-migrate";

const file = (tag: string, folderMillis: number): MigrationFile => ({
  tag,
  hash: `hash-of-${tag}`,
  folderMillis,
  statements: [],
  text: "",
});
const row = (tag: string, createdAt: number | string) => ({
  hash: `hash-of-${tag}`,
  created_at: createdAt,
});
const tags = (files: MigrationFile[]) => files.map((entry) => entry.tag);

describe("planMigrations", () => {
  const files = [file("0000", 100), file("0001", 200), file("0002", 300)];

  test("an empty ledger leaves everything pending", () => {
    const plan = planMigrations(files, []);
    expect(tags(plan.pending)).toEqual(["0000", "0001", "0002"]);
    expect(plan.skipped).toEqual([]);
  });

  test("pending is what is dated after the newest ledger row, as drizzle decides it", () => {
    const plan = planMigrations(files, [row("0000", "100"), row("0001", "200")]);
    expect(tags(plan.pending)).toEqual(["0002"]);
    expect(plan.skipped).toEqual([]);
    expect(plan.newerInLedger).toBe(0);
  });

  test("a file that is not in the ledger but dated before its newest row would be skipped", () => {
    const plan = planMigrations(files, [row("0000", 100), row("0002", 300)]);
    expect(plan.pending).toEqual([]);
    expect(tags(plan.skipped)).toEqual(["0001"]);
  });

  test("a file whose date is in the ledger with another hash was applied and then edited", () => {
    const plan = planMigrations(files, [row("0000", 100), row("other", 200), row("0002", 300)]);
    expect(tags(plan.edited)).toEqual(["0001"]);
    expect(plan.skipped).toEqual([]);
    expect(plan.newerInLedger).toBe(0);
  });

  test("going back: ledger rows that this version does not know are neither pending nor skipped", () => {
    const older = files.slice(0, 2);
    const plan = planMigrations(older, [row("0000", 100), row("0001", 200), row("0002", 300)]);
    expect(plan).toEqual({ pending: [], skipped: [], edited: [], newerInLedger: 1 });
    expect(
      formatLedgerComparison(older, [row("0000", 100), row("0001", 200), row("0002", 300)], "l")
    ).toBe(
      "Ledger and files agree: l has all 2 migration(s). It also has 1 newer one(s) that " +
        "this version does not know, from a newer version of Minsky. That is fine."
    );
  });
});

describe("preview and execution use the same default", () => {
  test("an unreadable migration cannot establish a fresh install on an empty ledger", async () => {
    const files = [{ ...file("0000", 1), text: "CREATE TABLE t (id int); invalid sql;" }];
    expect(await inspectMigrationHistory({ unsafe: async () => [] }, files, [])).toEqual({
      treeTables: null,
      isNew: false,
      requiresReplayApproval: true,
    });
  });

  test("only an empty ledger beside existing tree tables forces approval of additions", async () => {
    const files = [{ ...file("0000", 1), text: "CREATE TABLE t (id int);" }];
    const populated = { unsafe: async () => [{ namespace: "public", relation: "t" }] };
    const empty = { unsafe: async () => [] };
    const lost = await inspectMigrationHistory(populated, files, []);
    expect(lost).toMatchObject({ isNew: false, requiresReplayApproval: true });
    expect(await inspectMigrationHistory(empty, files, [])).toMatchObject({
      isNew: true,
      requiresReplayApproval: false,
    });
    expect(await inspectMigrationHistory(populated, files, [row("0000", 1)])).toMatchObject({
      isNew: false,
      requiresReplayApproval: false,
    });
    expect(await inspectMigrationHistory(populated, files, [], true)).toMatchObject({
      isNew: true,
      requiresReplayApproval: false,
    });
  });

  test("empty-ledger detection does not assume unqualified tables live in public", async () => {
    const files = [
      { ...file("0000", 1), text: 'CREATE TABLE t(a int); CREATE TABLE "a.b"."c.d"(a int);' },
    ];
    const observed: unknown[] = [];
    const tx = {
      async unsafe(_query: string, parameters?: string[]) {
        if (parameters?.[0]) observed.push(...JSON.parse(parameters[0]));
        return [{ namespace: "private", relation: "t" }];
      },
    };
    const history = await inspectMigrationHistory(tx, files, []);
    expect(observed).toEqual([
      { schema: null, name: "t" },
      { schema: "a.b", name: "c.d" },
    ]);
    expect(history).toEqual({
      treeTables: ['"private"."t"'],
      isNew: false,
      requiresReplayApproval: true,
    });
  });

  test("catalog precedence matters only for statements relying on a bare built-in", async () => {
    const bare = { ...file("0001", 1), text: "ALTER TABLE t ADD COLUMN c jsonb;" };
    const fixed = { ...file("0002", 2), text: "ALTER TABLE t ADD COLUMN d pg_catalog.jsonb;" };
    const files = [bare, fixed];
    const unresolved = await judgeMigrationFiles(files, files);
    expect(unresolved.map((entry) => entry.judgment.needsApproval)).toEqual([true, false]);
    const resolved = await judgeMigrationFiles(files, files, undefined, true);
    expect(resolved.map((entry) => entry.judgment.needsApproval)).toEqual([false, false]);
    expect(resolved.map((entry) => entry.requiresCatalogFirst)).toEqual([true, undefined]);
    const strict = await judgeMigrationFiles(files, files, [], true);
    expect(strict.map((entry) => entry.judgment.needsApproval)).toEqual([true, true]);
  });

  test("only the actual default class of every key can establish a plain index", async () => {
    const query = 'CREATE INDEX i ON "a.b"."t""1" (a, b DESC) WHERE a IS NOT NULL;';
    const files = [
      query,
      "CREATE INDEX i ON t (a custom_ops);",
      "CREATE INDEX i ON t USING custom_build (a);",
      "ALTER TABLE t ADD UNIQUE (a);",
      "CREATE INDEX i ON t (a); CREATE INDEX j ON t (b);",
    ].map((text, i) => ({ ...file(String(i), i), text }));
    const calls: string[][] = [];
    const tx = {
      unsafe: async (sql: string, args?: string[]) => {
        expect(sql).toContain("pg_catalog.pg_opclass");
        expect(sql).not.toContain("a.b");
        calls.push(args ?? []);
        return [{ proven: true }];
      },
    };
    const yes = await judgeMigrationFiles(files, files, undefined, true, tx);
    expect(yes.map((item) => item.judgment.needsApproval)).toEqual([
      false,
      true,
      true,
      false,
      true,
    ]);
    expect(calls).toEqual([
      ['"a.b"."t""1"', '["a","b"]'],
      ['"t"', '["a"]'],
      ['"t"', '["a"]'],
    ]);
    expect(yes[0]?.indexChecks).toEqual([
      { schema: "a.b", name: 't"1', columns: ["a", "b"], piece: 0 },
    ]);
    const no = await judgeMigrationFiles(files, files, undefined, true, {
      unsafe: async () => [{ proven: false }],
    });
    expect(no.every((item) => item.judgment.needsApproval)).toBe(true);
    const offline = await judgeMigrationFiles(files, files, undefined, true);
    expect(offline.every((item) => item.judgment.needsApproval)).toBe(true);
  });

  test("the ordinary-index exemption cannot assume a bare name is the new table", async () => {
    const text = "CREATE TABLE t (id int); ALTER TABLE t ADD COLUMN a int; CREATE INDEX i ON t(a);";
    const files = [{ ...file("0001", 1), text }];
    const [entry] = await judgeMigrationFiles(files, files, undefined, true);
    expect(entry?.judgment.needsApproval).toBe(true);
    expect(entry?.judgment.reasons.map((reason) => reason.statement)).toEqual([
      "CREATE INDEX i ON t(a)",
    ]);
  });

  test("only the UPDATE in a mixed file needs a yes, and only its file needs metadata", async () => {
    const addition = {
      ...file("0001", 1),
      // A qualified declaration binds the later default index to its built-in column.
      text: "CREATE TABLE public.t (id int); ALTER TABLE public.t ADD COLUMN a int; CREATE INDEX i ON public.t(a);",
    };
    const mixed = {
      ...file("0002", 2),
      text: "ALTER TABLE t ADD COLUMN b text; UPDATE t SET b = 'filled';",
    };
    const files = [addition, mixed];
    // Under the normal catalog path text is a proven built-in. The UPDATE still asks.
    const judged = await judgeMigrationFiles(files, files, undefined, true);
    expect(judged.map(({ judgment }) => judgment)).toEqual([
      { needsApproval: false, reasons: [] },
      {
        needsApproval: true,
        reasons: [
          {
            kind: "touches-data",
            reason: "updates stored rows",
            statement: "UPDATE t SET b = 'filled'",
          },
        ],
      },
    ]);
    const needing = judged.filter((entry) => entry.judgment.needsApproval);
    expect(JSON.parse(formatApprovalMetadata(needing.map((entry) => entry.file)))).toEqual({
      migrationApproval: { migrations: [{ tag: mixed.tag, hash: mixed.hash }] },
    });
  });
});

describe("what the operator reads", () => {
  test("the comparison names what the ledger lacks", () => {
    expect(formatLedgerComparison([file("0000", 100)], [], "l")).toBe(
      "Ledger and files DIFFER: l lacks 0000."
    );
  });

  test("the metadata for the ask names each migration by tag and hash", () => {
    expect(JSON.parse(formatApprovalMetadata([file("0007_x", 1)]))).toEqual({
      migrationApproval: { migrations: [{ tag: "0007_x", hash: "hash-of-0007_x" }] },
    });
  });

  test("each pending migration is listed with its verdict, the reason and the statement", () => {
    const lines = formatJudgedMigrations([
      { file: file("0001", 1), judgment: { needsApproval: false, reasons: [] } },
      {
        file: file("0002", 2),
        judgment: {
          needsApproval: true,
          reasons: [
            {
              kind: "touches-data",
              reason: "drops the column b",
              statement: "ALTER TABLE t DROP COLUMN b",
            },
          ],
        },
      },
    ]);
    expect(lines).toEqual([
      "  - 0001.sql: goes in by itself",
      "  - 0002.sql: needs the operator's yes",
      "      because it drops the column b:",
      "        ALTER TABLE t DROP COLUMN b",
    ]);
  });

  test("the limits are 5 seconds for a table, three tries, and 60 seconds in total", () => {
    expect(MIGRATION_LIMITS).toMatchObject({
      tableWaitMs: 5_000,
      tableWaitTries: 3,
      totalMs: 60_000,
    });
    expect(MIGRATION_LIMITS.runLockMarginMs).toBeGreaterThan(0);
  });
});

describe("applyMigrationsGuarded missing-approval typed failure", () => {
  const TREE = {
    sourceDir: "packages/domain/src/storage/migrations/pg",
    ledgerTable: "__drizzle_migrations",
    applyCommand: "minsky persistence migrate --execute",
  };
  const TARGET = "db.local:5432/minsky";
  const SQL_INIT = "CREATE TABLE public.t (id int);";
  const SQL_DROP_A = "ALTER TABLE public.t DROP COLUMN a;";
  const SQL_DROP_B = "ALTER TABLE public.t DROP COLUMN b;";
  const TAG_REWRITE = "0004_rewrite-data";

  interface FakeAskRow {
    id: string;
    kind: string;
    state: string;
    title: string | null;
    question: string | null;
    response: { responder: string; payload: { approved: boolean } } | null;
    metadata: Record<string, unknown> | null;
  }

  function approvedAsk(
    id: string,
    title: string,
    migrations: { tag: string; hash: string }[]
  ): FakeAskRow {
    return {
      id,
      kind: "authorization.approve",
      state: "responded",
      title,
      question: null,
      response: { responder: "operator", payload: { approved: true } },
      metadata: { migrationApproval: { migrations } },
    };
  }

  function makeMigrationFile(tag: string, folderMillis: number, sqlText: string): MigrationFile {
    return {
      tag,
      hash: `hash-${tag}`,
      folderMillis,
      statements: [sqlText],
      text: sqlText,
    };
  }

  function makeFakeClient(config: {
    ledger?: LedgerRow[];
    asks?: FakeAskRow[];
    failFindApprovals?: Error;
    onLock?: () => void;
    onStatement?: (query: string) => void;
    catalogPrecedence?: boolean | (() => boolean);
    indexProven?: boolean | (() => boolean);
    runLockHeld?: boolean;
  }): { client: MigrationClient; appliedQueries: string[] } {
    const ledger: LedgerRow[] = [...(config.ledger ?? [])];
    const appliedQueries: string[] = [];
    const resolveCatalog = () =>
      typeof config.catalogPrecedence === "function"
        ? config.catalogPrecedence()
        : (config.catalogPrecedence ?? true);
    const resolveIndexProven = () =>
      typeof config.indexProven === "function"
        ? config.indexProven()
        : (config.indexProven ?? true);

    const exec = async (query: string): Promise<unknown> => {
      if (query.includes("pg_locks")) {
        return [{ held: config.runLockHeld ?? false }];
      }
      if (query.includes("to_regclass('public.asks')")) {
        if (config.failFindApprovals) throw config.failFindApprovals;
        return [{ exists: true }];
      }
      if (query.includes("FROM public.asks")) {
        if (config.failFindApprovals) throw config.failFindApprovals;
        return config.asks ?? [];
      }
      if (query.includes("current_setting('statement_timeout')")) {
        return [{ value: "0" }];
      }
      if (query.includes("pg_advisory_xact_lock")) {
        config.onLock?.();
        return [];
      }
      if (query.includes("SELECT hash, created_at FROM")) {
        return [...ledger];
      }
      if (query.includes("current_setting('cluster_name')")) {
        return [{ name: "" }];
      }
      if (query.includes("pg_catalog.current_schemas(true)")) {
        return [{ first_schema: resolveCatalog() ? "pg_catalog" : "public" }];
      }
      if (query.includes("pg_catalog.pg_opclass")) {
        return [{ proven: resolveIndexProven() }];
      }
      if (query.includes("INSERT INTO")) {
        const match = /VALUES \('([^']+)', (\d+)\)/.exec(query);
        if (match?.[1] && match[2]) {
          ledger.push({ hash: match[1], created_at: Number(match[2]) });
        }
        return [];
      }
      if (
        query.startsWith("SET LOCAL ") ||
        query.startsWith("CREATE SCHEMA ") ||
        query.startsWith('CREATE TABLE IF NOT EXISTS "drizzle"') ||
        query.startsWith("LOCK TABLE ONLY ")
      ) {
        return [];
      }
      appliedQueries.push(query);
      config.onStatement?.(query);
      return [];
    };

    const client: MigrationClient = {
      unsafe: exec,
      begin: async (fn) => fn({ unsafe: exec }),
    };
    return { client, appliedQueries };
  }

  async function runGuarded(
    client: MigrationClient,
    files: MigrationFile[],
    overrides?: { limits?: Partial<typeof MIGRATION_LIMITS>; now?: () => number }
  ) {
    return applyMigrationsGuarded(client, {
      migrationsFolder: "/fake/migrations",
      tree: TREE,
      target: TARGET,
      say: () => {},
      readTree: () => files,
      sleep: async () => {},
      ...overrides,
    });
  }

  test("throws MigrationApprovalRequiredError with only validated missing tags in journal order", async () => {
    const applied = makeMigrationFile("0000_init", 100, SQL_INIT);
    const free = makeMigrationFile("0001_add_col", 200, "ALTER TABLE public.t ADD COLUMN c text;");
    const approved = makeMigrationFile("0002_drop_a", 300, SQL_DROP_A);
    const staleHash = makeMigrationFile("0003_drop_b", 400, SQL_DROP_B);
    const missing = makeMigrationFile(TAG_REWRITE, 500, "UPDATE public.t SET c = 'updated';");
    const files = [applied, free, approved, staleHash, missing];

    const { client } = makeFakeClient({
      ledger: [{ hash: applied.hash, created_at: applied.folderMillis }],
      asks: [
        approvedAsk("ask-1", "Approve 0002_drop_a", [{ tag: approved.tag, hash: approved.hash }]),
        approvedAsk("ask-2", "Approve 0003_drop_b", [{ tag: staleHash.tag, hash: "stale-hash" }]),
        // Unrelated unread ask (metadata names a tag absent from title/question) + unread for missing
        approvedAsk("ask-3", "Unrelated title", [
          { tag: "9999_unrelated", hash: "other" },
          { tag: missing.tag, hash: missing.hash },
        ]),
      ],
    });

    let caught: unknown;
    try {
      await runGuarded(client, files);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(MigrationRefusedError);
    expect(caught).toBeInstanceOf(MigrationApprovalRequiredError);
    const approvalErr = caught as MigrationApprovalRequiredError;
    expect(approvalErr.missingApprovalTags).toEqual(["0003_drop_b", TAG_REWRITE]);
    expect(approvalErr.message).toContain("0003_drop_b");
    expect(approvalErr.message).toContain(TAG_REWRITE);
  });

  test("falls back to plain MigrationRefusedError when any missing tag is malformed or duplicated", async () => {
    const applied = makeMigrationFile("0000_init", 100, SQL_INIT);
    const valid = makeMigrationFile("0001_drop_a", 200, SQL_DROP_A);
    const malformed = makeMigrationFile("bad-tag", 300, SQL_DROP_B);

    const { client: malformedClient } = makeFakeClient({
      ledger: [{ hash: applied.hash, created_at: applied.folderMillis }],
    });
    let malformedErr: unknown;
    try {
      await runGuarded(malformedClient, [applied, valid, malformed]);
    } catch (error) {
      malformedErr = error;
    }
    expect(malformedErr).toBeInstanceOf(MigrationRefusedError);
    expect(malformedErr).not.toBeInstanceOf(MigrationApprovalRequiredError);

    const dupA = makeMigrationFile("0001_drop_a", 200, SQL_DROP_A);
    const dupB = makeMigrationFile("0001_drop_a", 300, SQL_DROP_B);
    const { client: dupClient } = makeFakeClient({
      ledger: [{ hash: applied.hash, created_at: applied.folderMillis }],
    });
    let dupErr: unknown;
    try {
      await runGuarded(dupClient, [applied, dupA, dupB]);
    } catch (error) {
      dupErr = error;
    }
    expect(dupErr).toBeInstanceOf(MigrationRefusedError);
    expect(dupErr).not.toBeInstanceOf(MigrationApprovalRequiredError);
  });

  test("other refusals and read failures never produce MigrationApprovalRequiredError", async () => {
    const f0 = makeMigrationFile("0000_init", 100, SQL_INIT);
    const f1 = makeMigrationFile("0001_add_a", 200, "ALTER TABLE public.t ADD COLUMN a text;");
    const f2 = makeMigrationFile("0002_add_b", 300, "ALTER TABLE public.t ADD COLUMN b text;");

    // 1. Skipped migration
    const skipped = makeFakeClient({ ledger: [{ hash: f2.hash, created_at: f2.folderMillis }] });
    await expect(runGuarded(skipped.client, [f0, f1, f2])).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MigrationRefusedError && !(err instanceof MigrationApprovalRequiredError)
    );

    // 2. Edited migration
    const edited = makeFakeClient({
      ledger: [
        { hash: f0.hash, created_at: f0.folderMillis },
        { hash: "different-hash", created_at: f1.folderMillis },
      ],
    });
    await expect(runGuarded(edited.client, [f0, f1])).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MigrationRefusedError && !(err instanceof MigrationApprovalRequiredError)
    );

    // 3. Run lock timeout (55P03 while waiting for run lock)
    const lockTimeout = makeFakeClient({
      ledger: [{ hash: f0.hash, created_at: f0.folderMillis }],
      onLock: () => {
        throw Object.assign(new Error("lock timeout"), { code: "55P03" });
      },
    });
    await expect(runGuarded(lockTimeout.client, [f0, f1])).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MigrationRefusedError && !(err instanceof MigrationApprovalRequiredError)
    );

    // 4. Cancellation while waiting for run lock (57014)
    const cancelled = makeFakeClient({
      ledger: [{ hash: f0.hash, created_at: f0.folderMillis }],
      onLock: () => {
        throw Object.assign(new Error("canceled"), { code: "57014" });
      },
    });
    await expect(runGuarded(cancelled.client, [f0, f1])).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MigrationRefusedError && !(err instanceof MigrationApprovalRequiredError)
    );

    // 5. Execution timeout (57014 during statement)
    const stmtTimeout = makeFakeClient({
      ledger: [{ hash: f0.hash, created_at: f0.folderMillis }],
      onStatement: () => {
        throw Object.assign(new Error("statement timeout"), { code: "57014" });
      },
    });
    await expect(runGuarded(stmtTimeout.client, [f0, f1])).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MigrationRefusedError && !(err instanceof MigrationApprovalRequiredError)
    );

    // 6. Search-path drift before executing a catalog-dependent statement
    let catalogChecks = 0;
    const drift = makeFakeClient({
      ledger: [{ hash: f0.hash, created_at: f0.folderMillis }],
      catalogPrecedence: () => ++catalogChecks === 1,
    });
    await expect(runGuarded(drift.client, [f0, f1])).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MigrationRefusedError && !(err instanceof MigrationApprovalRequiredError)
    );

    // 7. Index comparison check fails under table lock
    let indexChecks = 0;
    const indexFile = makeMigrationFile("0003_idx", 400, "CREATE INDEX idx_t_a ON public.t (a);");
    const indexDrift = makeFakeClient({
      ledger: [{ hash: f0.hash, created_at: f0.folderMillis }],
      indexProven: () => ++indexChecks === 1,
    });
    await expect(runGuarded(indexDrift.client, [f0, indexFile])).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MigrationRefusedError && !(err instanceof MigrationApprovalRequiredError)
    );

    // 8. Unreadable approvals table propagates original error
    const dropFile = makeMigrationFile("0004_drop", 500, SQL_DROP_A);
    const unreadable = makeFakeClient({
      ledger: [{ hash: f0.hash, created_at: f0.folderMillis }],
      failFindApprovals: new Error("permission denied for table asks"),
    });
    await expect(runGuarded(unreadable.client, [f0, dropFile])).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof Error &&
        err.message === "permission denied for table asks" &&
        !(err instanceof MigrationRefusedError)
    );
  });

  test("succeeds without throwing when approved or approval-free", async () => {
    const f0 = makeMigrationFile("0000_init", 100, SQL_INIT);
    const dropFile = makeMigrationFile("0001_drop_a", 200, SQL_DROP_A);
    const { client } = makeFakeClient({
      ledger: [{ hash: f0.hash, created_at: f0.folderMillis }],
      asks: [
        approvedAsk("ask-ok", "Approve 0001_drop_a", [{ tag: dropFile.tag, hash: dropFile.hash }]),
      ],
    });

    const result = await runGuarded(client, [f0, dropFile]);
    expect(result.applied).toEqual(["0001_drop_a"]);
  });
});
