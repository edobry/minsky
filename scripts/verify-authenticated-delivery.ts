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
import type { Archive } from "@minsky/domain/mesh/authenticated-delivery/types";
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
const original = example();
const { binding } = original;
const inserted = { state: "inserted", receipt: { turnId: TURN, itemId: ITEM } } as const;

async function race(a: Archive, b: Archive) {
  const wins = await Promise.all([a.reserve(original), b.reserve(original)]);
  assert.equal(wins.filter(Boolean).length, 1);
  assert.equal(await b.reserve({ ...original, body: "Conflicting content" }), false);
  const differentRequest = { ...binding, requestId: TO };
  assert.equal(await a.reserve({ ...original, binding: differentRequest }), false);
  const before = await b.read(binding);
  assert(before);
  assert.deepEqual(before, { original, evidence: { state: "reserved" } });
  const accepted = { state: "accepted", turnId: TURN } as const;
  const updated = await Promise.all([a.advance(before, accepted), b.advance(before, accepted)]);
  assert.equal(updated.filter(Boolean).length, 1);
  const current = await a.read(binding);
  assert(current);
  assert.deepEqual(current.evidence, accepted);
  assert.equal(await b.advance(current, inserted), true);
  assert.equal(await a.advance(current, inserted), false);

  const other = { ...original, binding: { ...binding, projectId: FROM }, body: "Another project" };
  assert.equal(await b.read(other.binding), undefined);
  assert.equal(await b.reserve(other), true);
  assert.deepEqual((await a.read(other.binding))?.original, other);
}

// Replay only the receiver's dynamic-tool callback. A read should work without access to
// App Server history. Keep the original grant in place while the same chat changes tenure.
async function verifyRecipient(archive: Archive) {
  assert.deepEqual(await archive.read(binding), { original, evidence: inserted });
  const generation = crypto.randomUUID();
  const tenures = { rules: binding.sender.tenure, "tests-ci": binding.recipient.tenure };
  let receive: OnCall | undefined;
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
    sender: port(FROM),
    recipient: port(TO),
    authority: {
      sender: FROM,
      recipient: TO,
      projectId: binding.projectId,
      generation,
      maxOriginalBytes: MAX_BODY_BYTES,
      current: (id) =>
        id === REQUEST
          ? {
              projectId: binding.projectId,
              generation,
              revision: binding.revision,
              register: JSON.stringify(register()),
              tenures,
              grants: [{ action: "read", binding }],
            }
          : undefined,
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
    assert.deepEqual(await read(1), valid);
    tenures["tests-ci"]++;
    assert.deepEqual(await read(2), { success: false, result: { state: "unavailable" } });
  } finally {
    stop();
  }
}

let stage = "starting disposable database";
async function run() {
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
    stage = "checking concurrent reservations and evidence";
    await race(open(first), open(second));
    const rows = await first`SELECT original, evidence FROM public.peer_message_originals`;
    assert.equal(rows.length, 2);
    assert(!JSON.stringify(rows).includes("Hold orders"));
    assert(!JSON.stringify(rows).includes(JSON.stringify(ITEM)));
    stage = "reopening storage and checking read authorization";
    await disconnect();
    await verifyRecipient(open(await connect()));
    stage = "cleaning up";
  } finally {
    try {
      await disconnect();
    } finally {
      removeThrowawayPostgres(handle);
    }
  }
}

const args = Bun.argv.slice(2);
const command = "bun scripts/verify-authenticated-delivery.ts --execute";
if (args.length === 0) {
  console.log(
    JSON.stringify({
      mode: "preview",
      plan: "Create one labelled loopback database, test two synthetic rows and remove it.",
      image: IMAGE,
      command,
    })
  );
} else if (args.length === 1 && args[0] === "--execute") {
  try {
    await run();
    console.log(
      JSON.stringify({
        result: "passed",
        reservationWinners: 1,
        evidenceWinners: 1,
        projectIsolation: true,
        freshConnectionRead: true,
        staleTenureDenied: true,
      })
    );
  } catch {
    // The exception could include a private row, database arguments or the assertion value.
    console.error(JSON.stringify({ result: "failed", purpose: PURPOSE, stage }));
    process.exitCode = 1;
  }
} else {
  console.error(JSON.stringify({ result: "invalid arguments", command }));
  process.exitCode = 2;
}
