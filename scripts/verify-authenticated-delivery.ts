#!/usr/bin/env bun
/**
 * Run with bun scripts/verify-authenticated-delivery.ts --execute.
 * Only synthetic data and the local image are used. No existing database is a target.
 */
import assert from "node:assert/strict";
import postgres from "postgres";
import { whyDatabaseIsLive } from "@minsky/domain/persistence/live-database";
import { postgresArchive } from "@minsky/domain/mesh/authenticated-delivery/postgres";
import {
  installDelivery,
  type AppServer,
  type OnCall,
  type Reply,
} from "@minsky/domain/mesh/authenticated-delivery/host";
import { READ_TOOL } from "@minsky/domain/mesh/authenticated-delivery/receipts";
import {
  FROM,
  ITEM,
  NOW,
  REQUEST,
  TO,
  TURN,
  example,
  register,
} from "@minsky/domain/mesh/authenticated-delivery/test-fixtures";
import { SERVER_VERSION } from "./lib/delivery-app-server";
import { checkProbeValue, ProbeMismatch, verifyAppServers } from "./lib/delivery-scenarios";
import { DeliveryPolicies } from "@minsky/domain/mesh/authenticated-delivery/authority";
import type {
  Archive,
  RecordState,
  Update,
} from "@minsky/domain/mesh/authenticated-delivery/types";
import {
  IMAGE,
  newHandle,
  removeThrowawayPostgres,
  startThrowawayPostgres,
} from "./lib/throwaway-postgres";

const PURPOSE = "protected-delivery";
const DATABASE = "fixture";
const TIMEOUT_SECONDS = 5;
const MAX_BODY_BYTES = 4096;
const FIXTURE_OUTPUT_BYTES = 2048;
const original = example();
const { binding } = original;
const inserted = { state: "inserted", receipt: { turnId: TURN, itemId: ITEM } } as const;

const policies = () => new DeliveryPolicies(new Map([[REQUEST, binding]]));
const writer = () => policies().guard(() => true);

// Confirm that an actual UPDATE blocked on a different connection rolls back on revocation.
async function raceRevocation(
  connection: postgres.Sql,
  blocker: postgres.Sql,
  archive: Archive,
  before: RecordState,
  next: Update
) {
  const [backend] = await connection<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
  assert(backend);
  const authority = policies();
  const guard = authority.guard(() => true);
  let pending: Promise<boolean> | undefined;
  let changing: Promise<boolean> | undefined;
  try {
    await blocker.begin(async (tx) => {
      const locked = await tx.unsafe(
        "SELECT request_id FROM public.peer_message_originals WHERE project_id = $1 AND request_id = $2 FOR UPDATE",
        [binding.projectId, binding.requestId]
      );
      assert.equal(locked.length, 1);
      pending = archive.advance(before, next, guard);
      const limit = AbortSignal.timeout(TIMEOUT_SECONDS * 1000);
      // Wait for this exact connection to block on this transaction before switching policy.
      for (;;) {
        const [row] = await tx.unsafe<{ blocked: boolean }[]>(
          "SELECT pg_backend_pid() = ANY(pg_blocking_pids($1)) AS blocked",
          [backend.pid]
        );
        if (row?.blocked === true) break;
        if (limit.aborted) throw new Error("No evidence lock observed");
        await Bun.sleep(20);
      }
      changing = authority.replace(new Map());
      assert.equal(guard.fresh(), false);
      // Release the row before awaiting the change. The writer holds the policy until rollback.
    });
    assert.equal(await pending, false);
    assert.equal(await changing, true);
    checkProbeValue("archive", await archive.read(binding), before);
  } finally {
    await Promise.allSettled([pending, changing]);
  }
}

async function race(a: Archive, b: Archive, first: postgres.Sql, second: postgres.Sql) {
  const wins = await Promise.all([a.reserve(original), b.reserve(original)]);
  assert.equal(wins.filter(Boolean).length, 1);
  assert.equal(await b.reserve({ ...original, body: "Conflicting content" }), false);
  const differentRequest = { ...binding, requestId: TO };
  assert.equal(await a.reserve({ ...original, binding: differentRequest }), false);
  const before = await b.read(binding);
  assert(before);
  checkProbeValue("archive", before, { original, evidence: { state: "reserved" } });
  const accepted = { state: "accepted", turnId: TURN } as const;
  await raceRevocation(first, second, a, before, accepted);
  const updated = await Promise.all([
    a.advance(before, accepted, writer()),
    b.advance(before, accepted, writer()),
  ]);
  assert.equal(updated.filter(Boolean).length, 1);
  const current = await a.read(binding);
  assert(current);
  assert.deepEqual(current.evidence, accepted);
  await raceRevocation(first, second, a, current, inserted);
  assert.equal(await b.advance(current, inserted, writer()), true);
  assert.equal(await a.advance(current, inserted, writer()), false);

  const other = { ...original, binding: { ...binding, projectId: FROM }, body: "Another project" };
  checkProbeValue("archive", await b.read(other.binding), undefined);
  assert.equal(await b.reserve(other), true);
  checkProbeValue("archive", (await a.read(other.binding))?.original, other);
}

// Replay only the receiver's dynamic-tool callback. A read should work without access to
// App Server history. Keep the original grant in place while the same chat changes tenure.
async function verifyRecipient(archive: Archive) {
  checkProbeValue("archive", await archive.read(binding), { original, evidence: inserted });
  const generation = crypto.randomUUID();
  const tenures = { rules: binding.sender.tenure, "tests-ci": binding.recipient.tenure };
  let receive: OnCall | undefined;
  const view = (callId: string) =>
    new Map([
      [
        REQUEST,
        {
          projectId: binding.projectId,
          generation,
          revision: binding.revision,
          register: JSON.stringify(register()),
          tenures,
          grants: [{ action: "read", binding, callback: { turnId: TURN, callId } }],
        },
      ],
    ]);
  const grants = new DeliveryPolicies(view("1"));
  function port(threadId: string): AppServer {
    return {
      threadId,
      active: () => TURN,
      onRequest(handler) {
        if (threadId === TO) receive = handler;
        return () => {
          if (threadId === TO) receive = undefined;
        };
      },
      async call() {
        throw new Error("Unexpected external request");
      },
    };
  }
  const stop = installDelivery({
    archive,
    nowMs: () => NOW,
    outputLimits: () => ({
      generation,
      projectId: binding.projectId,
      recipient: binding.recipient,
      revision: binding.revision,
      expiresAtMs: binding.expiresAtMs,
      deliveryBytes: FIXTURE_OUTPUT_BYTES,
      readBytes: FIXTURE_OUTPUT_BYTES,
    }),
    sender: port(FROM),
    recipient: port(TO),
    authority: {
      sender: FROM,
      recipient: TO,
      projectId: binding.projectId,
      generation,
      maxOriginalBytes: MAX_BODY_BYTES,
      policies: grants,
    },
  });
  async function read(id: number) {
    assert(receive);
    const replies: Reply[] = [];
    await receive(
      {
        id,
        method: "item/tool/call",
        params: {
          tool: READ_TOOL,
          threadId: TO,
          turnId: TURN,
          callId: String(id),
          namespace: null,
          arguments: { requestId: REQUEST },
        },
      },
      (reply) => replies.push(reply)
    );
    assert.equal(replies.length, 1);
    const [reply] = replies;
    assert(reply);
    return { success: reply.success, result: JSON.parse(reply.contentItems[0].text) };
  }
  try {
    const valid = { success: true, result: { state: "original", binding, body: original.body } };
    checkProbeValue("original read", await read(1), valid);
    tenures["tests-ci"]++;
    // Approve the new call independently, so stale tenure alone must deny it.
    assert(await grants.replace(view("2")));
    checkProbeValue("original read", await read(2), {
      success: false,
      result: { state: "unavailable" },
    });
  } finally {
    stop();
  }
}

let stage = "starting disposable database";
async function run(appServer: boolean) {
  const handle = newHandle(PURPOSE);
  const { port } = await startThrowawayPostgres(handle, PURPOSE, DATABASE);
  const clients: postgres.Sql[] = [];
  async function connect() {
    const sql = postgres({
      host: "127.0.0.1",
      port,
      username: DATABASE,
      database: DATABASE,
      password: () => "",
      max: 1,
      connect_timeout: TIMEOUT_SECONDS,
      ssl: false,
    });
    clients.push(sql);
    assert.equal(await whyDatabaseIsLive(sql), null);
    return sql;
  }
  async function disconnect() {
    await Promise.all(clients.splice(0).map((sql) => sql.end({ timeout: TIMEOUT_SECONDS })));
  }
  try {
    stage = "verifying server identity";
    const first = await connect();
    const second = await connect();
    stage = "creating synthetic table";
    // This is the storage contract for the probe. It does not migrate an existing database.
    await first`CREATE TABLE public.peer_message_originals (
      project_id uuid NOT NULL, request_id uuid NOT NULL, attempt_id uuid NOT NULL,
      original text NOT NULL CHECK(length(original) > 0),
      evidence text CHECK(length(evidence) > 0),
      PRIMARY KEY(project_id, request_id), UNIQUE(project_id, attempt_id)
    )`;
    const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
      "encrypt",
      "decrypt",
    ]);
    const open = (sql: postgres.Sql) => postgresArchive(sql, crypto, key);
    if (appServer) {
      const freshArchive = async () => open(await connect());
      stage = "busy turn and v2 compaction";
      const counter = await verifyAppServers("v2", freshArchive);
      stage = "busy turn and local compaction";
      const hold = await verifyAppServers("unsupported", freshArchive);
      stage = "cleaning up";
      return { server: SERVER_VERSION, cases: [counter, hold] };
    }
    stage = "checking concurrent reservations and evidence";
    await race(open(first), open(second), first, second);
    const rows = await first`SELECT original, evidence FROM public.peer_message_originals`;
    assert.equal(rows.length, 2);
    assert(!JSON.stringify(rows).includes("Hold orders"));
    assert(!JSON.stringify(rows).includes(JSON.stringify(ITEM)));
    stage = "reopening storage and checking read authorization";
    await disconnect();
    await verifyRecipient(open(await connect()));
    stage = "cleaning up";
    return {
      reservationWinners: 1,
      evidenceWinners: 1,
      staleUpdatesRolledBack: 2,
      projectIsolation: true,
      freshConnectionRead: true,
      staleTenureDenied: true,
    };
  } finally {
    try {
      await disconnect();
    } finally {
      removeThrowawayPostgres(handle);
    }
  }
}

const args = Bun.argv.slice(2);
const appServer = args[0] === "--app-server";
if (appServer) args.shift();
const command = `bun scripts/verify-authenticated-delivery.ts${appServer ? " --app-server" : ""} --execute`;
if (args.length === 0) {
  const plan = appServer
    ? `One disposable database. Two serial cases on bundled App Server ${SERVER_VERSION}. Use fresh homes, scripted loopback inputs, refuse oversized delivery, then read, revoke, compact, restart and verify. Remove fixtures.`
    : "Create one labelled loopback database, test two synthetic rows, two revocations under row locks and remove it.";
  console.log(JSON.stringify({ mode: "preview", plan, image: IMAGE, command }));
} else if (args.length === 1 && args[0] === "--execute") {
  try {
    const outcome = await run(appServer);
    console.log(JSON.stringify({ result: "passed", ...outcome }));
  } catch (error) {
    // The exception could include a private row, database arguments or the assertion value.
    const mismatch =
      error instanceof ProbeMismatch
        ? {
            check: error.stage,
            receivedBytes: error.receivedBytes,
            expectedBytes: error.expectedBytes,
          }
        : undefined;
    console.error(JSON.stringify({ result: "failed", purpose: PURPOSE, stage, mismatch }));
    process.exitCode = 1;
  }
} else {
  console.error(JSON.stringify({ result: "invalid arguments", command }));
  process.exitCode = 2;
}
