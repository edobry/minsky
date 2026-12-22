/**
 * `persistence migrate --execute` against a live and a throwaway database (mt#5889).
 *
 * Real servers and a real git checkout, because the two facts under test are
 * what a server says about itself and what git says about `origin/main`. Both
 * servers answer on 127.0.0.1: the address must not decide anything.
 *
 * Gate: RUN_INTEGRATION_TESTS=1 and RUN_TESTCONTAINER_TESTS=1 (it starts Docker
 * containers). The image must be on the machine already. CI names its mirror
 * through GUARD_TEST_POSTGRES_IMAGE.
 *
 *   RUN_INTEGRATION_TESTS=1 RUN_TESTCONTAINER_TESTS=1 \
 *     bun test --preload ./tests/setup.ts --timeout=120000 \
 *       tests/integration/unmerged-migration-guard.integration.test.ts
 */
/* eslint-disable custom/no-real-fs-in-tests -- the guard reads a real checkout and real migration files */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import postgres from "postgres";
import {
  THROWAWAY_CLUSTER_NAME,
  whyDatabaseIsLive,
} from "../../packages/domain/src/persistence/live-database";
import { PGVECTOR_DOCKER_IMAGE } from "../../packages/domain/src/persistence/pgvector-preflight";
import { runPostgresSchemaMigrations } from "../../packages/domain/src/persistence/postgres-migration-operations";
import {
  newHandle,
  removeThrowawayPostgres,
  startThrowawayPostgres,
} from "../../scripts/lib/throwaway-postgres";

const GATED =
  process.env.RUN_INTEGRATION_TESTS === "1" && process.env.RUN_TESTCONTAINER_TESTS === "1";
const IMAGE = process.env.GUARD_TEST_POSTGRES_IMAGE ?? PGVECTOR_DOCKER_IMAGE;
const USER = "guard";
const MERGED = "0000_merged";
const UNMERGED = "0001_unmerged";

let checkout: string;
let folder: string;

function git(...args: string[]): void {
  const result = Bun.spawnSync(
    ["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args],
    { cwd: checkout, stderr: "pipe", timeout: 10_000 }
  );
  if (!result.success) throw new Error(`git ${args[0]}: ${result.stderr.toString()}`);
}

const when = (index: number) => 1_700_000_000_000 + index;

/** Put exactly these migrations in the working tree. Each creates a table named after itself. */
function writeMigrations(...tags: string[]): void {
  mkdirSync(join(folder, "meta"), { recursive: true });
  for (const tag of tags) writeFileSync(join(folder, `${tag}.sql`), `CREATE TABLE "${tag}" ();`);
  const entries = tags.map((tag, idx) => ({
    idx,
    version: "7",
    when: when(idx),
    tag,
    breakpoints: true,
  }));
  writeFileSync(
    join(folder, "meta", "_journal.json"),
    JSON.stringify({ version: "7", dialect: "postgresql", entries })
  );
}

/** A full-schema snapshot of exactly these migrations. */
function writeSnapshot(...tags: string[]): void {
  mkdirSync(join(folder, "bootstrap"));
  writeFileSync(
    join(folder, "bootstrap", "full-schema.sql"),
    tags.map((t) => `CREATE TABLE "${t}" ();`).join("--> statement-breakpoint")
  );
  writeFileSync(
    join(folder, "bootstrap", "meta.json"),
    JSON.stringify({ throughTag: tags.at(-1), when: when(tags.length - 1) })
  );
}

/** A full-schema snapshot that already includes the unmerged migration, as a branch may commit. */
const writeSnapshotWithUnmerged = () => writeSnapshot(MERGED, UNMERGED);

const migrate = (url: string) =>
  runPostgresSchemaMigrations(url, { dryRun: false, migrationsFolder: folder });

/** One server; each test gets its own empty database on it. */
function useServer(options: { marked?: boolean }) {
  const handle = newHandle("migration-guard");
  let admin: ReturnType<typeof postgres>;
  let base: string;
  let count = 0;

  beforeAll(async () => {
    const { port } = await startThrowawayPostgres(handle, "migration-guard", USER, undefined, {
      image: IMAGE,
      ...options,
    });
    base = `postgresql://${USER}@127.0.0.1:${port}`;
    admin = postgres(`${base}/${USER}`, { max: 1, onnotice: () => {} });
  });

  afterAll(async () => {
    await admin?.end({ timeout: 5 });
    removeThrowawayPostgres(handle);
  });

  return async () => {
    const name = `db_${++count}`;
    await admin.unsafe(`CREATE DATABASE ${name}`);
    const url = `${base}/${name}`;
    const query = async (text: string) => {
      const sql = postgres(url, { max: 1, onnotice: () => {} });
      try {
        return await sql.unsafe(text);
      } finally {
        await sql.end({ timeout: 5 });
      }
    };
    const tables = async () =>
      (await query("SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY 1")).map(
        (row) => row.tablename
      );
    return { url, query, tables };
  };
}

describe.skipIf(!GATED)("migrating from a branch whose migration is not on origin/main", () => {
  beforeAll(() => {
    checkout = mkdtempSync(join(tmpdir(), "minsky-migration-guard-"));
    folder = join(checkout, "packages/domain/src/storage/migrations/pg");
    git("init", "--quiet");
    writeMigrations(MERGED);
    git("add", "--all");
    git("commit", "--quiet", "--no-verify", "--message", "merged");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
  });
  afterEach(() => rmSync(join(folder, "bootstrap"), { recursive: true, force: true }));
  afterAll(() => rmSync(checkout, { recursive: true, force: true }));

  describe("a database on 127.0.0.1 that nothing marks as a throwaway", () => {
    const newDatabase = useServer({ marked: false });

    test("takes the merged migration, then refuses the unmerged one", async () => {
      const { url, tables } = await newDatabase();
      writeMigrations(MERGED);
      await migrate(url);
      expect(await tables()).toEqual([MERGED]);

      writeMigrations(MERGED, UNMERGED);
      await expect(migrate(url)).rejects.toThrow(UNMERGED);
      expect(await tables()).toEqual([MERGED]);
    });

    test("still refuses when the ledger holds a row from an abandoned branch", async () => {
      const { url, query, tables } = await newDatabase();
      writeMigrations(MERGED);
      await migrate(url);
      await query(
        `INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES ('abandoned', ${when(0)})`
      );

      writeMigrations(MERGED, UNMERGED);
      await expect(migrate(url)).rejects.toThrow(UNMERGED);
      expect(await tables()).toEqual([MERGED]);
    });

    test("a client cannot claim the throwaway mark for the server", async () => {
      const { url } = await newDatabase();
      const sql = postgres(url, { max: 1, connection: { cluster_name: THROWAWAY_CLUSTER_NAME } });
      try {
        await expect(whyDatabaseIsLive(sql)).resolves.toBe(
          "its server did not say whether it is a throwaway"
        );
      } finally {
        await sql.end({ timeout: 5 });
      }
    });

    test("refuses before creating anything in an empty database", async () => {
      const { url, tables } = await newDatabase();
      writeMigrations(MERGED, UNMERGED);
      writeSnapshotWithUnmerged();
      await expect(migrate(url)).rejects.toThrow(UNMERGED);
      expect(await tables()).toEqual([]);
    });
  });

  describe("a throwaway database", () => {
    const newDatabase = useServer({});

    test("changes nothing when a listed migration has no file (mt#5890)", async () => {
      const { url, tables } = await newDatabase();
      writeMigrations(MERGED, UNMERGED);
      rmSync(join(folder, `${UNMERGED}.sql`));
      writeSnapshot(MERGED);
      await expect(migrate(url)).rejects.toThrow(UNMERGED);
      expect(await tables()).toEqual([]);

      const migrated = await newDatabase();
      writeMigrations(MERGED);
      await migrate(migrated.url);
      writeMigrations(MERGED, UNMERGED);
      rmSync(join(folder, `${UNMERGED}.sql`));
      await expect(migrate(migrated.url)).rejects.toThrow(`${UNMERGED}.sql is listed`);
      expect(await migrated.tables()).toEqual([MERGED]);
    });

    test("takes the unmerged migration without an override", async () => {
      const { url, tables } = await newDatabase();
      writeMigrations(MERGED, UNMERGED);
      await migrate(url);
      expect(await tables()).toEqual([MERGED, UNMERGED]);
    });
  });
});
