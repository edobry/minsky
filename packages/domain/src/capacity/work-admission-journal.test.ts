import { describe, expect, test } from "bun:test";
import {
  commitAdmission,
  readAdmission,
  type AdmissionJournal,
  type JournalCommit,
  type JournalIdentity,
  type JournalRecord,
} from "./work-admission-journal";

const owner: JournalIdentity = {
  issuer: "service",
  tenure: "appointment-1",
  generation: "machine-1",
};
type State = { held: string[]; queue: string[] };

function offer(overrides: Partial<JournalCommit<State>> = {}): JournalCommit<State> {
  return {
    identity: owner,
    operationId: "reserve-one",
    expectedRevision: 0,
    state: { held: ["A"], queue: ["B"] },
    ...overrides,
  };
}

function ledger() {
  let current = owner;
  const history = new Map<string, JournalRecord<State>>();
  const counts = { transactions: 0, changes: 0, lookups: 0 };
  let failure: "before" | "after" | "lookup" | "none" = "none";
  const open = (): AdmissionJournal<State> => ({
    current: () => {
      const last = [...history.values()].at(-1);
      if (!last) return { revision: 0, state: { held: [], queue: ["A", "B"] } };
      return { revision: last.revision, state: last.command.state };
    },
    lookup(operationId) {
      counts.lookups++;
      if (failure === "lookup") throw new Error("unavailable");
      return history.get(operationId) ?? null;
    },
    append(command) {
      counts.transactions++;
      if (failure === "before") throw new Error("transient loss");
      if (failure === "lookup") return { kind: "uncertain" };
      if (
        current.issuer !== command.identity.issuer ||
        current.generation !== command.identity.generation ||
        current.tenure !== command.identity.tenure
      )
        return { kind: "conflict" };
      const seen = history.get(command.operationId);
      if (seen) return { kind: "existing", record: seen };
      if (command.expectedRevision !== history.size) return { kind: "conflict" };
      const record = { command, revision: history.size + 1 };
      counts.changes++;
      history.set(command.operationId, record);
      if (failure === "after") throw new Error("reply lost");
      return { kind: "inserted", record };
    },
  });
  return {
    open,
    counts,
    reappoint(identity: JournalIdentity) {
      current = identity;
    },
    interrupt(stage: typeof failure) {
      failure = stage;
    },
  };
}

describe("the host commits a decision and its reservation together", () => {
  test("the competing caller never owns the same position", () => {
    const store = ledger();
    const first = store.open();
    const second = store.open();
    // Both contenders must read the initial revision. Two failed reads must never compare equal.
    expect(readAdmission(first)?.revision).toBe(0);
    expect(readAdmission(second)?.revision).toBe(0);
    expect(commitAdmission(first, offer())).toEqual({
      kind: "committed",
      snapshot: { revision: 1, state: offer().state },
    });
    expect(commitAdmission(second, offer({ operationId: "reserve-two" })).kind).toBe("conflict");
    expect(store.counts.changes).toBe(1);
    expect(readAdmission(store.open())).toEqual({ revision: 1, state: offer().state });
  });

  test.each(["issuer", "tenure", "generation"] as const)(
    "revalidates the current %s at commit",
    (field) => {
      const store = ledger();
      const client = store.open();
      store.reappoint({ ...owner, [field]: "new" });
      expect(commitAdmission(client, offer()).kind).toBe("conflict");
      expect(store.counts.changes).toBe(0);
    }
  );

  test("a replay returns its old snapshot without renewing a reservation", () => {
    const store = ledger();
    commitAdmission(store.open(), offer());
    const close = offer({
      expectedRevision: 1,
      operationId: "return-one",
      state: { held: [], queue: ["B"] },
    });
    commitAdmission(store.open(), close);
    expect(commitAdmission(store.open(), offer({ state: { queue: ["B"], held: ["A"] } }))).toEqual({
      kind: "replayed",
      snapshot: { revision: 1, state: offer().state },
    });
    expect(readAdmission(store.open())).toEqual({ revision: 2, state: close.state });
    expect(store.counts.changes).toBe(2);
  });

  test("an id collision requires exactly the same proposal, binding and prior revision", () => {
    const store = ledger();
    commitAdmission(store.open(), offer());
    for (const other of [
      offer({ state: { held: ["B"], queue: ["A"] } }),
      offer({ expectedRevision: 1 }),
      offer({ identity: { ...owner, issuer: "other" } }),
    ]) {
      store.reappoint(other.identity);
      expect(commitAdmission(store.open(), other)).toEqual({ kind: "conflict", snapshot: null });
    }
    expect(store.counts.changes).toBe(1);
  });

  test.each(["before", "after", "lookup"] as const)(
    "after a lost result (%s), only read the original operation",
    (stage) => {
      const store = ledger();
      store.interrupt(stage);
      const result = commitAdmission(store.open(), offer());
      expect(result.kind).toBe(stage === "after" ? "replayed" : "unavailable");
      expect(result.snapshot?.revision ?? 0).toBe(stage === "after" ? 1 : 0);
      expect(store.counts).toEqual({
        transactions: 1,
        changes: stage === "after" ? 1 : 0,
        lookups: 1,
      });
      store.interrupt("none");
      expect(readAdmission(store.open())?.revision).toBe(stage === "after" ? 1 : 0);
    }
  );

  test("the caller and returned state cannot mutate the committed record", () => {
    const store = ledger();
    const request = offer();
    const receipt = commitAdmission(store.open(), request);
    request.state.held.pop();
    receipt.snapshot?.state.held.pop();
    readAdmission(store.open())?.state.held.pop();
    expect(readAdmission(store.open())?.state.held).toEqual(["A"]);
    expect(commitAdmission(store.open(), offer()).kind).toBe("replayed");
  });

  test("a mismatched or malformed receipt never reports a new winner", () => {
    const port = ledger().open();
    const changed = {
      ...port,
      append: () => ({
        kind: "inserted" as const,
        record: { command: offer({ operationId: "other" }), revision: 1 },
      }),
    };
    expect(commitAdmission(changed, offer()).kind).toBe("unavailable");
    const stale = {
      ...port,
      append: () => ({
        kind: "inserted" as const,
        record: { command: offer(), revision: 0 },
      }),
    };
    expect(commitAdmission(stale, offer()).kind).toBe("unavailable");
    const different = {
      ...port,
      append: () => ({ kind: "uncertain" as const }),
      lookup: () => ({ command: offer({ operationId: "other" }), revision: 1 }),
    };
    expect(commitAdmission(different, offer()).kind).toBe("unavailable");
    expect(
      readAdmission({ ...port, current: () => ({ revision: -1, state: offer().state }) })
    ).toBeNull();
    expect(
      readAdmission({
        ...port,
        current: () => {
          throw new Error("offline");
        },
      })
    ).toBeNull();
  });

  test("rejects invalid identifiers and nonpersistent state before any transaction", () => {
    const store = ledger();
    for (const request of [
      offer({ operationId: " " }),
      offer({ expectedRevision: -1 }),
      offer({ expectedRevision: Number.MAX_SAFE_INTEGER }),
      offer({ identity: { ...owner, tenure: "" } }),
    ])
      expect(commitAdmission(store.open(), request).kind).toBe("unavailable");
    const invalid = offer();
    Object.assign(invalid.state, { unknown: NaN });
    expect(commitAdmission(store.open(), invalid).kind).toBe("unavailable");
    expect(store.counts.transactions).toBe(0);
  });
});
