#!/usr/bin/env bun
/**
 * bun scripts/verify-interchat-dispatch.ts previews a synthetic test.
 * Add --execute for one marked, throwaway Postgres. No installed client is contacted.
 */
import assert from "node:assert/strict";
import postgres from "postgres";
import { whyDatabaseIsLive } from "@minsky/domain/persistence/live-database";
import {
  createInterchatDispatch,
  type ProtectedWriter,
} from "@minsky/domain/mesh/authenticated-delivery/dispatch";
import { postgresDispatchArchive } from "@minsky/domain/mesh/authenticated-delivery/dispatch-archive";
import { dispatchFixture } from "@minsky/domain/mesh/authenticated-delivery/dispatch-fixtures";
import {
  deliveryLink,
  type DeliveryLink,
  type ProtectedAttempt,
} from "@minsky/domain/mesh/authenticated-delivery/dispatch-model";
import { ITEM, PROJECT, TO, TURN } from "@minsky/domain/mesh/authenticated-delivery/test-fixtures";
import {
  IMAGE,
  newHandle,
  removeThrowawayPostgres,
  startThrowawayPostgres,
} from "./lib/throwaway-postgres";

const PURPOSE = "interchat-dispatch";
const DATABASE = "fixture";
const TIMEOUT_SECONDS = 5;
const REFUSED = "unavailable";
const UNKNOWN = "unconfirmed";
const ACCEPTED = "accepted";
const INSERTED = "inserted";
const LINK = `SELECT project_id AS "projectId", logical_id AS "requestId",
  delivery_id AS "deliveryId", attempt_id AS "attemptId"
  FROM fixture_links WHERE project_id = $1 AND logical_id = $2`;
let stage = "creating disposable server";

type Client = postgres.Sql;
type Tx = postgres.TransactionSql;
type Fixture = ReturnType<typeof dispatchFixture>;

/** Synthetic lock and link only. The application owns the real logical store. */
async function setup(sql: Client) {
  await sql`CREATE TABLE fixture_requests (project_id uuid, logical_id uuid,
    PRIMARY KEY (project_id, logical_id))`;
  await sql`CREATE TABLE public.peer_message_originals (
    project_id uuid NOT NULL, request_id uuid NOT NULL, attempt_id uuid NOT NULL,
    original text NOT NULL, evidence text, PRIMARY KEY(project_id, request_id),
    UNIQUE(project_id, attempt_id), UNIQUE(project_id, request_id, attempt_id))`;
  await sql`CREATE TABLE fixture_links (
    project_id uuid NOT NULL, logical_id uuid NOT NULL,
    delivery_id uuid NOT NULL, attempt_id uuid NOT NULL,
    PRIMARY KEY(project_id, logical_id),
    FOREIGN KEY(project_id, logical_id) REFERENCES fixture_requests(project_id, logical_id),
    FOREIGN KEY(project_id, delivery_id, attempt_id)
      REFERENCES public.peer_message_originals(project_id, request_id, attempt_id))`;
}

async function request(sql: Client, kind: "service" | "chat") {
  const fixture = dispatchFixture(kind);
  const id = crypto.randomUUID();
  fixture.attempt.submission.requestId = id;
  fixture.attempt.submission.sourceRef = `event:${id}`;
  fixture.attempt.deliveryId = crypto.randomUUID();
  fixture.attempt.attemptId = crypto.randomUUID();
  fixture.permission.attempt = structuredClone(fixture.attempt);
  await sql`INSERT INTO fixture_requests VALUES (${PROJECT}, ${id})`;
  return fixture;
}

interface Faults {
  between?(tx: Tx): Promise<void>;
  afterLink?(): void;
  afterCommit?(): void;
}

function logicalWriter(
  sql: Client,
  attempt: ProtectedAttempt,
  faults: Faults
): ProtectedWriter<Tx> {
  const locked = structuredClone(attempt);
  const { projectId, requestId } = deliveryLink(locked);
  const parameters = [projectId, requestId];
  return {
    async transaction(work) {
      const result = await sql.begin(async (tx) => ({ vote: await work(tx) }));
      faults.afterCommit?.();
      return result.vote;
    },
    async lock(tx) {
      const found = await tx.unsafe(
        "SELECT 1 FROM fixture_requests WHERE project_id = $1 AND logical_id = $2 FOR UPDATE",
        parameters
      );
      if (found.length !== 1) return undefined;
      const existing = await tx.unsafe(LINK, parameters);
      return existing.length === 0 ? locked : undefined;
    },
    async link(tx, expected) {
      await faults.between?.(tx);
      assert.deepEqual(expected, locked);
      await tx.unsafe("INSERT INTO fixture_links VALUES ($1, $2, $3, $4)", [
        ...parameters,
        expected.deliveryId,
        expected.attemptId,
      ]);
      faults.afterLink?.();
      const [row] = await tx.unsafe<DeliveryLink[]>(LINK, parameters);
      return row;
    },
    async linked() {
      const [row] = await sql.unsafe<DeliveryLink[]>(LINK, parameters);
      return row;
    },
  };
}

function bind(sql: Client, key: CryptoKey, fixture: Fixture, faults: Faults = {}) {
  return createInterchatDispatch(
    fixture.host,
    logicalWriter(sql, fixture.attempt, faults),
    postgresDispatchArchive(sql, crypto, key),
    fixture.issue()
  );
}

async function visible(sql: Client, attempt: ProtectedAttempt, present: boolean) {
  const link = deliveryLink(attempt);
  const [state] = await sql<{ archive: number; links: number; exact: number }[]>`
    SELECT (SELECT COUNT(*)::int FROM public.peer_message_originals
            WHERE project_id = ${PROJECT} AND request_id = ${attempt.deliveryId}) AS archive,
           (SELECT COUNT(*)::int FROM fixture_links
            WHERE project_id = ${PROJECT} AND logical_id = ${link.requestId}) AS links,
           (SELECT COUNT(*)::int FROM fixture_links
            WHERE project_id = ${PROJECT} AND logical_id = ${link.requestId}
            AND delivery_id = ${link.deliveryId} AND attempt_id = ${link.attemptId}) AS exact`;
  assert(state);
  const count = Number(present);
  assert.equal(state.archive, count);
  assert.equal(state.links, count);
  assert.equal(state.exact, count);
}

async function rollback(first: Client, observer: Client, key: CryptoKey) {
  const f = await request(first, "chat");
  let inserted = false;
  const port = bind(first, key, f, {
    between: async () => visible(observer, f.attempt, false),
    afterLink() {
      inserted = true;
      throw new Error("Deliberate transaction rollback");
    },
  });
  assert.equal(await port.dispatch(), REFUSED);
  assert(inserted);
  await visible(observer, f.attempt, false);
  assert.equal(f.writes.length, 0);
}

// The losing connection must actually wait for the lock on this exact request.
async function race(first: Client, second: Client, observer: Client, key: CryptoKey) {
  const winner = await request(first, "service");
  const other = dispatchFixture("service");
  other.attempt = {
    ...winner.attempt,
    deliveryId: crypto.randomUUID(),
    attemptId: crypto.randomUUID(),
  };
  other.permission.attempt = structuredClone(other.attempt);
  const [loser] = await second<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
  assert(loser);
  let losing: Promise<string> | undefined;
  let readAtEntry: Promise<void> | undefined;
  let contended = false;
  winner.onWrite = () => {
    readAtEntry = visible(observer, winner.attempt, true);
  };
  const port = bind(first, key, winner, {
    between: async (tx) => {
      await visible(observer, winner.attempt, false);
      losing = bind(second, key, other).dispatch();
      const limit = AbortSignal.timeout(TIMEOUT_SECONDS * 1000);
      for (;;) {
        const [state] = await tx.unsafe<{ blocked: boolean }[]>(
          "SELECT pg_backend_pid() = ANY(pg_blocking_pids($1)) AS blocked",
          [loser.pid]
        );
        if (state?.blocked === true) {
          contended = true;
          return;
        }
        if (limit.aborted) throw new Error("No writer contention");
        await Bun.sleep(20);
      }
    },
  });
  try {
    assert.equal(await port.dispatch(), ACCEPTED);
    assert.equal(await losing, REFUSED);
    assert(contended && readAtEntry);
    await readAtEntry;
    assert.equal(winner.writes.length, 1);
    assert.equal(other.writes.length, 0);
    assert.equal(winner.message().body, winner.attempt.submission.body);
    assert.deepEqual(winner.message().sender, winner.attempt.grant.principal);
    const [row] = await observer`SELECT 1 FROM public.peer_message_originals
      WHERE project_id = ${PROJECT} AND request_id = ${other.attempt.deliveryId}`;
    assert(!row);
  } finally {
    await Promise.allSettled([losing, readAtEntry]);
  }
}

async function ambiguous(first: Client, observer: Client, key: CryptoKey) {
  const lost = await request(first, "service");
  let withheld = false;
  const uncertain = bind(first, key, lost, {
    afterCommit() {
      withheld = true;
      throw new Error("Deliberately withheld commit response");
    },
  });
  assert.equal(await uncertain.dispatch(), UNKNOWN);
  assert(withheld);
  await visible(observer, lost.attempt, true);
  assert.equal(await bind(observer, key, lost).dispatch(), REFUSED);
  assert.equal(lost.writes.length, 0);

  const stale = await request(first, "chat");
  const revoked = bind(first, key, stale, {
    afterCommit() {
      stale.permission.attempt.appointment.recipient.tenure++;
    },
  });
  assert.equal(await revoked.dispatch(), UNKNOWN);
  assert.equal(
    stale.permission.attempt.appointment.recipient.tenure,
    stale.attempt.appointment.recipient.tenure + 1
  );
  await visible(observer, stale.attempt, true);
  assert.equal(stale.writes.length, 0);
}

async function recover(first: Client, reconnect: () => Promise<Client>, key: CryptoKey) {
  const f = await request(first, "chat");
  let entered = false;
  f.onWrite = () => {
    entered = true;
    throw new Error("Deliberately withheld acceptance");
  };
  assert.equal(await bind(first, key, f).dispatch(), UNKNOWN);
  assert(entered);
  assert.equal(f.writes.length, 1);
  assert.deepEqual(f.message().sender, f.attempt.grant.principal);
  const reader = await reconnect();
  await visible(reader, f.attempt, true);
  assert.equal(await bind(reader, key, f).dispatch(), REFUSED);
  const item = {
    id: ITEM,
    name: "deliver_message",
    namespace: "minsky",
    kind: "delegation",
    type: "functionCallOutput",
    output: f.output(),
  };
  const turn = { id: TURN, status: "completed", itemsView: "full", items: [item] };
  f.permission.action = "reconcile";
  f.history = { thread: { id: TO, turns: [turn] } };
  f.item = { truncated: true, data: [{ turnId: TURN, item }] };
  assert.equal(await bind(reader, key, f).reconcile(), UNKNOWN);
  f.item = { data: [{ turnId: TURN, item }] };
  assert.equal(await bind(reader, key, f).reconcile(), INSERTED);
  const cold = postgresDispatchArchive(await reconnect(), crypto, key);
  const record = await cold.read(f.attempt);
  assert.deepEqual(record?.attempt, f.attempt);
  assert.deepEqual(record?.evidence, { state: INSERTED, receipt: { turnId: TURN, itemId: ITEM } });
  assert.equal(f.writes.length, 1);
}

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
      connection: { statement_timeout: TIMEOUT_SECONDS * 2000 },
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
    const observer = await connect();
    const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
      "encrypt",
      "decrypt",
    ]);
    stage = "creating isolated fixture tables";
    await setup(first);
    stage = "rolling back both changes";
    await rollback(first, observer, key);
    stage = "racing independent writers";
    await race(first, second, observer, key);
    stage = "withholding commit and revoking the appointment";
    await ambiguous(first, observer, key);
    stage = "cold recovery after lost send result";
    await recover(first, connect, key);
    stage = "cleaning up";
    return { rollbacks: 1, raceWinners: 1, suppressed: 2, recovered: 1, duplicateWrites: 0 };
  } finally {
    try {
      await disconnect();
    } finally {
      removeThrowawayPostgres(handle);
    }
  }
}

const args = Bun.argv.slice(2);
const command = "bun scripts/verify-interchat-dispatch.ts --execute";
if (args.length === 0) {
  const plan =
    "Create one marked disposable database on loopback, verify synthetic writer contention, rollback and recovery, then remove it.";
  console.log(JSON.stringify({ mode: "preview", plan, image: IMAGE, command }));
} else if (args.length === 1 && args[0] === "--execute") {
  try {
    const outcome = await run();
    console.log(JSON.stringify({ result: "passed", ...outcome }));
  } catch {
    // Report the failed phase only. A database or assertion error may contain the private row.
    console.error(JSON.stringify({ result: "failed", purpose: PURPOSE, stage }));
    process.exitCode = 1;
  }
} else {
  console.error(JSON.stringify({ result: "invalid arguments", command }));
  process.exitCode = 2;
}
