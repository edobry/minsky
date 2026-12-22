/**
 * Everything that applies migrations, against a live and a throwaway database:
 * `persistence migrate --execute` (mt#5889), Minsky with MINSKY_AUTO_MIGRATE, and the
 * Reviewer (mt#5911).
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
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import {
  THROWAWAY_CLUSTER_NAME,
  whyDatabaseIsLive,
} from "../../packages/domain/src/persistence/live-database";
import { PGVECTOR_DOCKER_IMAGE } from "../../packages/domain/src/persistence/pgvector-preflight";
import { runPostgresSchemaMigrations } from "../../packages/domain/src/persistence/postgres-migration-operations";
import { PostgresPersistenceProvider } from "../../packages/domain/src/persistence/providers/postgres-provider";
import { createReviewerSql } from "../../services/reviewer/src/db/client";
import { applyMigrations } from "../../services/reviewer/src/db/migrate";
import { reviewerSchema } from "../../services/reviewer/src/db/schema";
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
const REFUSED = `migration ${UNMERGED} is not on origin/main`;
const REVIEWER_MIGRATIONS = "services/reviewer/migrations/pg";

let checkout: string;
let folder: string;
let reviewerFolder: string;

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

/** Connect as a Minsky server does that has MINSKY_AUTO_MIGRATE on. */
async function startMinsky(url: string): Promise<void> {
  const settings = { MINSKY_AUTO_MIGRATE: "true", MINSKY_MIGRATIONS_FOLDER: folder };
  Object.assign(process.env, settings);
  const provider = new PostgresPersistenceProvider({
    backend: "postgres",
    postgres: { connectionString: url },
  });
  try {
    await provider.initialize();
  } finally {
    for (const name of Object.keys(settings)) delete process.env[name];
    await provider.close();
  }
}

/** Put the Reviewer's real migrations in the checkout, and one that only this branch has. */
function writeReviewerMigrations({ unmerged }: { unmerged: boolean }): void {
  rmSync(reviewerFolder, { recursive: true, force: true });
  cpSync(join(import.meta.dir, "../..", REVIEWER_MIGRATIONS), reviewerFolder, { recursive: true });
  if (!unmerged) return;
  const path = join(reviewerFolder, "meta", "_journal.json");
  const journal = JSON.parse(String(readFileSync(path, "utf8")));
  const last = journal.entries.at(-1);
  journal.entries.push({ ...last, idx: last.idx + 1, when: last.when + 1, tag: UNMERGED });
  writeFileSync(path, JSON.stringify(journal));
  writeFileSync(join(reviewerFolder, `${UNMERGED}.sql`), `CREATE TABLE "${UNMERGED}" ();`);
}

/** Migrate as the Reviewer does before it starts to listen. */
async function startReviewer(url: string): Promise<void> {
  const db = drizzle(createReviewerSql(url), { schema: reviewerSchema });
  try {
    await applyMigrations(db, reviewerFolder);
  } finally {
    await db.$client.end({ timeout: 5 });
  }
}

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
    reviewerFolder = join(checkout, REVIEWER_MIGRATIONS);
    git("init", "--quiet");
    writeMigrations(MERGED);
    writeReviewerMigrations({ unmerged: false });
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

    test("MINSKY_AUTO_MIGRATE takes the merged migration, then refuses the unmerged one", async () => {
      const { url, tables } = await newDatabase();
      writeMigrations(MERGED);
      await startMinsky(url);
      expect(await tables()).toEqual([MERGED]);

      writeMigrations(MERGED, UNMERGED);
      await expect(startMinsky(url)).rejects.toThrow(REFUSED);
      expect(await tables()).toEqual([MERGED]);
    });

    test("MINSKY_AUTO_MIGRATE refuses before creating anything in an empty database", async () => {
      const { url, tables } = await newDatabase();
      writeMigrations(MERGED, UNMERGED);
      writeSnapshotWithUnmerged();
      await expect(startMinsky(url)).rejects.toThrow(REFUSED);
      expect(await tables()).toEqual([]);
    });

    test("the Reviewer takes its merged migrations, then refuses the unmerged one", async () => {
      const { url, tables } = await newDatabase();
      writeReviewerMigrations({ unmerged: true });
      await expect(startReviewer(url)).rejects.toThrow(REFUSED);
      expect(await tables()).toEqual([]);

      writeReviewerMigrations({ unmerged: false });
      await startReviewer(url);
      const merged = await tables();
      expect(merged).toContain("reviewer_findings");
      await startReviewer(url);

      writeReviewerMigrations({ unmerged: true });
      await expect(startReviewer(url)).rejects.toThrow(REFUSED);
      expect(await tables()).toEqual(merged);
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

    test("takes it from MINSKY_AUTO_MIGRATE and from the Reviewer too", async () => {
      const minsky = await newDatabase();
      writeMigrations(MERGED, UNMERGED);
      await startMinsky(minsky.url);
      expect(await minsky.tables()).toEqual([MERGED, UNMERGED]);

      const reviewer = await newDatabase();
      writeReviewerMigrations({ unmerged: true });
      await startReviewer(reviewer.url);
      expect(await reviewer.tables()).toContain(UNMERGED);
    });
  });
});
