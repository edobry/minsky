#!/usr/bin/env bun
/**
 * A new database must come out the same as one that ran every migration (mt#3509).
 *
 * Builds both on a throwaway Postgres server, the first the way
 * `persistence migrate` builds an empty database (snapshot, then newer
 * migrations), the second by the whole chain, and compares their catalogs.
 *
 *   BOOTSTRAP_COMPARE_SERVER_URL=postgres://user@127.0.0.1:<port>/postgres \
 *     bun scripts/verify-bootstrap-schema.ts
 *
 * The address is never taken from Minsky's configuration, and a server that is
 * not marked as a throwaway is refused. Every file that defines a table or an
 * enum must also be in one of the lists of `drizzle.pg.config.ts`. Exit 0 =
 * only the expected differences, or skipped because no address was given; 1 =
 * anything else.
 */
import "reflect-metadata";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import postgres from "postgres";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import { THROWAWAY_CLUSTER_NAME } from "@minsky/domain/persistence/live-database";
import {
  resolvePgMigrationsFolder,
  runPostgresSchemaMigrationsForBackend,
  type Journal,
} from "@minsky/domain/persistence/postgres-migration-operations";
import { splitSqlStatements } from "@minsky/domain/persistence/postgres-bootstrap";
import {
  diffCatalogs,
  formatDifference,
  readCatalog,
  readRowCounts,
  sortDifferences,
  type CatalogFact,
  type ExpectedDifference,
} from "./lib/schema-catalog";
import { findUnlistedDefinitions } from "./lib/schema-lists";

/**
 * The schema that existed before the chain's first file, which is empty.
 * Transcribed from drizzle's own record of it, `meta/0000_snapshot.json`.
 */
const PRE_BASELINE_SQL = `
  CREATE EXTENSION IF NOT EXISTS vector;
  CREATE TABLE sessions (
    session varchar(255) PRIMARY KEY,
    repo_name varchar(255) NOT NULL,
    repo_url varchar(1000) NOT NULL,
    created_at timestamp with time zone NOT NULL,
    task_id varchar(100),
    pr_branch varchar(255),
    pr_approved varchar(10),
    pr_state text,
    backend_type varchar(50),
    pull_request text
  );
  CREATE TABLE task_embeddings (
    id text PRIMARY KEY,
    task_id text,
    dimension integer NOT NULL,
    embedding vector(1536),
    metadata jsonb,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now()
  );
  CREATE INDEX idx_task_embeddings_ivf ON task_embeddings USING ivfflat (embedding vector_l2_ops);
`;

/** Files that cannot run in a replay, each with the reason. Their effect is already there. */
const NOT_REPLAYABLE: Readonly<Record<string, string>> = {
  "0015_overconfident_stingray": "adds the two columns that 0014 has already added",
};

/** Run every migration in order, one statement at a time and each in its own transaction. */
async function buildByFullChain(sql: postgres.Sql): Promise<void> {
  const folder = resolvePgMigrationsFolder();
  const journal = (await Bun.file(join(folder, "meta", "_journal.json")).json()) as Journal;
  await sql.unsafe(PRE_BASELINE_SQL);
  for (const { tag } of journal.entries) {
    if (NOT_REPLAYABLE[tag]) {
      console.log(`Not replayed: ${tag} (${NOT_REPLAYABLE[tag]})`);
      continue;
    }
    const text = await Bun.file(join(folder, `${tag}.sql`)).text();
    for (const statement of splitSqlStatements(text)) {
      try {
        await sql.unsafe(statement);
      } catch (error) {
        throw new Error(`The chain stopped in ${tag}: ${getLoggableErrorSummary(error)}`, {
          cause: error,
        });
      }
    }
  }
}

/**
 * Differences that stay, each with the reason. One that no longer occurs fails
 * the check too, so that this list cannot outlive what it explains.
 */
const EXPECTED_DIFFERENCES: readonly ExpectedDifference[] = [
  {
    reason: "no migration creates tool_embeddings; a new database gets it from the snapshot",
    matches: (d) => d.chain === null && /[. _]tool_embeddings/.test(d.key),
  },
  {
    reason:
      "the schema file and the migrations disagree on the backend values; which is right is " +
      "not decided, and a new database keeps the schema file's",
    matches: (d) =>
      d.key === "enum public.task_backend" &&
      d.chain === "markdown, json-file, github-issues, db, minsky" &&
      d.bootstrap === "github-issues, github, minsky, db",
  },
  {
    reason:
      "the migrations added this check without validating old rows; a new database has none, " +
      "so its validated check is the same rule",
    matches: (d) =>
      d.key === "constraint public.capacity_quota_history.capacity_history_identity" &&
      d.chain === `${d.bootstrap} NOT VALID`,
  },
  {
    reason: "0047 adds Minsky's own project row, which another installation should not get",
    matches: (d) => d.key === "rows public.projects" && d.chain === "1" && d.bootstrap === null,
  },
];

/** Every table and enum that the domain package defines must be in a list the snapshot reads. */
async function findUnlisted(server: string): Promise<string[]> {
  // The config reads a connection address when it loads. Give it the throwaway one.
  process.env.MINSKY_PERSISTENCE_POSTGRES_URL = server;
  process.env.MINSKY_POSTGRES_URL = server;
  const config = await import("../drizzle.pg.config");
  const root = join(import.meta.dir, "..");
  const listed = [...config.default.schema, ...config.snapshotOnlySchema].map((p) => join(root, p));

  const candidates: string[] = [];
  for await (const file of new Bun.Glob("packages/domain/src/**/*.ts").scan({ cwd: root })) {
    if (file.endsWith(".test.ts")) continue;
    const path = join(root, file);
    const text = await Bun.file(path).text();
    if (/\b(pgTable|pgEnum|createEmbeddingsTable)\(/.test(text)) candidates.push(path);
  }
  return findUnlistedDefinitions(
    await Promise.all(listed.map(async (path) => ({ path, exports: await import(path) }))),
    await Promise.all(candidates.map(async (path) => ({ path, exports: await import(path) })))
  );
}

async function withClient<T>(url: string, fn: (sql: postgres.Sql) => Promise<T>): Promise<T> {
  const sql = postgres(url, { max: 1, prepare: false, onnotice: () => {} });
  try {
    return await fn(sql);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

const read = (url: string): Promise<CatalogFact[]> =>
  withClient(url, async (sql) => [...(await readCatalog(sql)), ...(await readRowCounts(sql))]);

async function compare(server: string): Promise<number> {
  const suffix = randomBytes(4).toString("hex");
  const names = [`mk_chain_${suffix}`, `mk_bootstrap_${suffix}`] as const;
  const [chainUrl, bootstrapUrl] = names.map((name) => {
    const url = new URL(server);
    url.pathname = `/${name}`;
    return url.toString();
  }) as [string, string];

  await withClient(server, async (sql) => {
    const [row] = await sql<{ cluster_name: string }[]>`SHOW cluster_name`;
    if (row?.cluster_name !== THROWAWAY_CLUSTER_NAME) {
      throw new Error(
        `Refusing this server: it is not marked as a throwaway ` +
          `(start it with -c cluster_name=${THROWAWAY_CLUSTER_NAME})`
      );
    }
    for (const name of names) await sql.unsafe(`CREATE DATABASE ${name}`);
  });

  try {
    await withClient(chainUrl, buildByFullChain);
    await runPostgresSchemaMigrationsForBackend(bootstrapUrl);

    const chain = await read(chainUrl);
    const { unexpected, unused, explained } = sortDifferences(
      diffCatalogs(chain, await read(bootstrapUrl)),
      EXPECTED_DIFFERENCES
    );
    for (const { reason, count } of explained) console.log(`Expected (${count}): ${reason}`);
    for (const reason of unused) console.log(`No longer occurs, remove it: ${reason}`);
    for (const difference of unexpected) console.log(`  ${formatDifference(difference)}`);
    console.log(
      `${chain.length} object(s) in the full-chain database; ` +
        `${unexpected.length} unexplained difference(s) in the bootstrapped one.`
    );
    return unexpected.length + unused.length;
  } finally {
    await withClient(server, async (sql) => {
      for (const name of names) await sql.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    });
  }
}

if (import.meta.main) {
  const server = process.env.BOOTSTRAP_COMPARE_SERVER_URL;
  if (!server) {
    console.log("SKIP: BOOTSTRAP_COMPARE_SERVER_URL not set.");
    process.exit(0);
  }
  try {
    const unlisted = await findUnlisted(server);
    for (const definition of unlisted) {
      console.log(`Not in any schema list of drizzle.pg.config.ts: ${definition}`);
    }
    const problems = (await compare(server)) + unlisted.length;
    process.exit(problems === 0 ? 0 : 1);
  } catch (error) {
    console.error(`verify-bootstrap-schema: ${getLoggableErrorSummary(error)}`);
    process.exit(1);
  }
}
