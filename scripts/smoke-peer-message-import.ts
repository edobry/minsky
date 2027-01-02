#!/usr/bin/env bun
/**
 * bun scripts/smoke-peer-message-import.ts
 * Two clients on a fresh, throwaway Postgres. No existing database option.
 */
import "reflect-metadata";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { sql } from "drizzle-orm";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { THROWAWAY_CLUSTER_NAME } from "@minsky/domain/persistence/live-database";
import { PGVECTOR_DOCKER_IMAGE } from "@minsky/domain/persistence/pgvector-preflight";
import { runPostgresSchemaMigrationsForBackend } from "@minsky/domain/persistence/postgres-migration-operations";
import { ALL_PROJECTS } from "@minsky/domain/project/scope";
import {
  decodePeerHistory,
  type PeerMessageBatch,
} from "@minsky/domain/transcripts/peer-message-history";
import { readPeerMessageNetwork } from "@minsky/domain/transcripts/peer-message-network";
import {
  importPeerHistory,
  recordPeerMessages,
} from "@minsky/domain/transcripts/peer-message-store";
import {
  newHandle,
  docker,
  LIVE_PORT,
  LABEL,
  OWNER_LABEL,
  type Docker,
  removeThrowawayPostgres,
  startThrowawayPostgres,
} from "./lib/throwaway-postgres";

const PURPOSE = "peer-import";
const USER = "peer_import_smoke";
const OTHER = "44444444-4444-4444-8444-444444444444";
const PROJECT = "11111111-1111-4111-8111-111111111111";
const A = "22222222-2222-4222-8222-222222222222";
const B = "33333333-3333-4333-8333-333333333333";
const CUTOFF = "2026-12-26T19:52:03.000Z";
const RECEIVED = "2026-12-26T19:42:56.000Z";
const ITEM = `fco_${"z".repeat(36)}`;
const native = { kind: "codex", senderId: A, recipientId: B, itemId: ITEM, receivedAt: RECEIVED };
const mailbox = {
  kind: "antigravity",
  requestId: `${Date.parse(RECEIVED) + 465}-abcd1234`,
  senderId: A,
  senderApp: "claude",
  recipientId: B,
  step: 31,
  receivedAt: RECEIVED,
  acceptedAt: "2026-12-26T19:42:56.919Z",
};
const manifest = { version: 1, projectId: PROJECT, cutoff: CUTOFF, receipts: [native, mailbox] };

const file = JSON.stringify(manifest);
const { messages, attempts } = decodePeerHistory(manifest, PROJECT);
assert.ok(messages[0] && attempts[0], "Expected a message and its attempt in the fixture");
const sender = messages[0];
const arrival = attempts[0];
const execute = () => ({ execute: true, report: {} });
type Client = ReturnType<typeof postgres>;

function delivered(id: string, receiptId: string, projectId = PROJECT): PeerMessageBatch {
  return {
    messages: [
      {
        ...sender,
        id,
        projectId,
        source: "minsky",
        senderEvidence: "recorded",
        recipientId: "rules",
      },
    ],
    attempts: [{ ...arrival, projectId, messageId: id, id: "retry", receiptId, receivedAt: null }],
  };
}

async function record(db: PostgresJsDatabase, batch: PeerMessageBatch, project = PROJECT) {
  return db.transaction((tx) => recordPeerMessages(tx, project, batch, execute));
}

async function verifyRetry(db: PostgresJsDatabase) {
  const request = delivered("rules-request", "to-new-holder");
  await record(db, { messages: request.messages, attempts: [] });
  const pending = await readPeerMessageNetwork(db, PROJECT);
  assert.equal(pending.coverage.minsky.withoutAttempt, 1);
  const [firstAttempt] = request.attempts;
  assert.ok(firstAttempt);
  const timeout: PeerMessageBatch = {
    messages: [],
    attempts: [
      {
        ...firstAttempt,
        id: "first",
        targetId: "old-holder",
        outcome: "timed-out",
        receiptId: null,
      },
    ],
  };
  await record(db, timeout);
  await record(db, { messages: [], attempts: request.attempts });
  await record(db, request);
  const view = await readPeerMessageNetwork(db, PROJECT);
  const stats = view.coverage.minsky;
  assert.deepEqual(
    [stats.messages, stats.attempts, stats.outcomes["timed-out"], stats.undated],
    [1, 2, 1, 1]
  );
  const [receipt] = view.receipts.filter((r) => r.requestId === "rules-request");
  assert.ok(receipt);
  assert.equal(receipt.intended?.id, "rules");
  assert.equal(view.endpoints[receipt.to]?.id, B);
  assert.equal(receipt.at, null);
}

function serializationConflict(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  if ("code" in error && error.code === "40001") return true;
  return "cause" in error && serializationConflict(error.cause);
}

async function concurrentWriters(db: PostgresJsDatabase, observer: Client) {
  const other = drizzle(observer);
  const loser = delivered("losing-request", "same-receipt");
  const winner = delivered("winning-request", "same-receipt");
  const before =
    await observer`SELECT count(*)::int AS n FROM peer_messages WHERE project_id=${PROJECT}`;
  await assert.rejects(
    db.transaction(
      async (tx) => {
        // Pin the first writer's snapshot before the second writer commits.
        await tx.execute(sql`SELECT 1`);
        await record(other, winner);
        await recordPeerMessages(tx, PROJECT, loser, execute);
      },
      { isolationLevel: "repeatable read" }
    ),
    serializationConflict
  );
  const after =
    await observer`SELECT count(*)::int AS n FROM peer_messages WHERE project_id=${PROJECT}`;
  assert.ok(before[0] && after[0]);
  assert.equal(after[0].n, before[0].n + 1);
  const credited = () => observer`
    SELECT m.id,a.receipt_id FROM peer_messages AS m
    LEFT JOIN peer_message_delivery_attempts AS a
      ON m.project_id=a.project_id AND m.id=a.message_id
    WHERE m.project_id=${PROJECT} AND m.id IN ('winning-request','losing-request')`;
  assert.deepEqual(
    [...(await credited())],
    [{ id: "winning-request", receipt_id: "same-receipt" }]
  );
  // A later transaction sees the conflicting evidence in its initial read.
  await assert.rejects(record(db, loser), /Conflicting peer message/);
  assert.deepEqual(
    [...(await credited())],
    [{ id: "winning-request", receipt_id: "same-receipt" }]
  );
}

async function verify(client: Client, observer: Client) {
  const [mode] = await client`select current_setting('cluster_name') as cluster`;
  assert.equal(mode?.cluster, THROWAWAY_CLUSTER_NAME);
  const statements: string[] = [];
  const db = drizzle(client, {
    logger: {
      logQuery(query: string) {
        const [verb = ""] = query.split(" ", 1);
        statements.push(verb.toLowerCase());
      },
    },
  });
  await client`INSERT INTO projects (id,slug) VALUES
    (${PROJECT},'example/project'),(${OTHER},'example/other')`;
  await client`INSERT INTO agent_transcripts (agent_session_id,harness,project_id,transcript,title)
    VALUES (${A},'claude_code',${PROJECT},'[]'::jsonb,'Alpha'),
           (${B},'codex',${OTHER},'[]'::jsonb,'Outside')`;
  const target = { slug: "example/project", database: "local-throwaway" };
  const load = (input = file) => importPeerHistory(db, target, input);
  const apply = (fingerprint: string, input = file) =>
    importPeerHistory(db, target, input, { execute: true, fingerprint });
  const insertCount = () => statements.filter((v) => v === "insert").length;
  const selectCount = () => statements.filter((v) => v === "select").length;

  const preview = await load();
  assert.deepEqual(
    [preview.executed, preview.newMessages, preview.newAttempts, preview.links],
    [false, 2, 2, 2]
  );
  assert.equal(insertCount(), 0);
  assert.equal(selectCount(), 3);
  await assert.rejects(apply(preview.fingerprint, `${file} `), /stale/);
  assert.equal(insertCount(), 0);
  const applied = await apply(preview.fingerprint);
  assert.equal(applied.executed, true);
  assert.equal(insertCount(), 2);
  await assert.rejects(apply(preview.fingerprint), /stale/);
  const replay = await load();
  assert.deepEqual(
    [replay.newMessages, replay.newAttempts, replay.existingMessages, replay.existingAttempts],
    [0, 0, 2, 2]
  );
  await apply(replay.fingerprint);
  assert.equal(insertCount(), 2);
  await assert.rejects(
    load(JSON.stringify({ ...manifest, receipts: [{ ...native, senderId: OTHER }] })),
    /Conflicting/
  );
  const counts = await observer`
    SELECT (SELECT count(*)::int FROM peer_messages) AS messages,
      (SELECT count(*)::int FROM peer_message_delivery_attempts) AS attempts`;
  assert.deepEqual(counts[0], { messages: 2, attempts: 2 });

  // Identical request id and destination in a second project must stay separate.
  await record(db, delivered(sender.id, ITEM, OTHER), OTHER);
  statements.length = 0;
  const scoped = await readPeerMessageNetwork(db, PROJECT);
  assert.equal(selectCount(), 2);
  assert.equal(scoped.receipts.length, 2);
  assert.deepEqual(
    scoped.endpoints.filter((e) => e.available).map((e) => e.title),
    ["Alpha"]
  );
  assert.ok(scoped.endpoints.every((e) => e.projectId === PROJECT));
  assert.equal((await readPeerMessageNetwork(db, OTHER)).receipts.length, 1);
  const combined = await readPeerMessageNetwork(db, ALL_PROJECTS);
  assert.equal(combined.receipts.length, 3);
  assert.equal(combined.endpoints.length, 6);

  await verifyRetry(db);
  await concurrentWriters(db, observer);
  return {
    ok: true,
    imported: applied.newMessages,
    replayAdded: replay.newMessages,
    scopedReceipts: scoped.receipts.length,
    allReceipts: combined.receipts.length,
    conflictingWriters: 2,
  };
}

const DATA_DIR = "/var/lib/postgresql/data";
const GIB = 1024 ** 3;

interface Fixture {
  id: string;
  image: string;
  owner: string;
  port: number;
}

/** Inspect only selected fields. The complete container report contains the credential. */
export function verifyFixture({ id, image, owner, port }: Fixture, run: Docker) {
  const fields = [
    ".Id",
    ".Image",
    `(index .Config.Labels "${OWNER_LABEL}")`,
    `(index .Config.Labels "${LABEL}")`,
    ".HostConfig.NanoCpus",
    ".HostConfig.Memory",
    ".HostConfig.MemorySwap",
    ".HostConfig.Tmpfs",
    '(index .NetworkSettings.Ports "5432/tcp")',
    ".HostConfig.LogConfig.Type",
    ".Mounts",
  ]
    .map((field) => `{{json ${field}}}`)
    .join("\n");
  const report = run(["container", "inspect", "--format", fields, id]);
  if (!report.ok || [51282, LIVE_PORT].includes(port))
    throw new Error("Refusing unverified disposable port or container");
  const rows: unknown[] = report.stdout.split("\n").map((line) => JSON.parse(line));
  const mounts = rows.pop();
  const expected = [
    id,
    image,
    owner,
    PURPOSE,
    2_000_000_000,
    GIB,
    GIB,
    { [DATA_DIR]: "size=512m" },
    [{ HostIp: "127.0.0.1", HostPort: String(port) }],
    "none",
  ];
  if (
    !isDeepStrictEqual(rows, expected) ||
    !Array.isArray(mounts) ||
    mounts.some((m) => m?.Type !== "tmpfs" || m?.Destination !== DATA_DIR)
  ) {
    throw new Error("Unverified disposable container limits, identity or mounts");
  }
  const storage = run(["exec", id, "stat", "-f", "-c", "%T:%S:%b", DATA_DIR]);
  const [kind, block, blocks] = storage.stdout.split(":");
  if (!storage.ok || kind !== "tmpfs" || Number(block) * Number(blocks) !== GIB / 2) {
    throw new Error("Unverified disposable storage");
  }
}

async function checkAuthentication(port: number) {
  const probe = postgres({
    host: "127.0.0.1",
    port,
    username: USER,
    database: USER,
    password: () => "",
    max: 1,
    connect_timeout: 5,
  });
  try {
    await probe`SELECT 1`;
  } catch (err) {
    if (err instanceof postgres.PostgresError && err.code === "28P01") return;
    throw new Error("Unexpected disposable authentication result");
  } finally {
    await probe.end({ timeout: 5 });
  }
  throw new Error("Disposable database accepted an unauthenticated connection");
}

export function prepareFixture(
  args: readonly string[],
  handle: ReturnType<typeof newHandle>,
  run: Docker
) {
  const cached = run(["image", "inspect", "--format", "{{.Id}}", PGVECTOR_DOCKER_IMAGE]);
  if (!cached.ok || !/^sha256:[a-f0-9]{64}$/.test(cached.stdout))
    throw new Error("Missing cached test image");
  const image = cached.stdout;
  if (!args.length) return { image, receipt: null };
  if (args.length !== 1 || args[0] !== `--expect-image=${image}`)
    throw new Error("Disposable image pin mismatch or unexpected arguments");
  const ownerDigest = Bun.CryptoHasher.hash("sha256", handle.owner, "hex");
  return { image, receipt: { name: handle.name, ownerDigest } };
}

async function main() {
  const handle = newHandle(PURPOSE);
  const { image, receipt } = prepareFixture(process.argv.slice(2), handle, docker);
  // A private launcher can reconcile even an interruption before startup returns.
  if (receipt) console.error(JSON.stringify(receipt));
  const password = randomBytes(32).toString("hex");
  const { id, port } = await startThrowawayPostgres(handle, PURPOSE, USER, docker, {
    image,
    password,
  });
  try {
    if (receipt) console.error(JSON.stringify({ id }));
    verifyFixture({ id, image, port, owner: handle.owner }, docker);
    await checkAuthentication(port);
    const endpoint = new URL(`postgresql://127.0.0.1:${port}/${USER}`);
    endpoint.username = USER;
    endpoint.password = password;
    const url = endpoint.href;
    const first = postgres(url, { max: 1, onnotice: () => {} });
    const second = postgres(url, { max: 1, onnotice: () => {} });
    try {
      // Verify Docker's assigned port before bootstrapping even an empty schema.
      const [identity] = await first`SELECT current_setting('cluster_name') AS cluster,
        current_database() AS db, current_user AS actor, current_setting('data_directory') AS data_dir`;
      if (
        identity?.cluster !== THROWAWAY_CLUSTER_NAME ||
        identity.db !== USER ||
        identity.actor !== USER ||
        identity.data_dir !== DATA_DIR
      ) {
        throw new Error("Refusing to bootstrap an unverified disposable database");
      }
      await runPostgresSchemaMigrationsForBackend(url);
      const result = await verify(first, second);
      console.log(JSON.stringify(result));
    } finally {
      await Promise.all([first.end({ timeout: 5 }), second.end({ timeout: 5 })]);
    }
  } finally {
    removeThrowawayPostgres(handle);
  }
}

// Any failed assertion or cleanup must remain a nonzero exit even when
// the application logger handles an uncaught exception.
if (import.meta.main) {
  process.exitCode = 1;
  try {
    await main();
    process.exitCode = 0;
  } catch {
    // intentional-swallow: driver errors can echo the ephemeral credential.
    console.error(
      "Disposable peer check failed. Verify cleanup and the isolated test environment."
    );
  }
}
