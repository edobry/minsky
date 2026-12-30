import { expect, test } from "bun:test";
import { getTableName } from "drizzle-orm";
import {
  getTableConfig,
  PgDialect,
  bigint,
  pgTable,
  text,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import { projectsTable } from "./projects-schema";
import { createConductorDecisionTables } from "./conductor-decision-schema";

// Only the immutable key in the test fixture. No live register or current holder.
const receipts = pgTable(
  "supervisor_transfer_receipts",
  {
    registerId: uuid("register_id").notNull(),
    area: text("area").notNull(),
    revision: bigint("revision", { mode: "number" }).notNull(),
    tenure: bigint("tenure", { mode: "number" }).notNull(),
  },
  (t) => [unique("supervisor_position").on(t.registerId, t.area, t.revision, t.tenure)]
);
const { conductorDecisionsTable, conductorWorkEventsTable, conductorMessageRefsTable } =
  createConductorDecisionTables(receipts);

const scope = ["project_id", "register_id", "area"];
const revision = [...scope, "revision"];
const decisions = getTableConfig(conductorDecisionsTable);

function names(columns: readonly { name: string }[]) {
  return columns.map((column) => column.name);
}

function references(table: ReturnType<typeof getTableConfig>) {
  return table.foreignKeys.map((foreignKey) => {
    const key = foreignKey.reference();
    return [names(key.columns), getTableName(key.foreignTable), names(key.foreignColumns)];
  });
}

test("an operation keeps one replay key across replacement and rollback within its project, register and area", () => {
  expect(decisions.name).toBe("conductor_decisions");
  expect(decisions.primaryKeys.map((key) => names(key.columns))).toEqual([revision]);
  expect(decisions.uniqueConstraints.map((key) => names(key.columns))).toContainEqual([
    ...scope,
    "operation_id",
  ]);
  expect(references(decisions)).toContainEqual([
    ["project_id"],
    getTableName(projectsTable),
    ["id"],
  ]);
  expect(references(decisions)).toContainEqual([
    [...scope, "prior_revision"],
    decisions.name,
    revision,
  ]);
  for (const key of [
    ...revision,
    "operation_id",
    "appointment_revision",
    "tenure",
    "issuer",
    "generation",
    "grant_ref",
    "input_ref",
    "result_ref",
    "outcome",
    "recorded_at",
  ]) {
    expect(decisions.columns.find((column) => column.name === key)?.notNull).toBe(true);
  }
  expect(conductorDecisionsTable.priorRevision.notNull).toBe(false);
});

const dialect = new PgDialect();

function constraint(table: ReturnType<typeof getTableConfig>, name: string) {
  const check = table.checks.find((entry) => entry.name === name);
  if (!check) throw new Error(`Missing constraint ${name}`);
  const query = dialect.sqlToQuery(check.value);
  expect(query.params).toEqual([]);
  return query.sql.replaceAll(`"${table.name}".`, "").replaceAll('"', "").replace(/\s+/gu, " ");
}

test("a revision can only follow its immediate predecessor and tenure is bounded by the appointment", () => {
  const sequence = constraint(decisions, "conductor_sequence");
  expect(sequence).toContain("revision = 1 AND prior_revision IS NULL");
  expect(sequence).toContain(
    "revision > 1 AND prior_revision IS NOT NULL AND prior_revision = revision - 1"
  );
  expect(sequence).toContain(`revision BETWEEN 1 AND ${Number.MAX_SAFE_INTEGER}`);
  expect(sequence).toContain(`appointment_revision BETWEEN 1 AND ${Number.MAX_SAFE_INTEGER}`);
  expect(sequence).toContain("tenure BETWEEN 1 AND appointment_revision");
  expect(conductorDecisionsTable.registerId.getSQLType()).toBe("uuid");
  for (const column of [
    conductorDecisionsTable.tenure,
    conductorDecisionsTable.appointmentRevision,
  ]) {
    expect([column.getSQLType(), column.dataType]).toEqual(["bigint", "number"]);
  }
  const identifiers = constraint(decisions, "conductor_identifiers");
  for (const field of [
    "area",
    "operation_id",
    "input_ref",
    "result_ref",
    "issuer",
    "generation",
    "grant_ref",
  ]) {
    expect(identifiers).toContain(`${field} <> ''`);
    expect(identifiers).toContain(`${field} !~`);
  }
});

test("only a positive offer creates a use and neither an independent hold nor missing evidence releases it", () => {
  const outcome = constraint(decisions, "conductor_offer");
  expect(conductorDecisionsTable.outcome.enumValues).toEqual([
    "offered",
    "held",
    "unknown",
    "recorded",
  ]);
  expect(outcome).toContain("outcome = 'offered'");
  expect(outcome).toContain("outcome IN ('held', 'unknown', 'recorded')");
  for (const column of ["use_id", "reservation_ref", "work_owner", "work_tenure"]) {
    expect(outcome).toContain(`${column} IS NOT NULL`);
    expect(outcome).toContain(`${column} IS NULL`);
    expect(outcome).toContain(`${column} <> ''`);
  }
  expect(outcome).toContain("expires_at IS NOT NULL AND expires_at > offered_at");
  expect(outcome).toContain("offered_at IS NOT NULL");
  expect(outcome).toContain("offered_at IS NULL AND expires_at IS NULL");
  const keys = decisions.uniqueConstraints.map((entry) => names(entry.columns));
  expect(keys).toContainEqual([...scope, "use_id"]);
  expect(keys).toContainEqual([...revision, "use_id"]);
});

test("a later observation must name both its recording decision and the original offered use, in the same scope", () => {
  const events = getTableConfig(conductorWorkEventsTable);
  expect(events.name).toBe("conductor_work_events");
  expect(references(events)).toContainEqual([revision, decisions.name, revision]);
  expect(references(events)).toContainEqual([
    [...scope, "origin_revision", "use_id"],
    decisions.name,
    [...revision, "use_id"],
  ]);
  expect(events.primaryKeys.map((key) => names(key.columns))).toEqual([[...revision, "position"]]);
  expect(events.uniqueConstraints.map((entry) => names(entry.columns))).toContainEqual([
    ...scope,
    "use_id",
    "kind",
  ]);
  for (const field of [
    ...revision,
    "position",
    "origin_revision",
    "use_id",
    "kind",
    "evidence_ref",
    "observed_at",
  ]) {
    expect(events.columns.find((column) => column.name === field)?.notNull).toBe(true);
  }
  const timing = constraint(events, "conductor_event_order");
  expect(timing).toContain("revision > origin_revision");
  expect(timing).toContain("position >= 0");
  expect(timing).toContain("evidence_ref <> ''");
});

test("a confirmed return is unique, interruption keeps work outstanding and expiry cannot impersonate a return", () => {
  const events = getTableConfig(conductorWorkEventsTable);
  const terminal = events.indexes.find(
    (entry) => entry.config.name === "conductor_single_terminal"
  )?.config;
  if (!terminal?.where) throw new Error("No single terminal event constraint");
  expect(terminal.unique).toBe(true);
  expect(terminal.columns.map((column) => ("name" in column ? column.name : null))).toEqual([
    ...scope,
    "use_id",
  ]);
  const predicate = dialect.sqlToQuery(terminal.where);
  expect(predicate.params).toEqual([]);
  expect(predicate.sql).toContain("IN ('returned', 'expired', 'withdrawn', 'declined')");
  expect(predicate.sql).not.toContain("interrupted");
  const proof = constraint(events, "conductor_return");
  expect(proof).toContain("kind = 'returned'");
  expect(proof).toContain("exit_ref IS NOT NULL");
  expect(proof).toContain("exit_ref <> ''");
  expect(proof).toContain(
    "kind IN ('accepted', 'started', 'interrupted', 'expired', 'withdrawn', 'declined')"
  );
  expect(proof).toContain("exit_ref IS NULL");
});

test("pending messages require an originating decision, a unique request and one stable key per duty", () => {
  const links = getTableConfig(conductorMessageRefsTable);
  expect(links.name).toBe("conductor_message_refs");
  expect(links.primaryKeys.map((key) => names(key.columns))).toEqual([[...scope, "obligation_id"]]);
  // Interchat authenticates the project before looking up the request UUID.
  expect(links.uniqueConstraints.map((key) => names(key.columns))).toEqual([
    ["project_id", "request_id"],
  ]);
  expect(references(links)).toEqual([[revision, decisions.name, revision]]);
  expect(conductorMessageRefsTable.requestId.getSQLType()).toBe("uuid");
  expect(links.columns.every((field) => field.notNull)).toBe(true);
  expect(names(links.columns).sort()).toEqual(
    [...revision, "obligation_id", "request_id", "duty_ref"].sort()
  );
  const valid = constraint(links, "conductor_message_identity");
  expect(valid).toContain("obligation_id <> ''");
  expect(valid).toContain("duty_ref <> ''");
  expect(
    links.indexes
      .find((index) => index.config.name === "conductor_decision_messages")
      ?.config.columns.map((column) => ("name" in column ? column.name : null))
  ).toEqual(revision);
});

test("constraint identifiers remain stable without PostgreSQL truncation at registration", () => {
  for (const table of [
    decisions,
    getTableConfig(conductorWorkEventsTable),
    getTableConfig(conductorMessageRefsTable),
  ]) {
    const identifiers = [
      ...table.primaryKeys.map((key) => key.getName()),
      ...table.foreignKeys.map((key) => key.getName()),
      ...table.uniqueConstraints.map((key) => key.name),
      ...table.indexes.map((index) => index.config.name),
      ...table.checks.map((entry) => entry.name),
    ];
    expect(identifiers.filter((name) => !name || name.length > 63)).toEqual([]);
    expect(new Set(identifiers).size).toBe(identifiers.length);
  }
});

// Project fictional values through the actual declared keys. These tests cover
// key composition, not a database transaction or the authority to act on a row.
type Sample = Readonly<Record<string, string | number | null>>;

function tuple(row: Sample, columns: readonly { name: string }[]) {
  return names(columns).map((field) => {
    if (!Object.hasOwn(row, field)) throw new Error(`Missing fixture field ${field}`);
    return row[field];
  });
}

const location = {
  project_id: "00000000-0000-4000-8000-000000000001",
  register_id: "00000000-0000-4000-8000-000000000002",
  area: "conductor",
};
const first = {
  ...location,
  revision: 1,
  operation_id: "schedule",
  issuer: "scheduler",
  tenure: 3,
  appointment_revision: 6,
  input_ref: "input-a",
  result_ref: "original",
  use_id: "use-a",
};
const held = {
  ...location,
  revision: 2,
  prior_revision: 1,
  operation_id: "pause",
  issuer: first.issuer,
  tenure: 5,
  appointment_revision: 9,
  input_ref: "input-b",
  result_ref: "hold",
  use_id: null,
};
const neighbouring = [
  { ...first, project_id: "00000000-0000-4000-8000-000000000003" },
  { ...first, register_id: "00000000-0000-4000-8000-000000000004" },
  { ...first, area: "research" },
];

test("a lost reply resolves to one original request even after the same issuer returns under a new tenure", () => {
  const replay = decisions.uniqueConstraints.find((entry) => entry.name === "conductor_operation");
  const links = getTableConfig(conductorMessageRefsTable);
  const original = links.foreignKeys[0]?.reference();
  const duty = links.primaryKeys[0];
  if (!replay || !original || !duty) throw new Error("Missing replay identity");
  const pending = {
    ...location,
    revision: 1,
    obligation_id: "offer-a",
    request_id: "00000000-0000-4000-8000-000000000005",
  };

  const retry = { ...first, ...location };
  const rows = [held, ...neighbouring, first];
  const matching = rows.filter((row) => {
    const attempt = tuple(retry, replay.columns);
    return tuple(row, replay.columns).every((field, i) => field === attempt[i]);
  });
  expect(matching).toEqual([first]);
  expect(tuple(pending, original.columns)).toEqual(tuple(first, original.foreignColumns));
  for (const other of [held, ...neighbouring]) {
    expect(tuple(pending, original.columns)).not.toEqual(tuple(other, original.foreignColumns));
  }

  // A conflicting input still collides. The writer compares the input before returning a result.
  const conflict = { ...first, input_ref: "different" };
  expect(tuple(conflict, replay.columns)).toEqual(tuple(first, replay.columns));
  const duplicate = {
    ...pending,
    revision: held.revision,
    request_id: "00000000-0000-4000-8000-000000000006",
  };
  expect(tuple(duplicate, duty.columns)).toEqual(tuple(pending, duty.columns));
});

test("a late return belongs to an older use even when the recording revision is a hold", () => {
  const events = getTableConfig(conductorWorkEventsTable);
  const origin = events.foreignKeys
    .find((key) => key.getName() === "conductor_original_use")
    ?.reference();
  const recording = events.foreignKeys
    .find((key) => key.getName() === "conductor_recording_decision")
    ?.reference();
  if (!origin || !recording) throw new Error("Missing event links");

  const returned = {
    ...location,
    revision: 2,
    origin_revision: 1,
    use_id: "use-a",
    kind: "returned",
    exit_ref: "verified",
  };
  expect(tuple(returned, origin.columns)).toEqual(tuple(first, origin.foreignColumns));
  expect(tuple(returned, recording.columns)).toEqual(tuple(held, recording.foreignColumns));
  for (const other of [held, ...neighbouring, { ...first, use_id: "use-b" }]) {
    expect(tuple(returned, origin.columns)).not.toEqual(tuple(other, origin.foreignColumns));
  }
});

test("Interchat request identity permits reuse between projects but never between areas or registers of one project", () => {
  const requests = getTableConfig(conductorMessageRefsTable).uniqueConstraints.find(
    (entry) => entry.name === "conductor_request"
  );
  if (!requests) throw new Error("Missing project request identity");
  const pending = {
    ...location,
    request_id: "00000000-0000-4000-8000-000000000007",
    obligation_id: "initial",
    revision: 1,
  };
  const key = tuple(pending, requests.columns);
  const replay = { ...pending, obligation_id: "replacement", revision: 2 };
  expect(tuple({ ...replay, area: "research" }, requests.columns)).toEqual(key);
  expect(
    tuple({ ...replay, register_id: "00000000-0000-4000-8000-000000000004" }, requests.columns)
  ).toEqual(key);
  expect(
    tuple({ ...pending, project_id: "00000000-0000-4000-8000-000000000003" }, requests.columns)
  ).not.toEqual(key);
  expect(
    tuple({ ...pending, request_id: "00000000-0000-4000-8000-000000000008" }, requests.columns)
  ).not.toEqual(key);
});

test("each constructed decision references a specific immutable appointment and tenure", () => {
  const receipt = decisions.foreignKeys
    .find((key) => key.getName() === "conductor_appointment")
    ?.reference();
  if (!receipt) throw new Error("Missing appointment reference");
  expect(receipt.foreignTable).toBe(receipts);
  expect(names(receipt.columns)).toEqual(["register_id", "area", "appointment_revision", "tenure"]);
  expect(names(receipt.foreignColumns)).toEqual(["register_id", "area", "revision", "tenure"]);
  // Drizzle's ExtraConfigColumn.getSQLType calls itself. Read each actual
  // table column in the order specified by the foreign key instead.
  const types = (table: ReturnType<typeof getTableConfig>, key: readonly { name: string }[]) =>
    names(key).map((name) => table.columns.find((column) => column.name === name)?.getSQLType());
  const expected = ["uuid", "text", "bigint", "bigint"];
  expect(types(decisions, receipt.columns)).toEqual(expected);
  expect(types(getTableConfig(receipts), receipt.foreignColumns)).toEqual(expected);
  expect(
    getTableConfig(receipts).uniqueConstraints.map((key) => names(key.columns))
  ).toContainEqual(names(receipt.foreignColumns));
});
