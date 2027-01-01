#!/usr/bin/env bun
/**
 * bun scripts/smoke-peer-message-originals.ts              preview only
 * bun scripts/smoke-peer-message-originals.ts --execute    one disposable database
 *
 * Test the generated table with the protected writer. There is no option to
 * supply a connection, an existing database, a message or an encryption key.
 */
import "reflect-metadata";
import assert from "node:assert/strict";
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import postgres from "postgres";
import { DeliveryPolicies } from "@minsky/domain/mesh/authenticated-delivery/authority";
import { postgresArchive } from "@minsky/domain/mesh/authenticated-delivery/postgres";
import * as fixtures from "@minsky/domain/mesh/authenticated-delivery/test-fixtures";
import type {
  Archive,
  RecordState,
  Update,
} from "@minsky/domain/mesh/authenticated-delivery/types";
import {
  applyMigrationsGuarded,
  readMigrationTree,
} from "@minsky/domain/persistence/guarded-migrate";
import { whyDatabaseIsLive } from "@minsky/domain/persistence/live-database";
import { PGVECTOR_DOCKER_IMAGE } from "@minsky/domain/persistence/pgvector-preflight";
import { bootstrapFreshPostgres } from "@minsky/domain/persistence/postgres-bootstrap";
import type { Journal } from "@minsky/domain/persistence/postgres-migration-operations";
import { MINSKY_MIGRATIONS } from "@minsky/domain/persistence/unmerged-migration-guard";
import {
  newHandle,
  removeThrowawayPostgres,
  startThrowawayPostgres,
} from "./lib/throwaway-postgres";

const PURPOSE = "peer-originals";
const DATABASE = "archive_fixture";
const IMAGE = PGVECTOR_DOCKER_IMAGE;
const WAIT_SECONDS = 5;
const OTHER = "bbbbbbbb-0000-4000-8000-000000000001";
const DELIVERY_B = "cccccccc-0000-4000-8000-000000000002";
const ATTEMPT_B = "dddddddd-0000-4000-8000-000000000003";
const { PROJECT, REQUEST, ATTEMPT, TURN, ITEM } = fixtures;
const input = fixtures.example();
const accepted = { state: "accepted", turnId: TURN } as const;
const inserted = { state: "inserted", receipt: { turnId: TURN, itemId: ITEM } } as const;
const policy = () => new DeliveryPolicies(new Map([[REQUEST, input.binding]]));
const guard = () => policy().guard(() => true);

function source() {
  const folder = join(realpathSync(join(import.meta.dir, "..")), MINSKY_MIGRATIONS.sourceDir);
  assert.equal(realpathSync(folder), folder);
  const files = readMigrationTree(folder);
  const additions = files.filter((f) => f.text.includes('CREATE TABLE "peer_message_originals"'));
  assert.equal(additions.length, 1);
  const [archive] = additions;
  assert(archive);
  const journal: Journal = JSON.parse(readFileSync(join(folder, "meta/_journal.json"), "utf8"));
  return { folder, archive, files, journal };
}

async function migrate(sql: postgres.Sql, tree: ReturnType<typeof source>) {
  const { folder, files, journal } = tree;
  const [before] = await sql`SELECT to_regclass('drizzle.__drizzle_migrations') IS NULL AS fresh`;
  assert.equal(before?.fresh, true);
  assert(await bootstrapFreshPostgres(sql, folder, journal));
  const result = await applyMigrationsGuarded(sql, {
    migrationsFolder: folder,
    tree: MINSKY_MIGRATIONS,
    target: PURPOSE,
    say: () => {},
  });
  assert.equal(result.newerInLedger, 0);
  assert(result.applied.includes(tree.archive.tag), "Expected the migrator to execute archive SQL");
  const rows = await sql`SELECT hash, created_at FROM drizzle.__drizzle_migrations ORDER BY id`;
  assert.deepEqual(
    rows.map((row) => [row.hash, Number(row.created_at)]),
    files.map((file) => [file.hash, file.folderMillis])
  );
  const columns =
    await sql`SELECT column_name, data_type, is_nullable FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'peer_message_originals' ORDER BY ordinal_position`;
  assert.deepEqual(
    columns.map((row) => [row.column_name, row.data_type, row.is_nullable]),
    [
      ["project_id", "uuid", "NO"],
      ["request_id", "uuid", "NO"],
      ["attempt_id", "uuid", "NO"],
      ["original", "text", "NO"],
      ["evidence", "text", "YES"],
    ]
  );
  const keys =
    await sql`SELECT c.contype, c.convalidated, string_agg(a.attname, ',' ORDER BY k.ord) AS cols
    FROM pg_constraint c CROSS JOIN LATERAL unnest(c.conkey) WITH ORDINALITY k(num, ord)
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.num
    WHERE c.conrelid = 'public.peer_message_originals'::regclass AND c.contype IN ('p', 'u', 'f')
    GROUP BY c.oid, c.contype, c.convalidated ORDER BY c.contype, cols`;
  assert.deepEqual(
    keys.map((r) => [r.contype, r.cols, r.convalidated]),
    [
      ["f", "project_id", true],
      ["p", "project_id,request_id", true],
      ["u", "project_id,attempt_id", true],
      ["u", "project_id,request_id,attempt_id", true],
    ]
  );
  await sql`INSERT INTO projects (id, slug) VALUES (${PROJECT}, 'fixture/one'), (${OTHER}, 'fixture/two')`;
  return rows.length;
}

async function checkPairs(sql: postgres.Sql, archive: Archive) {
  const second = {
    ...input,
    binding: { ...input.binding, requestId: DELIVERY_B, attemptId: ATTEMPT_B },
  };
  assert.equal(await archive.reserve(second), true);
  const row = await archive.read(second.binding);
  assert(row);
  assert.equal(await archive.advance(row, inserted, guard()), true);
  assert.deepEqual(await archive.read(second.binding), { original: second, evidence: inserted });
  await sql`CREATE TABLE fixture_link (
    project_id uuid NOT NULL, delivery_id uuid NOT NULL, attempt_id uuid NOT NULL,
    FOREIGN KEY (project_id, delivery_id, attempt_id)
    REFERENCES peer_message_originals (project_id, request_id, attempt_id)
  )`;
  const link = (project: string, delivery: string, attempt: string) =>
    sql`INSERT INTO fixture_link VALUES (${project}, ${delivery}, ${attempt})`;
  await link(PROJECT, REQUEST, ATTEMPT);
  await link(PROJECT, DELIVERY_B, ATTEMPT_B);
  await assert.rejects(link(PROJECT, REQUEST, ATTEMPT_B), { code: "23503" });
  await assert.rejects(link(PROJECT, DELIVERY_B, ATTEMPT), { code: "23503" });
  await assert.rejects(link(OTHER, REQUEST, ATTEMPT), { code: "23503" });
  const copy = (project: string, delivery: string, attempt: string) =>
    sql`INSERT INTO peer_message_originals (project_id, request_id, attempt_id, original)
      SELECT ${project}, ${delivery}, ${attempt}, original FROM peer_message_originals
      WHERE project_id = ${PROJECT} AND request_id = ${REQUEST}`;
  await assert.rejects(copy(ATTEMPT_B, REQUEST, ATTEMPT), { code: "23503" });
  await assert.rejects(copy(PROJECT, DELIVERY_B.toUpperCase(), OTHER), { code: "23505" });
  await assert.rejects(copy(PROJECT, OTHER, ATTEMPT_B.toUpperCase()), { code: "23505" });
  const cross = {
    ...input,
    body: "Second project",
    binding: { ...input.binding, projectId: OTHER },
  };
  assert.equal(await archive.read(cross.binding), undefined);
  assert.equal(await archive.reserve(cross), true);
  assert.deepEqual((await archive.read(cross.binding))?.original, cross);
  await link(OTHER, REQUEST, ATTEMPT);
}

async function checkEncodings(sql: postgres.Sql) {
  const insert = (original: string | null, evidence: string | null) =>
    sql`INSERT INTO peer_message_originals (project_id, request_id, attempt_id, original, evidence)
      VALUES (${PROJECT}, gen_random_uuid(), gen_random_uuid(), ${original}, ${evidence})`;
  const valid = "A".repeat(39);
  await insert(valid, null);
  await assert.rejects(insert(null, valid), { code: "23502", column_name: "original" });
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  let cases = 0;
  for (const field of ["original", "evidence"]) {
    const check = async (value: string) => {
      const bytes = Buffer.from(value, "base64url");
      const canonical = bytes.length > 28 && bytes.toString("base64url") === value;
      const query = field === "original" ? insert(value, valid) : insert(valid, value);
      if (canonical) await query;
      else
        await assert.rejects(query, {
          code: "23514",
          constraint_name: `peer_message_originals_${field}`,
        });
      cases++;
      return Number(canonical);
    };
    for (const [length, count] of [
      [38, 0],
      [39, 16],
      [40, 64],
      [41, 0],
      [42, 4],
    ] as const) {
      let acceptedCount = 0;
      for (const last of alphabet) acceptedCount += await check("A".repeat(length - 1) + last);
      assert.equal(acceptedCount, count);
    }
    const invalidEnds = ["=", "!", "é", " ", "\n"].map((suffix) => valid + suffix);
    for (const bad of ["", " ", ...invalidEnds, `+${valid}`, `/${valid}`]) {
      assert.equal(await check(bad), 0);
    }
  }
  return cases;
}

// Release the competing row lock only after observing the writer wait and revoking the grant.
async function revoke(
  sql: postgres.Sql,
  blocker: postgres.Sql,
  archive: Archive,
  prior: RecordState,
  next: Update
) {
  const [backend] = await sql`SELECT pg_backend_pid() AS pid`;
  assert(backend);
  const authority = policy();
  const current = authority.guard(() => true);
  let pending: Promise<boolean> | undefined;
  let revoked: Promise<boolean> | undefined;
  try {
    await blocker.begin(async (tx) => {
      const locked = await tx.unsafe(
        "SELECT request_id FROM peer_message_originals WHERE project_id = $1 AND request_id = $2 FOR UPDATE",
        [PROJECT, REQUEST]
      );
      assert.equal(locked.length, 1);
      pending = archive.advance(prior, next, current);
      const deadline = AbortSignal.timeout(WAIT_SECONDS * 1000);
      for (;;) {
        const [row] = await tx.unsafe<{ blocked: boolean }[]>(
          "SELECT pg_backend_pid() = ANY(pg_blocking_pids($1)) AS blocked",
          [backend.pid]
        );
        if (row?.blocked === true) break;
        deadline.throwIfAborted();
        await Bun.sleep(20);
      }
      revoked = authority.replace(new Map());
      assert.equal(current.fresh(), false);
    });
    assert.equal(await pending, false);
    assert.equal(await revoked, true);
    assert.deepEqual(await archive.read(input.binding), prior);
  } finally {
    await Promise.allSettled([pending, revoked]);
  }
}

async function checkWriter(first: postgres.Sql, second: postgres.Sql, a: Archive, b: Archive) {
  const { binding } = input;
  const won = await Promise.all([a.reserve(input), b.reserve(input)]);
  assert.equal(won.filter(Boolean).length, 1);
  assert.equal(await b.reserve({ ...input, body: "A different original" }), false);
  const pending = await b.read(binding);
  assert(pending);
  assert.deepEqual(pending, { original: input, evidence: { state: "reserved" } });
  const load = () => first`SELECT original, evidence FROM peer_message_originals
    WHERE project_id = ${PROJECT} AND request_id = ${REQUEST}`;
  const [start] = await load();
  assert(start && start.evidence === null);
  await revoke(first, second, a, pending, accepted);
  const outcomes = await Promise.all([
    a.advance(pending, accepted, guard()),
    b.advance(pending, accepted, guard()),
  ]);
  assert.equal(outcomes.filter(Boolean).length, 1);
  const current = await a.read(binding);
  assert(current);
  assert.deepEqual(current.evidence, accepted);
  await revoke(first, second, a, current, inserted);
  const wrong = { state: "inserted", receipt: { turnId: "other-turn", itemId: ITEM } } as const;
  assert.equal(await b.advance(current, wrong, guard()), false);
  assert.equal(await a.advance(current, inserted, guard()), true);
  assert.equal(await b.advance(current, inserted, guard()), false);
  const final = await a.read(binding);
  assert(final);
  assert.deepEqual(final, { original: input, evidence: inserted });
  const changed = { state: "inserted", receipt: { turnId: TURN, itemId: "other-item" } } as const;
  assert.equal(await b.advance(final, changed, guard()), false);
  assert.equal(await b.read({ ...binding, revision: "new-revision" }), undefined);
  const [end] = await load();
  assert(end && end.evidence !== null);
  assert.equal(end.original, start.original);
}

// A valid encoding alone proves nothing about the protected contents.
// Substitute another sealed value on the disposable server, then restore it.
async function checkSubstitution(sql: postgres.Sql, archive: Archive) {
  for (const field of ["original", "evidence"]) {
    const [prior] = await sql`SELECT original, evidence FROM peer_message_originals
      WHERE project_id = ${PROJECT} AND request_id = ${REQUEST}`;
    assert(prior);
    const changed = await sql`UPDATE peer_message_originals a SET ${sql(field)} = b.${sql(field)}
      FROM peer_message_originals b WHERE a.project_id = ${PROJECT} AND a.request_id = ${REQUEST}
      AND b.project_id = a.project_id AND b.request_id = ${DELIVERY_B} RETURNING a.request_id`;
    assert.equal(changed.length, 1);
    await assert.rejects(archive.read(input.binding), { message: "Unreadable delivery record" });
    await sql`UPDATE peer_message_originals SET ${sql(field)} = ${prior[field]}
      WHERE project_id = ${PROJECT} AND request_id = ${REQUEST}`;
    assert.deepEqual(await archive.read(input.binding), { original: input, evidence: inserted });
  }
}

let stage = "reading migration files";
async function run(tree: ReturnType<typeof source>) {
  const handle = newHandle(PURPOSE);
  stage = "starting disposable server";
  const { port } = await startThrowawayPostgres(handle, PURPOSE, DATABASE, undefined, {
    image: IMAGE,
  });
  const clients: postgres.Sql[] = [];
  const connect = async () => {
    const sql = postgres({
      host: "127.0.0.1",
      port,
      username: DATABASE,
      database: DATABASE,
      password: () => "",
      ssl: false,
      max: 1,
      connect_timeout: WAIT_SECONDS,
      onnotice: () => {},
    });
    clients.push(sql);
    assert.equal(await whyDatabaseIsLive(sql), null);
    return sql;
  };
  const close = () =>
    Promise.all(clients.splice(0).map((client) => client.end({ timeout: WAIT_SECONDS })));
  try {
    stage = "checking the server marker and applying the workspace migrations";
    const first = await connect();
    const count = await migrate(first, tree);
    const second = await connect();
    const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
      "encrypt",
      "decrypt",
    ]);
    const open = (sql: postgres.Sql) => postgresArchive(sql, crypto, key);
    const a = open(first);
    stage = "checking reservations, evidence and revocation";
    await checkWriter(first, second, a, open(second));
    stage = "checking the referencing key, collisions and project isolation";
    await checkPairs(first, a);
    stage = "checking a fresh connection and substituted sealed values";
    await close();
    const fresh = await connect();
    const reader = open(fresh);
    assert.deepEqual(await reader.read(input.binding), { original: input, evidence: inserted });
    await checkSubstitution(fresh, reader);
    stage = "checking encoding constraints";
    const encodings = await checkEncodings(fresh);
    stage = "closing connections and removing the owned server";
    return {
      ledgerRows: count,
      encodings,
      reservationWinners: 1,
      staleRollbacks: 2,
      mixedPairsRejected: 2,
    };
  } finally {
    try {
      await close();
    } finally {
      removeThrowawayPostgres(handle);
    }
  }
}

const args = Bun.argv.slice(2);
const command = "bun scripts/smoke-peer-message-originals.ts --execute";
process.exitCode = 1;
try {
  const tree = source();
  const { tag, hash } = tree.archive;
  if (args.length === 0) {
    const plan =
      "Migrate one marked loopback server, verify keys, sealed rows and receipt transitions, remove the owned server.";
    console.log(
      JSON.stringify({
        mode: "preview",
        plan,
        image: IMAGE,
        purpose: PURPOSE,
        tag,
        hash,
        files: tree.files.length,
        command,
      })
    );
    process.exitCode = 0;
  } else if (args.length === 1 && args[0] === "--execute") {
    const proof = await run(tree);
    console.log(JSON.stringify({ result: "passed", tag, hash, ...proof }));
    process.exitCode = 0;
  } else {
    console.error(JSON.stringify({ result: "invalid arguments", command }));
    process.exitCode = 2;
  }
} catch (error) {
  // SQL and assertion errors can carry sealed rows. Report the stage and code only.
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  console.error(JSON.stringify({ result: "failed", stage, code }));
}
