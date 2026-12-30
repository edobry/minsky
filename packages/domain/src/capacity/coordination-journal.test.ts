import { constants, Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { z } from "zod";
import { coordinationJournal, type CoordinationAppointment } from "./coordination-journal";
import { commitAdmission, readAdmission, type JournalIdentity } from "./work-admission-journal";

const first: JournalIdentity = { issuer: "office", tenure: "first", generation: "1" };
const incumbent = { holder: "original", identity: first };
const second = { issuer: "office", tenure: "second", generation: "2" };
const successor = { holder: "next", identity: second };
const state = z.strictObject({ pending: z.array(z.string()) });

function appoint(db: Database, value: CoordinationAppointment | null) {
  db.run("DELETE FROM appointment");
  if (value) {
    db.query("INSERT INTO appointment VALUES (?, ?, ?, ?)").run(
      value.holder,
      value.identity.issuer,
      value.identity.tenure,
      value.identity.generation
    );
  }
}

function current(db: Database) {
  if (!db.inTransaction) throw new Error("Appointment checked outside the append transaction");
  const row = db
    .query<
      { holder: string } & JournalIdentity,
      []
    >("SELECT holder, issuer, tenure, generation FROM appointment")
    .get();
  if (!row) return null;
  const { holder, ...identity } = row;
  return { holder, identity };
}

function open(db: Database, expected: CoordinationAppointment) {
  return coordinationJournal(db, {
    expected,
    current,
    initial: { pending: [] as string[] },
    decode: (value) => state.parse(value),
  });
}

function withPair(work: (a: Database, b: Database) => void) {
  // SQLite's memory VFS supports two independent handles to one named store.
  const uri = `file:/comparison-${crypto.randomUUID()}?vfs=memdb`;
  const flags =
    constants.SQLITE_OPEN_READWRITE | constants.SQLITE_OPEN_CREATE | constants.SQLITE_OPEN_URI;
  using a = new Database(uri, flags);
  using b = new Database(uri, flags);
  a.run("CREATE TABLE appointment(holder TEXT, issuer TEXT, tenure TEXT, generation TEXT) STRICT");
  appoint(a, incumbent);
  work(a, b);
}

const claim = {
  identity: first,
  operationId: "notice",
  expectedRevision: 0,
  state: { pending: ["handover"] },
};

test("a second connection sees a lost append and fences the old holder through rollback", () => {
  withPair((a, b) => {
    const old = open(a, incumbent);
    const next = open(b, successor);
    const lost = {
      ...old,
      append(command: typeof claim) {
        old.append(command);
        throw new Error("lost reply");
      },
    };
    const observed = { revision: 1, state: claim.state };
    expect(commitAdmission(lost, claim)).toEqual({ kind: "replayed", snapshot: observed });
    expect(readAdmission(next)).toEqual(observed);
    expect(commitAdmission(old, claim).kind).toBe("replayed");
    const late = { ...claim, operationId: "return", expectedRevision: 1, state: { pending: [] } };
    expect(commitAdmission(next, { ...late, identity: second }).kind).toBe("conflict");
    appoint(b, null);
    expect(commitAdmission(old, late).kind).toBe("conflict");
    expect(readAdmission(old)).toEqual(observed);
    appoint(b, successor);
    expect(commitAdmission(old, late).kind).toBe("conflict");
    expect(commitAdmission(next, { ...late, identity: second }).kind).toBe("committed");
    expect(old.lookup(claim.operationId)).toEqual({ command: claim, revision: 1 });
    const returned = { ...incumbent, identity: { ...first, generation: "3" } };
    appoint(b, returned);
    const stale = { ...claim, operationId: "again", expectedRevision: 2 };
    expect(commitAdmission(old, stale).kind).toBe("conflict");
    expect(commitAdmission(old, claim).kind).toBe("conflict");
    expect(commitAdmission(open(a, returned), { ...stale, identity: returned.identity }).kind).toBe(
      "committed"
    );
    expect(readAdmission(next)).toEqual({ revision: 3, state: claim.state });
  });
});

test("stale admissions from the same prior revision and altered operation bodies lose", () => {
  withPair((a, b) => {
    const left = open(a, incumbent);
    const right = open(b, incumbent);
    expect(readAdmission(left)).toEqual(readAdmission(right));
    expect(commitAdmission(left, claim).kind).toBe("committed");
    expect(commitAdmission(right, { ...claim, operationId: "raced" }).kind).toBe("conflict");
    expect(commitAdmission(right, { ...claim, state: { pending: [] } }).kind).toBe("conflict");
    expect(readAdmission(right)).toEqual({ revision: 1, state: claim.state });
    expect(right.lookup("raced")).toBeNull();
  });
});

test("every field of the appointment is checked at append, even for a replay", () => {
  withPair((a, b) => {
    const journal = open(a, incumbent);
    expect(commitAdmission(journal, claim).kind).toBe("committed");
    for (const changed of [
      { ...incumbent, holder: "someone else" },
      { ...incumbent, identity: { ...first, issuer: "other" } },
      { ...incumbent, identity: { ...first, tenure: "later" } },
      { ...incumbent, identity: { ...first, generation: "2" } },
    ]) {
      appoint(b, changed);
      expect(commitAdmission(journal, claim).kind).toBe("conflict");
      expect(
        commitAdmission(journal, { ...claim, expectedRevision: 1, operationId: "late" }).kind
      ).toBe("conflict");
    }
    expect(readAdmission(journal)).toEqual({ revision: 1, state: claim.state });
  });
});

test("a missing checkpoint never resurrects an empty queue", () => {
  withPair((a, b) => {
    const journal = open(a, incumbent);
    expect(commitAdmission(journal, claim).kind).toBe("committed");
    b.query("DELETE FROM kept WHERE name=?").run("coordination:latest");
    expect(readAdmission(journal)).toBeNull();
    expect(commitAdmission(journal, { ...claim, operationId: "restart" }).kind).toBe("conflict");
    expect(journal.lookup(claim.operationId)?.revision).toBe(1);
  });
});

test("an outer transaction cannot report a committed decision that the host can still undo", () => {
  withPair((a, b) => {
    const journal = open(a, incumbent);
    a.transaction(() => {
      expect(commitAdmission(journal, claim).kind).toBe("conflict");
    }).immediate();
    expect(readAdmission(open(b, incumbent))?.revision).toBe(0);
  });
});
