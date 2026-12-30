/** Isolated comparison storage. Only the injecting host can attest the current
 * appointment. A historical read never conveys permission to issue work. */
import type { Database } from "bun:sqlite";
import { isDeepStrictEqual as equal } from "node:util";
import { z } from "zod";
import { PACE_CHECKPOINT_SCHEMA } from "./service-pace-journal";
import {
  type AdmissionJournal,
  type JournalCommit,
  type JournalIdentity,
  type JournalRecord,
  validIdentity,
} from "./work-admission-journal";

export interface CoordinationAppointment {
  readonly holder: string;
  readonly identity: JournalIdentity;
}

interface Host<S> {
  readonly expected: CoordinationAppointment;
  /** Read the authoritative row through this transaction, never a cached appointment. */
  current(tx: Database): CoordinationAppointment | null;
  readonly initial: S;
  decode(value: unknown): S;
}

const name = z
  .string()
  .min(1)
  .refine((value) => value.trim() === value && value.isWellFormed());
const authority = z.strictObject({
  holder: name,
  identity: z.strictObject({ issuer: name, tenure: name, generation: name }),
});
const saved = z.strictObject({
  owner: authority,
  operationId: name,
  revision: z.int().positive(),
  state: z.unknown(),
});
const latest = "coordination:latest";
const operation = (id: string) => `coordination:operation:${JSON.stringify(id)}`;
type Row = { value: string };

export function coordinationJournal<S>(db: Database, host: Host<S>): AdmissionJournal<S> {
  const expected = authority.parse(host.expected);
  const initial = structuredClone(host.initial);
  db.run(PACE_CHECKPOINT_SCHEMA);
  const find = db.query<Row, [string]>("SELECT value FROM kept WHERE name=?");
  const insert = db.query("INSERT INTO kept(name,value) VALUES(?,?)");
  const point = db.query(
    "INSERT INTO kept(name,value) VALUES(?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value"
  );

  function stored(id: string) {
    const row = find.get(operation(id));
    if (!row) return null;
    const item = saved.parse(JSON.parse(row.value));
    if (item.operationId !== id) throw new Error("Mismatched comparison operation");
    const state = host.decode(item.state);
    if (state == null || !equal(item.state, state)) throw new Error("Invalid comparison state");
    const record: JournalRecord<S> = {
      revision: item.revision,
      command: {
        operationId: id,
        expectedRevision: item.revision - 1,
        identity: item.owner.identity,
        state,
      },
    };
    return { owner: item.owner, record };
  }

  function current() {
    const tip = find.get(latest);
    if (!tip) {
      const orphan = db
        .query("SELECT 1 FROM kept WHERE name GLOB 'coordination:operation:*' LIMIT 1")
        .get();
      return orphan ? null : { revision: 0, state: structuredClone(initial) };
    }
    const key = name.parse(JSON.parse(tip.value));
    const item = stored(key);
    return item ? { revision: item.record.revision, state: item.record.command.state } : null;
  }

  type Result = ReturnType<AdmissionJournal<S>["append"]>;
  const conflict = { kind: "conflict" } as const;
  function write(command: JournalCommit<S>): Result {
    const { identity, operationId, expectedRevision, state } = command;
    if (
      !validIdentity(identity) ||
      !equal(expected.identity, identity) ||
      !name.safeParse(operationId).success ||
      !Number.isSafeInteger(expectedRevision + 1) ||
      !equal(host.current(db), expected)
    )
      return conflict;
    const existing = stored(operationId);
    if (existing) {
      if (!equal(existing.owner, expected) || !equal(existing.record.command, command))
        return conflict;
      return { kind: "existing", record: existing.record };
    }
    if (current()?.revision !== expectedRevision) return conflict;
    const revision = expectedRevision + 1;
    const value = JSON.stringify({ owner: expected, operationId, revision, state });
    if (state == null || !equal(host.decode(JSON.parse(value).state), state)) return conflict;
    insert.run(operation(operationId), value);
    point.run(latest, JSON.stringify(operationId));
    return { kind: "inserted", record: { revision, command } };
  }

  return {
    current,
    lookup: (id) => stored(id)?.record ?? null,
    append(command) {
      // A savepoint in an outer transaction could report success before durability.
      if (db.inTransaction) return conflict;
      let result: Result | undefined;
      db.transaction(() => {
        result = write(command);
      }).immediate();
      if (!result) throw new Error("Missing comparison receipt");
      return result;
    },
  };
}
