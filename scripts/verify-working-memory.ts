#!/usr/bin/env bun
/** Exercise the protected adapter on one marked disposable Postgres. No agent or API calls. */
import assert from "node:assert/strict";
import postgres from "postgres";
import { whyDatabaseIsLive } from "@minsky/domain/persistence/live-database";
import { createWorkingMemory } from "@minsky/domain/memory/working-memory/service";
import { postgresRepository } from "@minsky/domain/memory/working-memory/postgres";
import {
  checkpoint,
  type Brief,
  type Host,
  type Permission,
  type Result,
} from "@minsky/domain/memory/working-memory/contract";
import {
  docker,
  IMAGE,
  newHandle,
  removeThrowawayPostgres,
  startThrowawayPostgres,
} from "./lib/throwaway-postgres";

import { checkBrief, senderFirst, withdrawalFirst } from "./lib/working-memory-withdrawal";
import {
  PURPOSE,
  verifyImage,
  trackedDocker,
  verifyContainer,
  verifyAbsent,
} from "./lib/working-memory-fixture";

const DATABASE = "fixture";
// Match the isolated interchat verifier's connection and statement budgets.
const TIMEOUT_SECONDS = 5;
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const scope = {
  principalId: id(1),
  projectId: id(2),
  assignmentId: id(3),
  registerId: id(4),
  area: "memory",
};
type Owner = Permission["owner"];
const a: Owner = { holderApp: "codex", holderId: id(5), tenure: 1, appointmentRevision: 1 };
const b: Owner = { holderApp: "antigravity", holderId: id(6), tenure: 2, appointmentRevision: 4 };
const position = {
  taskId: "mt#12",
  workspaceId: id(7),
  workspaceRevision: 1,
  taskRevision: 1,
  instructionRevision: 1,
  verifiedThrough: id(8),
};
const marker = "invented-private-lighthouse";
const facts = [
  { kind: "goal", id: id(12), version: 1, text: marker },
  { kind: "constraint", id: id(13), version: 1, text: "Keep the lamp lit." },
  { kind: "open", id: id(14), version: 2, text: "Verify the hinge." },
  { kind: "decision", id: id(16), version: 1, text: "Use brass.", reason: "It resists salt." },
  { kind: "observed", id: id(17), version: 1, text: "The paint was drying." },
  { kind: "authority", id: id(18), version: 1 },
  { kind: "next", id: id(15), version: 1, text: "Check for corrosion." },
];
const resume = { action: "resume" } as const;
const save = { action: "save", expectedRevision: 0 } as const;
const refresh = { action: "save", expectedRevision: 1 } as const;
let stage = "starting fixture";

async function setup(sql: postgres.Sql) {
  await sql`CREATE TABLE fixture_appointments (
    project_id uuid NOT NULL, assignment_id uuid NOT NULL,
    subject jsonb NOT NULL, holder jsonb NOT NULL, previous_holder jsonb,
    transfer_revision integer, source_facts jsonb NOT NULL, source_position jsonb NOT NULL,
    PRIMARY KEY (project_id, assignment_id))`;
  await sql`INSERT INTO fixture_appointments VALUES (
    ${scope.projectId}, ${scope.assignmentId}, ${sql.json(scope)}, ${sql.json(a)}, NULL, NULL,
    ${sql.json(facts)}, ${sql.json(position)})`;
  await sql`CREATE TABLE agent_working_memory (
    project_id uuid NOT NULL, assignment_id uuid NOT NULL,
    revision bigint NOT NULL CHECK (revision > 0), record jsonb NOT NULL,
    PRIMARY KEY (project_id, assignment_id, revision))`;
}

function actor(
  sql: postgres.Sql,
  owner: Owner,
  operation: Permission["operation"],
  subject = scope
) {
  const permit: Permission = {
    actor: "parent",
    scope: subject,
    owner,
    generation: id(9),
    expiresAtMs: 200,
    operation,
  };
  const control = {
    now: 100,
    visible: true,
    revokeDuringRead: false,
    expireDuringRead: false,
    reads: 0,
  };
  const repository = postgresRepository(sql, {
    async lockCurrentAppointment(tx, expected) {
      const rows = await tx.unsafe(
        `SELECT subject, holder, previous_holder, transfer_revision FROM fixture_appointments
         WHERE project_id = $1 AND assignment_id = $2 FOR UPDATE`,
        [expected.scope.projectId, expected.scope.assignmentId]
      );
      const row = rows[0];
      if (!row || rows.length !== 1) return undefined;
      const active = { scope: row.subject, owner: row.holder, phase: "active" };
      if (expected.operation.action !== "transfer") return active;
      return {
        ...active,
        transfer: { from: row.previous_holder, expectedRevision: row.transfer_revision },
      };
    },
    async resolve(tx, expected) {
      control.reads++;
      const rows = await tx.unsafe(
        `SELECT subject, holder, source_facts, source_position FROM fixture_appointments
         WHERE project_id = $1 AND assignment_id = $2`,
        [expected.scope.projectId, expected.scope.assignmentId]
      );
      const row = rows[0];
      if (!row || rows.length !== 1) return undefined;
      if (control.revokeDuringRead) permit.generation = id(10);
      if (control.expireDuringRead) control.now = permit.expiresAtMs;
      return {
        scope: row.subject,
        owner: row.holder,
        visible: control.visible,
        active: true,
        complete: true,
        position: row.source_position,
        facts: row.source_facts,
      };
    },
  });
  const received: Brief[] = [];
  const host: Host = {
    repository,
    nowMs: () => control.now,
    current: () => permit,
    deliver(brief) {
      received.push(brief);
      return true;
    },
  };
  return { run: createWorkingMemory(host), host, received, control, permit, repository };
}

// Use a second synthetic assignment so malformed fixtures cannot change the normal history.
async function checkStorage(
  sql: postgres.Sql,
  writer: postgres.Sql,
  observer: postgres.Sql,
  first: unknown
) {
  const subject = { ...scope, assignmentId: id(19) };
  const row = { ...checkpoint.parse(first), scope: subject };
  await sql`INSERT INTO fixture_appointments VALUES (
    ${subject.projectId}, ${subject.assignmentId}, ${sql.json(subject)}, ${sql.json(a)}, NULL, NULL,
    ${sql.json(facts)}, ${sql.json(position)})`;
  await sql`INSERT INTO agent_working_memory VALUES (
    ${subject.projectId}, ${subject.assignmentId}, 1, ${sql.json(row)})`;
  const { permit, repository } = actor(sql, a, refresh, subject);
  // Here the protected caller proposes a bad append. Exercise the SQL guard itself.
  for (const revision of [1, 3]) {
    await assert.rejects(
      repository.run(
        permit,
        () => true,
        async () => ({
          result: { state: "saved", revision },
          append: { ...row, revision },
        })
      ),
      /Working memory unavailable/
    );
  }
  const stored = await sql`SELECT record FROM agent_working_memory
    WHERE project_id = ${subject.projectId} AND assignment_id = ${subject.assignmentId}`;
  assert.deepEqual(
    stored.map((r) => r.record),
    [row]
  );

  const reacquired = { ...a, tenure: 3, appointmentRevision: 6 };
  const stale = actor(sql, a, resume, subject);
  const race = { reader: sql, writer, observer, scope: subject, successor: reacquired };
  const timeoutMs = TIMEOUT_SECONDS * 1000;
  await withdrawalFirst({ ...race, host: stale.host, timeoutMs });
  assert.deepEqual(stale.received, []);
  assert.equal(stale.control.reads, 0);
  const sameConversation = actor(sql, reacquired, resume, subject);
  assert.deepEqual(await sameConversation.run(resume), { state: "verify" });
  assert.equal(sameConversation.control.reads, 0);

  // Even the current owner must not receive a row with a different internal revision.
  const broken = { ...row, owner: reacquired };
  await sql`INSERT INTO agent_working_memory VALUES (
    ${subject.projectId}, ${subject.assignmentId}, 2, ${sql.json(broken)})`;
  const corrupt = actor(sql, reacquired, resume, subject);
  assert.deepEqual(await corrupt.run(resume), { state: "verify" });
  assert.equal(corrupt.control.reads, 0);
  return { rejectedAppends: 2, withheld: 3 };
}

async function exercise(
  first: postgres.Sql,
  second: postgres.Sql,
  connect: () => Promise<postgres.Sql>
) {
  const observed: Result["state"][] = [];
  function check(value: Result, state: Result["state"], revision?: number, received?: Brief[]) {
    observed.push(value.state);
    assert.deepEqual(value, state === "verify" ? { state } : { state, revision });
    if (state === "resumed") checkBrief(received, revision, facts, position);
  }
  stage = "competing writes";
  const attempts = await Promise.all([first, second].map((sql) => actor(sql, a, save).run(save)));
  assert.deepEqual(attempts.map((r) => r.state).sort(), ["saved", "verify"]);
  for (const value of attempts) check(value, value.state, 1);

  stage = "fresh connection";
  const third = await connect();
  const original = actor(third, a, resume);
  check(await original.run(resume), "resumed", 1, original.received);
  stage = "expiry and source changes";
  const expired = actor(third, a, refresh);
  expired.control.now = 200;
  check(await expired.run(refresh), "verify");
  assert.equal(expired.control.reads, 0);
  const hidden = actor(second, a, resume);
  hidden.control.visible = false;
  check(await hidden.run(resume), "verify");
  const revoked = actor(second, a, refresh);
  revoked.control.revokeDuringRead = true;
  check(await revoked.run(refresh), "verify");
  assert.equal(revoked.control.reads, 1);
  const elapsed = actor(third, a, refresh);
  elapsed.control.expireDuringRead = true;
  check(await elapsed.run(refresh), "verify");
  assert.equal(elapsed.control.reads, 1);

  await first`UPDATE fixture_appointments SET source_position = ${first.json({ ...position, instructionRevision: 2 })}
    WHERE project_id = ${scope.projectId} AND assignment_id = ${scope.assignmentId}`;
  check(await actor(third, a, resume).run(resume), "verify");
  const changed = facts.map((fact) =>
    fact.kind === "constraint" ? { ...fact, version: 2 } : fact
  );
  await first`UPDATE fixture_appointments SET source_position = ${first.json(position)},
    source_facts = ${first.json(changed)}
    WHERE project_id = ${scope.projectId} AND assignment_id = ${scope.assignmentId}`;
  check(await actor(third, a, resume).run(resume), "verify");

  stage = "transfer and original owner refusal";
  const previous = { ...a, appointmentRevision: 2 };
  await first`UPDATE fixture_appointments SET holder = ${first.json(previous)}, source_facts = ${first.json(facts)}
    WHERE project_id = ${scope.projectId} AND assignment_id = ${scope.assignmentId}`;
  check(await actor(third, previous, resume).run(resume), "verify");
  await first`UPDATE fixture_appointments SET previous_holder = holder, holder = ${first.json(b)}, transfer_revision = 2
    WHERE project_id = ${scope.projectId} AND assignment_id = ${scope.assignmentId}`;
  const former = actor(first, previous, resume);
  check(await former.run(resume), "verify");
  assert.equal(former.control.reads, 0);
  check(await actor(second, b, resume).run(resume), "verify");
  const transfer = { action: "transfer", expectedRevision: 1 } as const;
  const accept = { ...transfer, from: previous };
  const wrongRevision = actor(second, b, accept);
  check(await wrongRevision.run(transfer), "verify");
  assert.equal(wrongRevision.control.reads, 0);
  await first`UPDATE fixture_appointments SET transfer_revision = 1
    WHERE project_id = ${scope.projectId} AND assignment_id = ${scope.assignmentId}`;
  const wrongPredecessor = actor(second, b, { ...transfer, from: a });
  check(await wrongPredecessor.run(transfer), "verify");
  assert.equal(wrongPredecessor.control.reads, 0);
  check(await actor(second, b, accept).run(transfer), "transferred", 2);
  check(await actor(third, previous, resume).run(resume), "verify");

  stage = "retirement";
  const current = { ...b, appointmentRevision: 5 };
  const successor = actor(third, b, resume);
  const race = { reader: third, writer: first, observer: second, scope, successor: current };
  const timeoutMs = TIMEOUT_SECONDS * 1000;
  const receipt = await senderFirst({ ...race, host: successor.host, timeoutMs });
  check(receipt, "resumed", 2, successor.received);
  const retire = { action: "retire", expectedRevision: 2 } as const;
  check(await actor(second, b, retire).run(retire), "verify");
  const withdrawal = actor(second, current, retire);
  withdrawal.control.visible = false;
  check(await withdrawal.run(retire), "retired", 3);
  assert.equal(withdrawal.control.reads, 0);
  check(await actor(first, current, resume).run(resume), "verify");
  const late = { action: "save", expectedRevision: 3 } as const;
  check(await actor(third, current, late).run(late), "verify");
  const records = await third`SELECT revision, record FROM agent_working_memory ORDER BY revision`;
  assert.deepEqual(
    records.map((r) => Number(r.revision)),
    [1, 2, 3]
  );
  assert.equal(JSON.stringify(records).includes(marker), false);
  stage = "conflicting revisions and reacquisition";
  const storage = await checkStorage(first, second, third, records[0]?.record);
  return {
    storage,
    withdrawalOrders: 2,
    restored: observed.filter((s) => s === "resumed").length,
    withheld: observed.filter((s) => s === "verify").length,
    repeatedWrites: attempts.filter((r) => r.state === "saved").length - 1,
    revisions: records.length,
  };
}

async function run(image: string) {
  stage = "checking local image";
  verifyImage(docker, image);
  const handle = newHandle(PURPOSE);
  const tracked = trackedDocker(docker);
  const clients: postgres.Sql[] = [];
  let ready = false;
  // Keep the receipt limited to the generated disposable identity. No SQL or source content.
  console.log(JSON.stringify({ mode: "fixture", ...handle, image }));
  try {
    stage = "starting fixture";
    const fixture = await startThrowawayPostgres(handle, PURPOSE, DATABASE, tracked.run, { image });
    ready = true;
    stage = "checking fixture identity and limits";
    assert.equal(fixture.id, tracked.container());
    verifyContainer(docker, { ...handle, ...fixture, image });
    const connect = async () => {
      const sql = postgres({
        host: "127.0.0.1",
        port: fixture.port,
        username: DATABASE,
        database: DATABASE,
        password: () => "",
        max: 1,
        ssl: false,
        connect_timeout: TIMEOUT_SECONDS,
        connection: { statement_timeout: TIMEOUT_SECONDS * 2000 },
      });
      clients.push(sql);
      assert.equal(await whyDatabaseIsLive(sql), null);
      return sql;
    };
    stage = "checking fixture marker";
    const first = await connect();
    await setup(first);
    const counters = await exercise(first, await connect(), connect);
    stage = "cleanup";
    return counters;
  } finally {
    const container = tracked.container();
    const closed = await Promise.allSettled(
      clients.map((sql) => sql.end({ timeout: TIMEOUT_SECONDS }))
    );
    const failedStage = stage;
    stage = "cleanup";
    try {
      // On startup failure the shared helper already attempts removal. Never reissue it.
      if (ready) removeThrowawayPostgres(handle, tracked.run);
    } finally {
      verifyAbsent(docker, handle, container);
      console.log(JSON.stringify({ container, absent: true }));
    }
    assert.ok(closed.every((result) => result.status === "fulfilled"));
    stage = failedStage;
  }
}

const command =
  "bun scripts/verify-working-memory.ts --execute --image-id sha256:<64-lowercase-hex>";
const args = Bun.argv.slice(2);
if (args.length === 0) {
  const plan =
    "One cached linux/arm64 Postgres on loopback, 2 CPUs, 1 GiB and tmpfs. Check invented writes, recovery, transfer, competing withdrawals and retirement, then remove this fixture.";
  console.log(JSON.stringify({ mode: "preview", plan, image: IMAGE, command }));
} else if (args.length === 3 && args[0] === "--execute" && args[1] === "--image-id" && args[2]) {
  try {
    const result = await run(args[2]);
    console.log(JSON.stringify({ mode: "synthetic", ...result, cleanup: "verified" }));
  } catch {
    // intentional-swallow: an assertion or SQL error can contain the entire private fixture.
    console.error(JSON.stringify({ result: "failed", stage }));
    process.exitCode = 1;
  }
} else {
  console.error(JSON.stringify({ result: "invalid arguments", command }));
  process.exitCode = 2;
}
