/**
 * The migrate path on a database that nothing marks as a throwaway (mt#6081):
 * the rule, the operator's yes, the run lock, the limits, a skipped migration,
 * going back to an older version, and the Reviewer's tree through the same code.
 *
 * A real server, because locks, time limits and transactions are the facts under
 * test. It is a container from `scripts/lib/throwaway-postgres.ts` that is left
 * unmarked, so it stands in for a live database.
 *
 * Gate: RUN_INTEGRATION_TESTS=1 and RUN_TESTCONTAINER_TESTS=1. The image must be on the
 * machine already. CI names its mirror through GUARD_TEST_POSTGRES_IMAGE.
 *
 *   RUN_INTEGRATION_TESTS=1 RUN_TESTCONTAINER_TESTS=1 \
 *     bun test --preload ./tests/setup.ts --timeout=120000 \
 *       tests/integration/guarded-migrate.integration.test.ts
 */
/* eslint-disable custom/no-real-fs-in-tests -- the command reads real migration files */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import {
  applyMigrationsGuarded,
  formatApprovalMetadata,
  MIGRATION_RUN_LOCK_KEY,
  MigrationRefusedError,
  readMigrationTree,
  type GuardedMigrateOptions,
} from "../../packages/domain/src/persistence/guarded-migrate";
import type { StatementKind } from "../../packages/domain/src/persistence/migration-rule";
import { PGVECTOR_DOCKER_IMAGE } from "../../packages/domain/src/persistence/pgvector-preflight";
import {
  buildPostgresClient,
  withMigrationClient,
} from "../../packages/domain/src/persistence/providers/postgres-provider";
import { runPostgresSchemaMigrations } from "../../packages/domain/src/persistence/postgres-migration-operations";
import {
  MINSKY_MIGRATIONS,
  UNMERGED_MIGRATION_CHECK_OVERRIDE_ENV,
} from "../../packages/domain/src/persistence/unmerged-migration-guard";
import { createReviewerSql } from "../../services/reviewer/src/db/client";
import { applyMigrations, REVIEWER_MIGRATIONS_TABLE } from "../../services/reviewer/src/db/migrate";
import { reviewerSchema } from "../../services/reviewer/src/db/schema";
import {
  newHandle,
  removeThrowawayPostgres,
  startThrowawayPostgres,
} from "../../scripts/lib/throwaway-postgres";

const GATED =
  process.env.RUN_INTEGRATION_TESTS === "1" && process.env.RUN_TESTCONTAINER_TESTS === "1";
const USER = "guarded";
const NEEDS_YES = "needs the operator's yes";
const BASE = { tag: "0000_base", sql: "CREATE TABLE t (a int, b int);" };
const NULLABLE = { tag: "0001_nullable", sql: "ALTER TABLE t ADD COLUMN c text;" };
const DROP = { tag: "0001_drop", sql: "ALTER TABLE t DROP COLUMN b;" };
const ASKS =
  "CREATE TABLE asks (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), kind text, state text, " +
  "title text NOT NULL, question text NOT NULL, response jsonb, metadata jsonb)";

interface Migration {
  tag: string;
  sql: string;
  when?: number;
}

let root: string;
let folders = 0;

/** A migrations folder with exactly these files. Dates rise with the position unless given. */
function folderOf(...migrations: Migration[]): string {
  const folder = join(root, `tree-${++folders}`);
  mkdirSync(join(folder, "meta"), { recursive: true });
  for (const { tag, sql } of migrations) writeFileSync(join(folder, `${tag}.sql`), sql);
  const entries = migrations.map(({ tag, when }, idx) => ({
    idx,
    version: "7",
    when: when ?? 1_700_000_000_000 + idx,
    tag,
    breakpoints: true,
  }));
  writeFileSync(
    join(folder, "meta", "_journal.json"),
    JSON.stringify({ version: "7", dialect: "postgresql", entries })
  );
  return folder;
}

const LOCK_ASKS = "LOCK TABLE asks IN ACCESS EXCLUSIVE MODE";

/** Run the cancellation check only after PostgreSQL confirms the table lock. */
async function withAsksLocked(holder: ReturnType<typeof postgres>, check: () => Promise<void>) {
  const locked = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const held = holder.begin(async (tx) => {
    await tx.unsafe(LOCK_ASKS);
    locked.resolve();
    await release.promise;
  });
  let completion;
  try {
    // BEGIN or LOCK can reject before the signal. The transaction cannot commit until release.
    await Promise.race([locked.promise, held]);
    await check();
  } finally {
    release.resolve();
    // Always join the holder. A teardown error must not replace a failed lookup or assertion.
    [completion] = await Promise.allSettled([held]);
  }
  if (completion.status === "rejected") throw completion.reason;
}

/** A lock request that is not granted yet: `advisory` is the run lock, `relation` a table. */
const WAITER = (locktype: "advisory" | "relation") =>
  `SELECT pid FROM pg_locks WHERE locktype = '${locktype}' AND NOT granted LIMIT 1`;

/** The pid of the session that waits for such a lock. Polls, and throws when none appears. */
async function waitingPid(
  observer: ReturnType<typeof postgres>,
  locktype: "advisory" | "relation",
  limitMs = 10_000
): Promise<number> {
  const until = performance.now() + limitMs;
  while (performance.now() < until) {
    // One query each 50 ms until the waiter shows: polling, not a query for each item.
    const [row] = await observer.unsafe(WAITER(locktype));
    if (row) return Number(row.pid);
    await Bun.sleep(50);
  }
  throw new Error(`no session waited for a lock of type ${locktype} within ${limitMs} ms`);
}

describe.skipIf(!GATED)("migrating a database that counts as live", () => {
  const handle = newHandle("guarded-migrate");
  let admin: ReturnType<typeof postgres>;
  let base: string;
  let count = 0;

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "minsky-guarded-migrate-"));
    const { port } = await startThrowawayPostgres(handle, "guarded-migrate", USER, undefined, {
      // The command checks for pgvector before anything else.
      image: process.env.GUARD_TEST_POSTGRES_IMAGE ?? PGVECTOR_DOCKER_IMAGE,
      marked: false,
    });
    base = `postgresql://${USER}@127.0.0.1:${port}`;
    admin = postgres(`${base}/${USER}`, { max: 1, onnotice: () => {} });
  });
  afterAll(async () => {
    await admin?.end({ timeout: 5 });
    removeThrowawayPostgres(handle);
    rmSync(root, { recursive: true, force: true });
  });

  /** A database that already has the base migration and an `asks` table, so it is not fresh. */
  async function newDatabase(poolSize = 4) {
    const name = `db_${++count}`;
    await admin.unsafe(`CREATE DATABASE ${name}`);
    const url = `${base}/${name}`;
    const sql = postgres(url, { max: poolSize, onnotice: () => {} });
    const said: string[] = [];
    const run = (folder: string, options: Partial<GuardedMigrateOptions> = {}) =>
      applyMigrationsGuarded(sql, {
        migrationsFolder: folder,
        tree: MINSKY_MIGRATIONS,
        target: name,
        say: (line) => said.push(line),
        ...options,
      });
    const columns = async () =>
      (
        await sql.unsafe(
          "SELECT column_name FROM information_schema.columns WHERE table_name = 't' ORDER BY 1"
        )
      ).map((row) => row.column_name);
    const ledger = async () =>
      Number((await sql.unsafe('SELECT count(*) FROM "drizzle"."__drizzle_migrations"'))[0]?.count);
    /** File an ask for `folder`'s migration `tag`, answered as given. */
    const ask = async (
      folder: string,
      tag: string,
      answer: {
        state?: string;
        responder?: string;
        payload?: unknown;
        inChat?: { questionShownBefore: boolean };
        hash?: string;
        maxSeconds?: number;
        /** What the operator reads. By default it names the migration. */
        title?: string;
        question?: string;
      } = {}
    ) => {
      const files = readMigrationTree(folder).filter((file) => file.tag === tag);
      const metadata = JSON.parse(formatApprovalMetadata(files));
      if (answer.hash) metadata.migrationApproval.migrations[0].hash = answer.hash;
      if (answer.maxSeconds !== undefined)
        metadata.migrationApproval.maxSeconds = answer.maxSeconds;
      const response =
        answer.state === "pending"
          ? null
          : {
              responder: answer.responder ?? "operator",
              payload: answer.payload ?? { chosen: "approve" },
              inChat: answer.inChat,
            };
      await sql`INSERT INTO asks (kind, state, title, question, response, metadata) VALUES
        ('authorization.approve', ${answer.state ?? "closed"},
         ${answer.title ?? `Apply ${tag}`}, ${answer.question ?? "May it go in?"},
         ${JSON.stringify(response)}::text::jsonb, ${JSON.stringify(metadata)}::text::jsonb)`;
    };
    await sql.unsafe(ASKS);
    await run(folderOf(BASE));
    return {
      name,
      sql,
      url,
      run,
      columns,
      ledger,
      ask,
      said,
      close: () => sql.end({ timeout: 5 }),
    };
  }

  test("AT1: a nullable column goes in, and a DROP COLUMN, an UPDATE and a DO block are refused with the statement named", async () => {
    const db = await newDatabase();
    try {
      await db.run(folderOf(BASE, NULLABLE));
      expect(await db.columns()).toEqual(["a", "b", "c"]);

      for (const sql of [
        "ALTER TABLE t DROP COLUMN b;",
        "UPDATE t SET a = 1;",
        "DO $$ BEGIN DELETE FROM t; END $$;",
      ]) {
        const refused = db.run(folderOf(BASE, NULLABLE, { tag: "0002_harm", sql }));
        await expect(refused).rejects.toThrow(MigrationRefusedError);
        await expect(refused).rejects.toThrow(sql.replace(/;$/, ""));
      }
      expect(await db.columns()).toEqual(["a", "b", "c"]);
      expect(await db.ledger()).toBe(2);
    } finally {
      await db.close();
    }
  });

  test("a new index and a tighter limit pass together, removing the limit requires a yes", async () => {
    const db = await newDatabase();
    try {
      await db.sql`INSERT INTO t (a) VALUES (7)`;
      const limit = {
        tag: "0001_limit",
        sql: "ALTER TABLE t ALTER COLUMN a SET NOT NULL;--> statement-breakpoint\nCREATE INDEX lookup_t ON t(a);",
      };
      const relax = { tag: "0002_relax", sql: "ALTER TABLE t ALTER COLUMN a DROP NOT NULL;" };
      expect((await db.run(folderOf(BASE, limit))).applied).toEqual([limit.tag]);
      expect(
        (await db.sql`SELECT to_regclass('public.lookup_t') IS NOT NULL AS present`)[0]?.present
      ).toBe(true);
      await expect(db.run(folderOf(BASE, limit, relax))).rejects.toThrow("DROP NOT NULL");
      expect(
        (
          await db.sql`SELECT is_nullable FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 't' AND column_name = 'a'`
        )[0]?.is_nullable
      ).toBe("NO");
      expect((await db.sql`SELECT a FROM t`).map((row) => row.a)).toEqual([7]);
      expect(await db.ledger()).toBe(2);
    } finally {
      await db.close();
    }
  });

  test("a unique index moved into a former ordinary index's place survives a later drop", async () => {
    const db = await newDatabase();
    try {
      const setup = {
        tag: "0001_indexes",
        sql: [
          "CREATE SCHEMA holding;",
          "CREATE SCHEMA incoming;",
          "CREATE TABLE incoming.replacement (a int);",
          "CREATE UNIQUE INDEX protective_i ON incoming.replacement(a);",
          "CREATE INDEX protective_i ON public.t(a);",
        ].join("--> statement-breakpoint\n"),
      };
      const move = {
        tag: "0002_move",
        sql: "ALTER TABLE public.t SET SCHEMA holding;--> statement-breakpoint\nALTER TABLE incoming.replacement SET SCHEMA public;",
      };
      const before = folderOf(BASE, setup, move);
      await db.ask(before, move.tag);
      expect((await db.run(before)).applied).toEqual([setup.tag, move.tag]);

      const drop = { tag: "0003_remove", sql: "DROP INDEX public.protective_i;" };
      await expect(db.run(folderOf(BASE, setup, move, drop))).rejects.toThrow(NEEDS_YES);
      const [index] = await db.sql`SELECT indisunique FROM pg_index
        WHERE indexrelid = to_regclass('public.protective_i')`;
      expect(index?.indisunique).toBe(true);
      expect(await db.ledger()).toBe(3);
    } finally {
      await db.close();
    }
  });

  test("unproved index expressions and filters need approval before scanning stored rows", async () => {
    const db = await newDatabase(1);
    try {
      await db.sql`INSERT INTO t (a) VALUES (1), (2)`;
      const tag = "0001_build";
      const expression = "CREATE INDEX guarded_i ON t ((abs(a)));";
      for (const sql of [
        expression,
        "CREATE INDEX guarded_i ON t (b) WHERE abs(a) > 0;",
        "ALTER TABLE t ADD CONSTRAINT guarded_i EXCLUDE USING btree ((abs(a)) WITH =);",
        "ALTER TABLE t ADD CONSTRAINT guarded_i EXCLUDE USING btree (a WITH =) WHERE (abs(a) > 0);",
      ]) {
        const folder = folderOf(BASE, { tag, sql });
        const preview = await runPostgresSchemaMigrations(db.url, {
          dryRun: true,
          migrationsFolder: folder,
        });
        expect("plan" in preview && preview.plan.pendingJudgments?.[0]?.needsApproval).toBe(true);
        await expect(db.run(folder)).rejects.toThrow(NEEDS_YES);
        expect(await db.ledger()).toBe(1);
        expect((await db.sql`SELECT to_regclass('public.guarded_i') AS idx`)[0]?.idx).toBeNull();
      }
      const approved = folderOf(BASE, { tag, sql: expression });
      await db.ask(approved, tag);
      expect((await db.run(approved)).applied).toEqual([tag]);
      const plain = { tag: "0002_plain", sql: "CREATE INDEX plain_i ON t (a) WHERE b IS NULL;" };
      const tree = folderOf(BASE, { tag, sql: expression }, plain);
      expect((await db.run(tree)).applied).toEqual([plain.tag]);
      expect(await db.ledger()).toBe(3);
      expect((await db.sql`SELECT a FROM t ORDER BY a`).map((row) => row.a)).toEqual([1, 2]);
    } finally {
      await db.close();
    }
  });

  test("a custom comparison cannot run before approval, even as the default", async () => {
    const db = await newDatabase(1);
    try {
      await db.sql`CREATE TYPE sample_key AS ENUM ('first', 'second')`;
      await db.sql`ALTER TABLE t ADD COLUMN k sample_key`;
      await db.sql`INSERT INTO t (a, k) VALUES (2, 'second'), (1, 'first')`;
      // A distinctive exception makes the first comparator call observable.
      // No external effects or application data are involved.
      await db.sql`CREATE FUNCTION compare_key(sample_key, sample_key) RETURNS int
        LANGUAGE plpgsql IMMUTABLE STRICT AS $$
        BEGIN
          RAISE EXCEPTION 'fixture comparison was called';
        END;
        $$`;
      await db.sql`CREATE OPERATOR CLASS sample_ops DEFAULT FOR TYPE sample_key USING btree AS
        OPERATOR 1 < (anyenum, anyenum),
        OPERATOR 2 <= (anyenum, anyenum),
        OPERATOR 3 = (anyenum, anyenum),
        OPERATOR 4 >= (anyenum, anyenum),
        OPERATOR 5 > (anyenum, anyenum),
        FUNCTION 1 compare_key(sample_key, sample_key)`;
      const tag = "0001_comparison";
      for (const sql of [
        "CREATE INDEX probe ON t USING btree (k public.sample_ops);",
        "CREATE INDEX probe ON t (k);",
        "ALTER TABLE t ADD CONSTRAINT probe UNIQUE (k);",
      ]) {
        const folder = folderOf(BASE, { tag, sql });
        const preview = await runPostgresSchemaMigrations(db.url, {
          dryRun: true,
          migrationsFolder: folder,
        });
        expect("plan" in preview && preview.plan.pendingJudgments?.[0]?.needsApproval).toBe(true);
        await expect(db.run(folder)).rejects.toThrow(NEEDS_YES);
        expect(await db.ledger()).toBe(1);
        // Identical SQL with a matching approval must actually reach the comparator.
        await db.ask(folder, tag);
        await expect(db.run(folder)).rejects.toThrow("fixture comparison was called");
        expect(await db.ledger()).toBe(1);
        expect((await db.sql`SELECT to_regclass('public.probe') AS idx`)[0]?.idx).toBeNull();
      }
      const plain = folderOf(BASE, { tag, sql: "CREATE INDEX plain_i ON t (a);" });
      const preview = await runPostgresSchemaMigrations(db.url, {
        dryRun: true,
        migrationsFolder: plain,
      });
      expect("plan" in preview && preview.plan.pendingJudgments?.[0]?.needsApproval).toBe(false);
      expect((await db.run(plain)).applied).toEqual([tag]);
      expect(await db.ledger()).toBe(2);
    } finally {
      await db.close();
    }
  });

  test("partition creation cannot run a bound expression without approval", async () => {
    const db = await newDatabase(1);
    try {
      await db.sql`INSERT INTO t (a, b) VALUES (1, 0)`;
      await db.sql`CREATE TABLE ranges (k int) PARTITION BY RANGE (k)`;
      await db.sql`CREATE FUNCTION next_bound() RETURNS integer LANGUAGE plpgsql VOLATILE AS $$
        BEGIN
          UPDATE t SET b = 1 WHERE a = 1;
          RETURN 10;
        END;
        $$`;
      const change = {
        tag: "0001_partition",
        sql: "CREATE TABLE ranges_first PARTITION OF ranges FOR VALUES FROM (0) TO (next_bound());",
      };
      const folder = folderOf(BASE, change);
      const preview = await runPostgresSchemaMigrations(db.url, {
        dryRun: true,
        migrationsFolder: folder,
      });
      expect("plan" in preview && preview.plan.pendingJudgments?.[0]?.needsApproval).toBe(true);
      expect((await db.sql`SELECT b FROM t`).map((row) => row.b)).toEqual([0]);
      await expect(db.run(folder)).rejects.toThrow(NEEDS_YES);
      expect(await db.ledger()).toBe(1);
      expect((await db.sql`SELECT b FROM t`).map((row) => row.b)).toEqual([0]);
      expect(
        (await db.sql`SELECT to_regclass('public.ranges_first') AS child`)[0]?.child
      ).toBeNull();

      // Only the exact approval lets the same statement evaluate the bound.
      await db.ask(folder, change.tag);
      await db.run(folder);
      expect(await db.ledger()).toBe(2);
      expect((await db.sql`SELECT b FROM t`).map((row) => row.b)).toEqual([1]);
      expect(await db.sql`SELECT * FROM ranges_first`).toHaveLength(0);
    } finally {
      await db.close();
    }
  });

  test("a foreign key cannot call its referenced comparison before approval", async () => {
    const db = await newDatabase(1);
    try {
      // The referenced key has its own equality operator. Even a plain integer
      // column can use it when Postgres checks an existing referencing row.
      await db.sql`CREATE TABLE referenced_key (id int NOT NULL)`;
      await db.sql`INSERT INTO referenced_key VALUES (1)`;
      await db.sql`INSERT INTO t (a) VALUES (1)`;
      await db.sql`CREATE FUNCTION fixture_equal(int, int) RETURNS boolean
        LANGUAGE plpgsql IMMUTABLE STRICT AS $$
        BEGIN
          RAISE EXCEPTION 'fixture foreign comparison was called';
        END;
        $$`;
      await db.sql`CREATE OPERATOR public.=== (
        LEFTARG = int, RIGHTARG = int, FUNCTION = fixture_equal
      )`;
      await db.sql`CREATE OPERATOR CLASS fixture_fk_ops FOR TYPE int USING btree AS
        OPERATOR 1 < (int, int),
        OPERATOR 2 <= (int, int),
        OPERATOR 3 public.=== (int, int),
        OPERATOR 4 >= (int, int),
        OPERATOR 5 > (int, int),
        FUNCTION 1 pg_catalog.btint4cmp(int, int)`;
      await db.sql`CREATE UNIQUE INDEX referenced_unique ON referenced_key (id fixture_fk_ops)`;

      const tag = "0001_foreign";
      for (const sql of [
        "ALTER TABLE t ADD CONSTRAINT probe FOREIGN KEY (a) REFERENCES referenced_key(id) ON UPDATE RESTRICT;",
        "ALTER TABLE t ADD COLUMN f int DEFAULT 1 CONSTRAINT probe REFERENCES referenced_key(id) ON DELETE NO ACTION;",
      ]) {
        const folder = folderOf(BASE, { tag, sql });
        const preview = await runPostgresSchemaMigrations(db.url, {
          dryRun: true,
          migrationsFolder: folder,
        });
        expect("plan" in preview && preview.plan.pendingJudgments?.[0]?.needsApproval).toBe(true);
        await expect(db.run(folder)).rejects.toThrow(NEEDS_YES);
        expect(await db.ledger()).toBe(1);

        // The same SQL with exact approval must reach this comparison. A
        // different error or a successful validation would invalidate the test.
        await db.ask(folder, tag);
        await expect(db.run(folder)).rejects.toThrow("fixture foreign comparison was called");
        expect(await db.ledger()).toBe(1);
        expect((await db.sql`SELECT a FROM t`).map((row) => row.a)).toEqual([1]);
        expect(
          await db.sql`SELECT conname FROM pg_constraint WHERE conrelid = 't'::regclass AND conname = 'probe'`
        ).toHaveLength(0);
      }
    } finally {
      await db.close();
    }
  });

  test("a changed key type between judgment and index build rolls back both files", async () => {
    const db = await newDatabase(1);
    try {
      await db.sql`INSERT INTO t (a) VALUES (7)`;
      await db.sql`CREATE DOMAIN score AS integer`;
      const change = { tag: "0001_change", sql: "ALTER TABLE t ALTER COLUMN a TYPE score;" };
      const index = { tag: "0002_lookup", sql: "CREATE INDEX lookup ON t (a);" };
      const folder = folderOf(BASE, change, index);
      await db.ask(folder, change.tag);
      await expect(db.run(folder)).rejects.toThrow("index comparisons are no longer proven");
      expect(await db.ledger()).toBe(1);
      expect((await db.sql`SELECT to_regclass('public.lookup') AS idx`)[0]?.idx).toBeNull();
      const rows = await db.sql`SELECT a, pg_typeof(a)::text AS type FROM t`;
      expect(rows.map((row) => [row.a, row.type])).toEqual([[7, "integer"]]);
    } finally {
      await db.close();
    }
  });

  test("constraint validation cannot run a writing predicate without approval", async () => {
    const db = await newDatabase(1);
    try {
      await db.sql`INSERT INTO t (a) VALUES (1), (2)`;
      await db.sql`CREATE TABLE audit_log (n int)`;
      await db.sql`CREATE FUNCTION record_check(n int) RETURNS boolean
        LANGUAGE plpgsql VOLATILE AS $$
        BEGIN
          INSERT INTO audit_log VALUES (n);
          RETURN true;
        END;
        $$`;
      await db.sql`ALTER TABLE t ADD CONSTRAINT prior_check CHECK (record_check(a)) NOT VALID`;
      const tag = "0001_check";
      const first = "ALTER TABLE t ADD CONSTRAINT audit CHECK (record_check(a));";
      const checks = [
        first,
        "ALTER TABLE t ADD COLUMN c int DEFAULT 7 CHECK (record_check(c));",
        "ALTER TABLE t VALIDATE CONSTRAINT prior_check;",
      ];
      for (const sql of checks) {
        const tree = folderOf(BASE, { tag, sql });
        const preview = await runPostgresSchemaMigrations(db.url, {
          dryRun: true,
          migrationsFolder: tree,
        });
        expect("plan" in preview && preview.plan.pendingJudgments?.[0]?.needsApproval).toBe(true);
        await expect(db.run(tree)).rejects.toThrow(NEEDS_YES);
        expect(await db.ledger()).toBe(1);
        expect(await db.columns()).toEqual(["a", "b"]);
        expect(await db.sql`SELECT n FROM audit_log`).toHaveLength(0);
      }
      // Prove the predicate really writes once for each existing row when approved.
      const approved = folderOf(BASE, { tag, sql: first });
      await db.ask(approved, tag);
      expect((await db.run(approved)).applied).toEqual([tag]);
      expect((await db.sql`SELECT n FROM audit_log ORDER BY n`).map((row) => row.n)).toEqual([
        1, 2,
      ]);
      expect(await db.ledger()).toBe(2);
    } finally {
      await db.close();
    }
  });

  test("a unique index installed by another tree survives the original tree's drop", async () => {
    const db = await newDatabase();
    try {
      const ordinary = { tag: "0001_plain", sql: "CREATE INDEX shared_i ON public.t(a);" };
      expect((await db.run(folderOf(BASE, ordinary))).applied).toEqual([ordinary.tag]);
      const tree = { ...MINSKY_MIGRATIONS, ledgerTable: REVIEWER_MIGRATIONS_TABLE };
      const other = { tag: "0000_other", sql: "CREATE TABLE other_root (a int);" };
      await db.run(folderOf(other), { tree });
      const replace = {
        tag: "0001_replace",
        sql: "DROP INDEX public.shared_i;--> statement-breakpoint\nCREATE UNIQUE INDEX shared_i ON public.t(a);",
      };
      const second = folderOf(other, replace);
      await expect(db.run(second, { tree })).rejects.toThrow(NEEDS_YES);
      await db.ask(second, replace.tag);
      expect((await db.run(second, { tree })).applied).toEqual([replace.tag]);

      const folder = folderOf(BASE, ordinary, {
        tag: "0002_remove",
        sql: "DROP INDEX public.shared_i;",
      });
      const preview = await runPostgresSchemaMigrations(db.url, {
        dryRun: true,
        migrationsFolder: folder,
      });
      expect("plan" in preview && preview.plan.pendingJudgments?.[0]?.needsApproval).toBe(true);
      await expect(db.run(folder)).rejects.toThrow(NEEDS_YES);
      expect(await db.ledger()).toBe(2);
      const [index] = await db.sql`SELECT indisunique FROM pg_catalog.pg_index
        WHERE indexrelid = pg_catalog.to_regclass('public.shared_i')`;
      expect(index?.indisunique).toBe(true);
      await db.sql`INSERT INTO t (a) VALUES (1)`;
      await expect(db.sql`INSERT INTO t (a) VALUES (1)`).rejects.toMatchObject({ code: "23505" });
    } finally {
      await db.close();
    }
  });

  test("qualified and unqualified drops both ask before removing an index", async () => {
    const db = await newDatabase(1);
    try {
      const setup = {
        tag: "0001_indexes",
        sql: [
          "CREATE SCHEMA first_path;",
          "CREATE TABLE first_path.items (a int);",
          "CREATE UNIQUE INDEX shared_name ON first_path.items(a);",
          "CREATE INDEX shared_name ON public.t(a);",
        ].join("--> statement-breakpoint\n"),
      };
      await db.run(folderOf(BASE, setup));
      await db.sql`SET search_path TO first_path, public`;
      const selected = await db.sql`SELECT indisunique FROM pg_catalog.pg_index
        WHERE indexrelid = pg_catalog.to_regclass('shared_name')`;
      expect(selected[0]?.indisunique).toBe(true);
      const drop = { tag: "0002_remove", sql: "DROP INDEX shared_name;" };
      await expect(db.run(folderOf(BASE, setup, drop))).rejects.toThrow(NEEDS_YES);
      expect(await db.ledger()).toBe(2);
      const qualified = { ...drop, sql: "DROP INDEX public.shared_name;" };
      // Qualifying the name picks the right schema but cannot prove uniqueness.
      const approved = folderOf(BASE, setup, qualified);
      await expect(db.run(approved)).rejects.toThrow(NEEDS_YES);
      expect(await db.ledger()).toBe(2);
      await db.ask(approved, qualified.tag);
      expect((await db.run(approved)).applied).toEqual([qualified.tag]);
      const [indexes] = await db.sql`SELECT
        pg_catalog.to_regclass('public.shared_name') IS NULL AS removed,
        pg_catalog.to_regclass('first_path.shared_name') IS NOT NULL AS kept`;
      expect(indexes).toEqual({ removed: true, kept: true });
    } finally {
      await db.close();
    }
  });

  test("shadowed built-ins require approval before either default can rewrite rows", async () => {
    const db = await newDatabase(1);
    try {
      await db.sql`INSERT INTO t(a) VALUES (1), (2)`;
      await db.sql`CREATE SCHEMA first_path`;
      await db.sql`CREATE DOMAIN first_path.jsonb AS int CHECK (VALUE IS NULL OR VALUE > 0)`;
      await db.sql`CREATE FUNCTION first_path.now() RETURNS pg_catalog.timestamptz
        VOLATILE LANGUAGE SQL AS 'SELECT pg_catalog.clock_timestamp()'`;
      await db.sql`SET search_path TO first_path, pg_catalog, public`;
      // Preview takes a new connection. Give this one disposable database the same path.
      await admin.unsafe(
        `ALTER DATABASE ${db.name} SET search_path TO first_path, pg_catalog, public`
      );
      const [path] = await db.sql`SELECT
        pg_catalog.to_regtype('jsonb') = 'first_path.jsonb'::pg_catalog.regtype AS domain,
        pg_catalog.to_regprocedure('now()') = 'first_path.now()'::pg_catalog.regprocedure AS shadow`;
      expect(path).toEqual({ domain: true, shadow: true });
      const heap = async () =>
        (
          await db.sql`SELECT pg_catalog.pg_relation_filenode('public.t'::pg_catalog.regclass)::int AS f`
        )[0]?.f;
      const original = await heap();
      expect(original).toBeGreaterThan(0);
      for (const sql of [
        "ALTER TABLE public.t ADD COLUMN c jsonb DEFAULT '1';",
        "ALTER TABLE public.t ADD COLUMN c pg_catalog.timestamptz DEFAULT now();",
      ]) {
        const tree = folderOf(BASE, { tag: "0001_shadow", sql });
        const preview = await runPostgresSchemaMigrations(db.url, {
          dryRun: true,
          migrationsFolder: tree,
        });
        expect("plan" in preview && preview.plan.pendingJudgments?.[0]?.needsApproval).toBe(true);
        await expect(db.run(tree)).rejects.toThrow(NEEDS_YES);
        expect(await heap()).toBe(original);
        expect(await db.ledger()).toBe(1);
      }
      const safe = {
        tag: "0001_exact",
        sql: "ALTER TABLE public.t ADD COLUMN c pg_catalog.jsonb, ADD COLUMN d pg_catalog.timestamptz DEFAULT pg_catalog.now();",
      };
      expect((await db.run(folderOf(BASE, safe))).applied).toEqual([safe.tag]);
      expect(await heap()).toBe(original);
      expect(await db.columns()).toEqual(["a", "b", "c", "d"]);
    } finally {
      await db.close();
    }
  });

  test("a prior approved path change cannot authorize a later file on the initial path", async () => {
    const db = await newDatabase(1);
    try {
      await db.sql`CREATE SCHEMA first_path`;
      const change = {
        tag: "0001_path",
        sql: "SET LOCAL search_path TO first_path, pg_catalog, public;",
      };
      const later = { ...NULLABLE, tag: "0002_nullable" };
      const tree = folderOf(BASE, change, later);
      await db.ask(tree, change.tag);
      await expect(db.run(tree)).rejects.toThrow("pg_catalog is no longer first");
      expect(await db.ledger()).toBe(1);
      expect(await db.columns()).toEqual(["a", "b"]);
    } finally {
      await db.close();
    }
  });

  test("a constrained domain rewrites a populated table even with a literal default", async () => {
    const db = await newDatabase();
    try {
      await db.sql`INSERT INTO t (a) VALUES (7)`;
      await db.sql`CREATE DOMAIN bounded AS int CHECK (VALUE >= 0)`;
      const column = { tag: "0001_bounded", sql: "ALTER TABLE t ADD COLUMN c bounded DEFAULT 1;" };
      const folder = folderOf(BASE, column);
      const heap = async () =>
        (await db.sql`SELECT pg_relation_filenode('public.t'::regclass)::int AS filenode`)[0]
          ?.filenode;
      const original = await heap();
      expect(original).toBeGreaterThan(0);
      await expect(db.run(folder)).rejects.toThrow(NEEDS_YES);
      expect(await heap()).toBe(original);
      expect(await db.columns()).toEqual(["a", "b"]);
      expect(await db.ledger()).toBe(1);

      await db.ask(folder, column.tag);
      expect((await db.run(folder)).applied).toEqual([column.tag]);
      expect(await heap()).not.toBe(original);
      expect((await db.sql`SELECT a, c::int FROM t`).map(({ a, c }) => [a, c])).toEqual([[7, 1]]);
    } finally {
      await db.close();
    }
  });

  test("AT2: a harmless and a harmful migration pending together are refused as a whole", async () => {
    const db = await newDatabase();
    try {
      const folder = folderOf(BASE, NULLABLE, { tag: "0002_drop", sql: DROP.sql });
      await expect(db.run(folder)).rejects.toThrow("migration 0002_drop needs the operator's yes");
      expect(await db.columns()).toEqual(["a", "b"]);
      expect(await db.ledger()).toBe(1);
    } finally {
      await db.close();
    }
  });

  test("AT3: a stricter rule can still require approval for a nullable column", async () => {
    const db = await newDatabase();
    try {
      const folder = folderOf(BASE, NULLABLE);
      // Preserve coverage of the previous rule after additions became automatic.
      const strict = { approvalFreeKinds: [] };
      await expect(db.run(folder, strict)).rejects.toThrow(NEEDS_YES);
      expect(await db.columns()).toEqual(["a", "b"]);

      await db.ask(folder, NULLABLE.tag);
      const result = await db.run(folder, strict);
      expect(result.applied).toEqual([NULLABLE.tag]);
      expect(await db.columns()).toEqual(["a", "b", "c"]);
    } finally {
      await db.close();
    }
  });

  test("AT4: an ask that is open, declined, answered by an agent, or that names another file hash does not count; the right one does", async () => {
    const db = await newDatabase();
    try {
      const folder = folderOf(BASE, DROP);
      await db.ask(folder, DROP.tag, { state: "pending" });
      await db.ask(folder, DROP.tag, { payload: { chosen: "decline" } });
      await db.ask(folder, DROP.tag, { responder: "com.anthropic.claude-code:conv:x" });
      await db.ask(folder, DROP.tag, { hash: "0".repeat(64) });
      await db.ask(folder, DROP.tag, { state: "cancelled" });
      await expect(db.run(folder)).rejects.toThrow(NEEDS_YES);
      expect(await db.columns()).toEqual(["a", "b"]);

      await db.ask(folder, DROP.tag);
      await db.run(folder);
      expect(await db.columns()).toEqual(["a"]);
      expect(db.said.join("\n")).toContain("The operator's yes was found");
    } finally {
      await db.close();
    }
  });

  test("a chat yes for the right file counts only when the question was shown", async () => {
    const db = await newDatabase();
    try {
      const folder = folderOf(BASE, DROP);
      await db.ask(folder, DROP.tag, { inChat: { questionShownBefore: false } });
      await expect(db.run(folder)).rejects.toThrow(NEEDS_YES);
      expect(await db.columns()).toEqual(["a", "b"]);
      expect(await db.ledger()).toBe(1);
      await db.ask(folder, DROP.tag, { inChat: { questionShownBefore: true } });
      expect((await db.run(folder)).applied).toEqual([DROP.tag]);
      expect(await db.columns()).toEqual(["a"]);
    } finally {
      await db.close();
    }
  });

  test("the yes counts only for a migration that the ask's title or question names", async () => {
    const db = await newDatabase();
    try {
      const folder = folderOf(BASE, DROP);
      await db.ask(folder, DROP.tag, { title: "Apply the index migration", question: "May it?" });
      const refused = db.run(folder);
      await expect(refused).rejects.toThrow(NEEDS_YES);
      await expect(refused).rejects.toThrow(
        `names ${DROP.tag} in its metadata but not in its title or question`
      );
      expect(await db.columns()).toEqual(["a", "b"]);

      await db.ask(folder, DROP.tag, { title: "A change", question: `Drop b with ${DROP.tag}?` });
      await db.run(folder);
      expect(await db.columns()).toEqual(["a"]);
    } finally {
      await db.close();
    }
  });

  test("AT5: of two runs at the same moment one applies, the other finds nothing to do, and the ledger has one row for it", async () => {
    const db = await newDatabase();
    try {
      const folder = folderOf(BASE, {
        tag: "0001_slow",
        sql: "SELECT pg_sleep(1); ALTER TABLE t ADD COLUMN c text;",
      });
      const options = { approvalFreeKinds: ["adds", "unknown"] as StatementKind[] };
      const results = await Promise.all([db.run(folder, options), db.run(folder, options)]);
      expect(results.map((result) => result.applied.length).sort()).toEqual([0, 1]);
      expect(await db.ledger()).toBe(2);
    } finally {
      await db.close();
    }
  });

  test("two runs at the same moment with a pending change that alters asks: one applies, the other finds nothing to do, no deadlock (mt#6311)", async () => {
    const db = await newDatabase();
    try {
      // The pause lets the second run reach its wait for the run lock before the first
      // one asks for `asks` exclusively.
      const folder = folderOf(BASE, {
        tag: "0001_alters_asks",
        sql: 'SELECT pg_sleep(1);--> statement-breakpoint\nALTER TABLE "asks" ADD COLUMN note text;',
      });
      const options = { approvalFreeKinds: ["adds", "unknown"] as StatementKind[] };
      const results = await Promise.allSettled([db.run(folder, options), db.run(folder, options)]);
      expect(
        results.map((result) => (result.status === "rejected" ? String(result.reason) : "ok"))
      ).toEqual(["ok", "ok"]);
      expect(
        results.map((r) => (r.status === "fulfilled" ? r.value.applied.length : -1)).sort()
      ).toEqual([0, 1]);
      expect(await db.ledger()).toBe(2);
      const noteColumns = await db.sql.unsafe(
        "SELECT 1 FROM information_schema.columns WHERE table_name = 'asks' AND column_name = 'note'"
      );
      expect(noteColumns).toHaveLength(1);
    } finally {
      await db.close();
    }
  });

  test("a run that waits for the run lock holds no table lock, and a role's statement_timeout of 1s does not end a wait of 3s (mt#6311)", async () => {
    const db = await newDatabase();
    const holder = postgres(db.url, { max: 1, onnotice: () => {} });
    await holder.unsafe(
      `ALTER ROLE ${USER} IN DATABASE ${db.url.split("/").at(-1)} SET statement_timeout = '1s'`
    );
    // The role's default applies to connections opened from now on.
    const waiting = postgres(db.url, { max: 2, onnotice: () => {} });
    try {
      expect((await waiting.unsafe("SHOW statement_timeout"))[0]?.statement_timeout).toBe("1s");
      const folder = folderOf(BASE, NULLABLE);
      await holder.unsafe("SET statement_timeout = 0");
      await holder.unsafe(`SELECT pg_advisory_lock(${MIGRATION_RUN_LOCK_KEY})`);
      const run = applyMigrationsGuarded(waiting, {
        migrationsFolder: folder,
        tree: MINSKY_MIGRATIONS,
        target: "waiting",
        say: () => {},
      });
      // Reject late, so that a failure shows in the assertion below and not as an unhandled one.
      const outcome = run.then(
        (result) => result.applied,
        (error: unknown) => String(error)
      );
      // Sampled only once the run is seen waiting, so an empty list is an observation.
      const waitingSince = performance.now();
      const pid = await waitingPid(holder, "advisory");
      const tableLocks = await holder.unsafe(
        `SELECT relation::regclass::text AS relation, mode FROM pg_locks ` +
          `WHERE locktype = 'relation' AND pid = ${pid}`
      );
      // Past the role's limit of 1s the run still waits.
      await Bun.sleep(Math.max(0, 2000 - (performance.now() - waitingSince)));
      const waiters = await holder.unsafe(
        `SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND pid = ${pid}`
      );
      await Bun.sleep(1000);
      await holder.unsafe(`SELECT pg_advisory_unlock(${MIGRATION_RUN_LOCK_KEY})`);
      expect({
        tableLocksWhileWaiting: tableLocks.map((lock) => `${lock.relation} ${lock.mode}`),
        waitingAfterTwoSeconds: waiters.length,
        outcome: await outcome,
      }).toEqual({
        tableLocksWhileWaiting: [],
        waitingAfterTwoSeconds: 1,
        outcome: [NULLABLE.tag],
      });
      expect(await db.columns()).toEqual(["a", "b", "c"]);
    } finally {
      await waiting.end({ timeout: 5 });
      await holder.end({ timeout: 5 });
      await db.close();
    }
  });

  test("a second run goes on waiting while a run holds the run lock and asks for longer than the usual wait, then finishes (mt#6311)", async () => {
    const db = await newDatabase();
    const holder = postgres(db.url, { max: 1, onnotice: () => {} });
    try {
      const folder = folderOf(BASE, NULLABLE);
      // The usual wait is 0.5 s. The other run holds both for three times that.
      const limits = { totalMs: 300, runLockMarginMs: 200, tableWaitMs: 200 };
      let release = () => {};
      let holding = () => {};
      const isHolding = new Promise<void>((resolve) => (holding = resolve));
      const held = holder.begin(async (tx) => {
        await tx.unsafe(`SELECT pg_advisory_xact_lock(${MIGRATION_RUN_LOCK_KEY})`);
        await tx.unsafe(LOCK_ASKS);
        holding();
        await new Promise<void>((resolve) => (release = resolve));
      });
      await isHolding;
      const started = performance.now();
      const second = db.run(folder, { limits }).then(
        (result) => result.applied,
        (error: unknown) => String(error)
      );
      await Bun.sleep(1500);
      release();
      await held;
      expect(await second).toEqual([NULLABLE.tag]);
      expect(performance.now() - started).toBeGreaterThan(1500);
      expect(
        db.said.filter((line) => line.includes("holds the run lock and the asks table"))
      ).toHaveLength(1);
    } finally {
      await holder.end({ timeout: 5 });
      await db.close();
    }
  });

  test("when asks stays in use and no run holds the run lock, the early read ends after the usual wait and the run goes on (mt#6311)", async () => {
    const db = await newDatabase();
    const holder = postgres(db.url, { max: 1, onnotice: () => {} });
    try {
      const folder = folderOf(BASE, NULLABLE);
      const limits = { totalMs: 300, runLockMarginMs: 200, tableWaitMs: 200 };
      let release = () => {};
      let holding = () => {};
      const isHolding = new Promise<void>((resolve) => (holding = resolve));
      const held = holder.begin(async (tx) => {
        await tx.unsafe(LOCK_ASKS);
        holding();
        await new Promise<void>((resolve) => (release = resolve));
      });
      await isHolding;
      const started = performance.now();
      // No required yes or known extension, so the run need not lock asks again.
      const result = await db.run(folder, { limits });
      const took = performance.now() - started;
      release();
      await held;
      expect(result.applied).toEqual([NULLABLE.tag]);
      expect(took).toBeGreaterThanOrEqual(500);
      expect(took).toBeLessThan(5000);
      expect(db.said.filter((line) => line.includes("Going on with the usual wait"))).toHaveLength(
        1
      );
    } finally {
      await holder.end({ timeout: 5 });
      await db.close();
    }
  });

  test("a failed table lock rejects before the cancellation check starts", async () => {
    const db = await newDatabase();
    const holder = postgres(db.url, { max: 1, onnotice: () => {} });
    try {
      // Hide the table from just this connection so the real LOCK fails.
      await holder.unsafe("SET search_path TO pg_catalog");
      let started = false;
      const run = withAsksLocked(holder, async () => {
        started = true;
      });
      await expect(run).rejects.toMatchObject({ code: "42P01" });
      expect(started).toBe(false);
    } finally {
      await holder.end({ timeout: 5 });
      await db.close();
    }
  });

  test("a waiter lookup failure releases the table and keeps the original error", async () => {
    const db = await newDatabase();
    const holder = postgres(db.url, { max: 1, onnotice: () => {} });
    try {
      const failure = new Error("waiter lookup failed");
      const run = withAsksLocked(holder, async () => {
        throw failure;
      });
      await expect(run).rejects.toBe(failure);
      await db.sql.begin((tx) => tx.unsafe(`${LOCK_ASKS} NOWAIT`));
    } finally {
      await holder.end({ timeout: 5 });
      await db.close();
    }
  });

  test("a cancel from outside during either wait is a refusal that says so (mt#6311)", async () => {
    const db = await newDatabase();
    const holder = postgres(db.url, { max: 1, onnotice: () => {} });
    const observer = postgres(db.url, { max: 1, onnotice: () => {} });
    let pending: Promise<string> | undefined;
    let closed;
    try {
      const folder = folderOf(BASE, NULLABLE);
      const refusal = (run: Promise<unknown>) =>
        run.then(
          () => "applied",
          (error: unknown) => `${(error as Error).name}: ${(error as Error).message}`
        );

      await holder.unsafe(`SELECT pg_advisory_lock(${MIGRATION_RUN_LOCK_KEY})`);
      pending = refusal(db.run(folder));
      await observer.unsafe(`SELECT pg_cancel_backend(${await waitingPid(observer, "advisory")})`);
      expect(await pending).toContain("MigrationRefusedError: Stopped on the database db_");
      expect(await pending).toContain("cancelled from outside while it waited for the run lock");

      await withAsksLocked(holder, async () => {
        pending = refusal(db.run(folder));
        const pid = await waitingPid(observer, "relation");
        await observer.unsafe(`SELECT pg_cancel_backend(${pid})`);
        expect(await pending).toContain("MigrationRefusedError: Stopped on the database db_");
        expect(await pending).toContain(
          "cancelled from outside while it waited to read the asks table"
        );
      });
      expect(await db.columns()).toEqual(["a", "b"]);
    } finally {
      // A failed lookup can leave a contender waiting on the advisory lock. Disconnect the
      // holder before draining the contender, then close its pool.
      closed = await Promise.allSettled([observer.end({ timeout: 5 }), holder.end({ timeout: 5 })]);
      await pending;
      closed.push(...(await Promise.allSettled([db.close()])));
    }
    for (const result of closed) {
      if (result.status === "rejected") throw result.reason;
    }
  });

  test("after the wait the session's own statement_timeout is back, not the role's default (mt#6311)", async () => {
    const db = await newDatabase();
    const holder = postgres(db.url, { max: 1, onnotice: () => {} });
    // One connection, so the session-level SET below holds for the whole run.
    const own = postgres(db.url, { max: 1, onnotice: () => {} });
    try {
      await own.unsafe("SET statement_timeout = '1s'");
      // Needs the operator's yes, so asks is read under the run lock, where the limit counts.
      const folder = folderOf(BASE, DROP);
      let release = () => {};
      let holding = () => {};
      const isHolding = new Promise<void>((resolve) => (holding = resolve));
      const held = holder.begin(async (tx) => {
        await tx.unsafe(LOCK_ASKS);
        holding();
        await new Promise<void>((resolve) => (release = resolve));
      });
      await isHolding;
      const refused = applyMigrationsGuarded(own, {
        migrationsFolder: folder,
        tree: MINSKY_MIGRATIONS,
        target: "own",
        say: () => {},
        // The early read gives up after 0.5 s. Under the run lock a table is waited for 3 s,
        // so the session's 1 s ends that read first. With the role's default of 0 it would
        // end as a busy table instead.
        limits: { totalMs: 300, runLockMarginMs: 200, tableWaitMs: 3000 },
      }).then(
        () => "applied",
        (error: unknown) => (error as Error).message
      );
      expect(await refused).toContain("the run took longer than its limit");
      release();
      await held;
      expect(await db.columns()).toEqual(["a", "b"]);
    } finally {
      await own.end({ timeout: 5 });
      await holder.end({ timeout: 5 });
      await db.close();
    }
  });

  test("AT6: while another session holds the table the run gives up after its tries and changes nothing", async () => {
    const db = await newDatabase();
    const holder = postgres(db.url, { max: 1, onnotice: () => {} });
    try {
      const folder = folderOf(BASE, NULLABLE);
      let release = () => {};
      const { promise: isHolding, resolve: holding } = Promise.withResolvers<void>();
      const held = holder.begin(async (tx) => {
        await tx.unsafe("LOCK TABLE t IN ACCESS EXCLUSIVE MODE");
        holding();
        await new Promise<void>((resolve) => (release = resolve));
      });
      await isHolding;
      const started = performance.now();
      const refused = db.run(folder, {
        limits: { tableWaitMs: 400, tableWaitPauseMs: 50 },
      });
      await expect(refused).rejects.toThrow("stayed in use by another session");
      expect(performance.now() - started).toBeGreaterThan(3 * 400);
      release();
      await held;
      expect(await db.columns()).toEqual(["a", "b"]);
      expect(await db.ledger()).toBe(1);
      expect(db.said.filter((line) => line.includes("Trying again"))).toHaveLength(2);
    } finally {
      await holder.end({ timeout: 5 });
      await db.close();
    }
  });

  test("the whole run stops at its limit and nothing stays changed", async () => {
    const db = await newDatabase();
    try {
      const folder = folderOf(BASE, {
        tag: "0001_long",
        sql: "ALTER TABLE t ADD COLUMN c text;--> statement-breakpoint\nSELECT pg_sleep(5);",
      });
      const refused = db.run(folder, {
        approvalFreeKinds: ["adds", "unknown"],
        limits: { totalMs: 500 },
      });
      await expect(refused).rejects.toThrow("longer than its limit of 0.5 seconds");
      expect(await db.columns()).toEqual(["a", "b"]);
    } finally {
      await db.close();
    }
  });

  test("only an exact approved extension lets an automatic index exceed its deadline", async () => {
    const db = await newDatabase();
    try {
      const index = { tag: "0001_lookup", sql: "CREATE INDEX lookup_a ON t(a);" };
      const folder = folderOf(BASE, index);
      const run = () => {
        // The lock is acquired at 0. At the first statement the usual second is gone.
        let first = true;
        return db.run(folder, {
          limits: { totalMs: 1000 },
          now: () => {
            if (!first) return 1500;
            first = false;
            return 0;
          },
        });
      };
      await expect(run()).rejects.toThrow("maxSeconds");
      await db.ask(folder, index.tag, { maxSeconds: 5, hash: "0".repeat(64) });
      await db.ask(folder, index.tag, { maxSeconds: 5, inChat: { questionShownBefore: false } });
      await expect(run()).rejects.toThrow("maxSeconds");
      expect(await db.ledger()).toBe(1);

      await db.ask(folder, index.tag, { maxSeconds: 5 });
      expect((await run()).applied).toEqual([index.tag]);
      expect(await db.ledger()).toBe(2);
    } finally {
      await db.close();
    }
  });

  test("a piece with several statements that ends after the limit is undone", async () => {
    const db = await newDatabase();
    try {
      const folder = folderOf(BASE, {
        tag: "0001_three",
        sql: "SELECT pg_sleep(1); SELECT pg_sleep(1); SELECT pg_sleep(1);",
      });
      // Each statement stays under the limit by itself, so the server stops none of them.
      const refused = db.run(folder, { approvalFreeKinds: ["unknown"], limits: { totalMs: 1500 } });
      await expect(refused).rejects.toThrow("longer than its limit of 1.5 seconds");
      expect(await db.ledger()).toBe(1);
    } finally {
      await db.close();
    }
  });

  test("the limit counts over all tries, not for each one", async () => {
    const db = await newDatabase();
    const holder = postgres(db.url, { max: 1, onnotice: () => {} });
    try {
      const folder = folderOf(BASE, {
        tag: "0001_slow_then_busy",
        sql: "SELECT pg_sleep(0.6);--> statement-breakpoint\nALTER TABLE t ADD COLUMN c text;",
      });
      let release = () => {};
      const { promise: isHolding, resolve: holding } = Promise.withResolvers<void>();
      const held = holder.begin(async (tx) => {
        await tx.unsafe("LOCK TABLE t IN ACCESS EXCLUSIVE MODE");
        holding();
        await new Promise<void>((resolve) => (release = resolve));
      });
      await isHolding;
      const refused = db.run(folder, {
        approvalFreeKinds: ["adds", "unknown"],
        limits: { tableWaitMs: 300, tableWaitPauseMs: 50, totalMs: 1500 },
      });
      await expect(refused).rejects.toThrow("longer than its limit of 1.5 seconds");
      release();
      await held;
      expect(await db.columns()).toEqual(["a", "b"]);
    } finally {
      await holder.end({ timeout: 5 });
      await db.close();
    }
  });

  test("a second run waits as long as an approved ask lets the first one run", async () => {
    const db = await newDatabase();
    const holder = postgres(db.url, { max: 1, onnotice: () => {} });
    try {
      const folder = folderOf(BASE, NULLABLE);
      const limits = { totalMs: 300, runLockMarginMs: 200 };
      await holder.unsafe(`SELECT pg_advisory_lock(${MIGRATION_RUN_LOCK_KEY})`);
      await expect(db.run(folder, { limits })).rejects.toThrow(
        "held the run lock for more than 0.5"
      );

      const metadata = JSON.parse(
        formatApprovalMetadata(readMigrationTree(folder).filter((f) => f.tag === NULLABLE.tag))
      );
      metadata.migrationApproval.maxSeconds = 3;
      await db.sql`INSERT INTO asks (kind, state, title, question, response, metadata) VALUES
        ('authorization.approve', 'closed', ${`Apply ${NULLABLE.tag}`}, 'May it run for 3 seconds?',
         '{"responder":"operator","payload":{"chosen":"approve"}}'::jsonb,
         ${JSON.stringify(metadata)}::text::jsonb)`;
      const second = db.run(folder, { limits });
      await Bun.sleep(1000);
      await holder.unsafe(`SELECT pg_advisory_unlock(${MIGRATION_RUN_LOCK_KEY})`);
      expect((await second).applied).toEqual([NULLABLE.tag]);
    } finally {
      await holder.end({ timeout: 5 });
      await db.close();
    }
  });

  test("an empty ledger beside the tree's tables is a lost ledger, not a first installation", async () => {
    const db = await newDatabase();
    try {
      await db.sql.unsafe('DELETE FROM "drizzle"."__drizzle_migrations"');
      const folder = folderOf(BASE, NULLABLE);
      const preview = await runPostgresSchemaMigrations(db.url, {
        dryRun: true,
        migrationsFolder: folder,
      });
      expect(
        "plan" in preview &&
          preview.plan.pendingJudgments?.map(({ file, needsApproval }) => [file, needsApproval])
      ).toEqual([
        ["0000_base.sql", true],
        ["0001_nullable.sql", true],
      ]);
      const refused = db.run(folder);
      await expect(refused).rejects.toThrow("is not taken for a first installation");
      await expect(refused).rejects.toThrow(
        'already has 1 table(s) that these migrations create ("public"."t")'
      );
      expect(await db.columns()).toEqual(["a", "b"]);
      expect(await db.ledger()).toBe(0);
    } finally {
      await db.close();
    }
  });

  test("a missing ledger still finds a table created without a schema outside the current path", async () => {
    const db = await newDatabase();
    try {
      await db.sql`CREATE SCHEMA previous_path`;
      await db.sql`ALTER TABLE public.t SET SCHEMA previous_path`;
      await db.sql.unsafe('DELETE FROM "drizzle"."__drizzle_migrations"');
      const folder = folderOf(BASE, NULLABLE);
      await expect(db.run(folder)).rejects.toThrow('"previous_path"."t"');
      expect(await db.ledger()).toBe(0);
      const [table] = await db.sql`SELECT pg_catalog.to_regclass('public.t') IS NULL AS absent`;
      expect(table?.absent).toBe(true);
    } finally {
      await db.close();
    }
  });

  test("a migration that was applied and edited afterwards is named as such", async () => {
    const db = await newDatabase();
    try {
      const refused = db.run(folderOf({ ...BASE, sql: `${BASE.sql} -- edited` }, NULLABLE));
      await expect(refused).rejects.toThrow("0000_base was applied with other contents");
      await expect(refused).rejects.toThrow("Do not give the file a later date");
    } finally {
      await db.close();
    }
  });

  test("the client of the start-up path outlasts the pooled client's inactivity bound", async () => {
    const db = await newDatabase();
    const config = { connectionString: db.url, idleTimeout: 1 };
    const pooled = buildPostgresClient(config);
    try {
      // The pooled client cuts a connection that is silent for longer than its bound.
      await expect(pooled.unsafe("SELECT pg_sleep(3)")).rejects.toThrow();
      const rows = await withMigrationClient(config, (sql) =>
        sql.unsafe("SELECT pg_sleep(3), 1 AS ok")
      );
      expect(rows[0]?.ok).toBe(1);
    } finally {
      await pooled.end({ timeout: 1 });
      await db.close();
    }
  });

  test("a migration that the ledger's order would skip is refused with its name", async () => {
    const db = await newDatabase();
    try {
      await db.run(folderOf(BASE, { ...NULLABLE, when: 1_800_000_000_000 }));
      const folder = folderOf(
        BASE,
        { tag: "0001_late", sql: "ALTER TABLE t ADD COLUMN d text;", when: 1_750_000_000_000 },
        { ...NULLABLE, when: 1_800_000_000_000 }
      );
      await expect(db.run(folder)).rejects.toThrow("migration 0001_late would be passed over");
      expect(await db.columns()).toEqual(["a", "b", "c"]);
    } finally {
      await db.close();
    }
  });

  test("going back: an older version against a ledger with newer entries has nothing to do and succeeds", async () => {
    const db = await newDatabase();
    try {
      await db.run(folderOf(BASE, NULLABLE));
      const result = await db.run(folderOf(BASE));
      expect(result).toMatchObject({ applied: [], newerInLedger: 1 });
      expect(result.comparison).toContain("Ledger and files agree");
      expect(result.comparison).toContain("1 newer one(s) that this version does not know");
    } finally {
      await db.close();
    }
  });

  test("the command itself: the preview names the verdict, the statement and the metadata, and --execute refuses the same set", async () => {
    const db = await newDatabase();
    try {
      const folder = folderOf(BASE, NULLABLE, { tag: "0002_drop", sql: DROP.sql });
      const plan = await runPostgresSchemaMigrations(db.url, {
        dryRun: true,
        migrationsFolder: folder,
      });
      expect("plan" in plan && plan.plan.pendingJudgments).toEqual([
        { file: "0001_nullable.sql", needsApproval: false, reasons: [] },
        {
          file: "0002_drop.sql",
          needsApproval: true,
          reasons: [
            {
              kind: "touches-data",
              reason: "drops the column b",
              statement: "ALTER TABLE t DROP COLUMN b",
            },
          ],
        },
      ]);

      const execute = () =>
        runPostgresSchemaMigrations(db.url, { dryRun: false, migrationsFolder: folder });
      process.env[UNMERGED_MIGRATION_CHECK_OVERRIDE_ENV] = "1";
      try {
        // The default now agrees with preview. Only the drop needs approval.
        await expect(execute()).rejects.toThrow("migration 0002_drop needs the operator's yes");
        expect(await db.columns()).toEqual(["a", "b"]);
        expect(await db.ledger()).toBe(1);
        await db.ask(folder, "0002_drop");
        await execute();
        expect(await db.columns()).toEqual(["a", "c"]);
        expect(await db.ledger()).toBe(3);
      } finally {
        delete process.env[UNMERGED_MIGRATION_CHECK_OVERRIDE_ENV];
      }
    } finally {
      await db.close();
    }
  });

  test("the preview chooses by date, as --execute does, and announces what will be refused", async () => {
    const db = await newDatabase();
    try {
      const late = { tag: "0002_late", sql: NULLABLE.sql, when: 1_700_000_000_005 };
      await db.run(folderOf(BASE, late));
      const mid = {
        tag: "0001_mid",
        sql: "ALTER TABLE t ADD COLUMN d text;",
        when: 1_700_000_000_002,
      };
      const plan = await runPostgresSchemaMigrations(db.url, {
        dryRun: true,
        migrationsFolder: folderOf(BASE, mid, late),
      });
      expect("plan" in plan && plan.plan.pendingJudgments).toEqual([]);
      expect("plan" in plan && plan.plan.refusedFiles).toEqual([
        {
          file: "0001_mid.sql",
          reason: "is dated before the newest applied migration, so it would be passed over",
        },
      ]);
    } finally {
      await db.close();
    }
  });

  test("the Reviewer's tree: a first start applies everything, a later migration waits for the yes, and going back succeeds", async () => {
    const db = await newDatabase();
    const reviewerFolder = join(root, "reviewer");
    const source = join(import.meta.dir, "../../services/reviewer/migrations/pg");
    const start = async (folder: string) => {
      const reviewer = drizzle(createReviewerSql(db.url), { schema: reviewerSchema });
      // The added migration is in no checkout. That refusal has its own test
      // (unmerged-migration-guard.integration.test.ts); this one is about the yes.
      process.env[UNMERGED_MIGRATION_CHECK_OVERRIDE_ENV] = "1";
      try {
        await applyMigrations(reviewer, folder);
      } finally {
        delete process.env[UNMERGED_MIGRATION_CHECK_OVERRIDE_ENV];
        await reviewer.$client.end({ timeout: 5 });
      }
    };
    try {
      await start(source);

      cpSync(source, reviewerFolder, { recursive: true });
      const path = join(reviewerFolder, "meta", "_journal.json");
      const journal = JSON.parse(String(readFileSync(path, "utf8")));
      const last = journal.entries.at(-1);
      // Exercise the Reviewer's default on an addition before testing its approval check.
      journal.entries.push({ ...last, idx: last.idx + 1, when: last.when + 1, tag: "9998_add" });
      writeFileSync(path, JSON.stringify(journal));
      writeFileSync(join(reviewerFolder, "9998_add.sql"), "CREATE TABLE reviewer_more (a int);");
      await start(reviewerFolder);
      const reviewerColumns = async () =>
        (
          await db.sql`SELECT column_name FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'reviewer_more'`
        ).map((row) => row.column_name);
      expect(await reviewerColumns()).toEqual(["a"]);

      journal.entries.push({ ...last, idx: last.idx + 2, when: last.when + 2, tag: "9999_more" });
      writeFileSync(path, JSON.stringify(journal));
      writeFileSync(
        join(reviewerFolder, "9999_more.sql"),
        "ALTER TABLE reviewer_more DROP COLUMN a;"
      );

      await expect(start(reviewerFolder)).rejects.toThrow(
        "migration 9999_more needs the operator's yes"
      );
      expect(await reviewerColumns()).toEqual(["a"]);
      await db.ask(reviewerFolder, "9999_more");
      await start(reviewerFolder);
      expect(await reviewerColumns()).toEqual([]);
      expect((await db.sql.unsafe("SELECT to_regclass('reviewer_more') AS t"))[0]?.t).toBe(
        "reviewer_more"
      );

      await start(source);
    } finally {
      await db.close();
    }
  });
});
