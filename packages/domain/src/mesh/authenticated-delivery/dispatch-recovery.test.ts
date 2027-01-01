import { isDeepStrictEqual } from "node:util";
import { describe, expect, test } from "bun:test";
import { createInterchatDispatch } from "./dispatch";
import { dispatchFixture, attemptFor } from "./dispatch-fixtures";
import { FROM, ITEM, NOW, TEXT, TO, TURN } from "./test-fixtures";

const DENIED = "unavailable";
const PENDING = "unconfirmed";
const ACCEPTED = "accepted";
const INSERTED = "inserted";

describe("committed reservations never become reusable authorizations", () => {
  test("revalidates the held lease after commit and the independent durable read", async () => {
    const { grant, appointment, submission } = attemptFor("service");
    const { recipient } = appointment;
    for (const change of [
      { grant: { ...grant, generation: "issuer-new" } },
      { grant: { ...grant, revision: "replacement" } },
      { grant: { ...grant, scope: "other" }, submission: { ...submission, scope: "other" } },
      { grant: { ...grant, principal: { kind: "service", serviceId: "other" } } },
      { appointment: { ...appointment, revision: "replacement" } },
      {
        appointment: { ...appointment, recipient: { ...recipient, tenure: recipient.tenure + 1 } },
      },
      { submission: { ...submission, body: TEXT.normalize() } },
      { transportRevision: "revoked" },
    ] as const) {
      const f = dispatchFixture();
      const before = structuredClone(f.permission.attempt);
      f.afterRead = () => {
        f.permission.attempt = { ...f.permission.attempt, ...change };
      };
      expect(await f.port().dispatch()).toBe(PENDING);
      expect(isDeepStrictEqual(f.permission.attempt, before)).toBe(false);
      expect(f.committed.record?.evidence.state).toBe("reserved");
      expect(f.writes).toHaveLength(0);
    }
  });

  test("stops when a clock regresses, a grant expires, a limit changes or the fence is lost", async () => {
    for (const fault of ["regress", "deadline", "disconnected", "size", "generation"] as const) {
      const f = dispatchFixture();
      f.now = NOW + 2;
      let exercised = false;
      f.afterCommit = () => {
        if (fault === "regress") f.now = NOW + 1;
        if (fault === "deadline") f.now = f.permission.expiresAtMs;
        if (fault === "disconnected") f.active = false;
        if (fault === "size") f.permission.maxOutputBytes -= 1;
        if (fault === "generation") f.permission.generation = TO;
        exercised = true;
      };
      expect(await f.port().dispatch()).toBe(PENDING);
      // The adapter treats a thrown callback as uncertain too. Prove the fault happened.
      expect(exercised).toBe(true);
      if (fault === "regress") expect(f.now).toBe(NOW + 1);
      expect(f.writes).toHaveLength(0);
    }
  });

  test("does not trust an incomplete, crossed or changed committed pair", async () => {
    for (const fault of ["missing", "wrong", "body", "advanced"] as const) {
      const f = dispatchFixture();
      let exercised = false;
      f.afterCommit = () => {
        if (fault === "missing") delete f.committed.link;
        if (fault === "wrong" && f.committed.link) f.committed.link.deliveryId = TO;
        const record = f.committed.record;
        if (record && fault === "body") record.attempt.submission.body = TEXT.normalize();
        if (record && fault === "advanced") record.evidence = { state: ACCEPTED, turnId: TURN };
        exercised = !!record;
      };
      expect(await f.port().dispatch()).toBe(PENDING);
      expect(exercised).toBe(true);
      expect(f.writes).toHaveLength(0);
    }
  });

  test("a public description or a copied host snapshot cannot be an admission argument", async () => {
    const f = dispatchFixture();
    for (const supplied of [
      structuredClone(f.permission),
      f.attempt.submission,
      { delivery: INSERTED, requestId: f.attempt.submission.requestId },
    ]) {
      f.permission.action = "dispatch";
      expect(await Reflect.apply(f.port().dispatch, undefined, [supplied])).toBe(DENIED);
      f.permission.action = "reconcile";
      expect(await Reflect.apply(f.port().reconcile, undefined, [supplied])).toBe(DENIED);
    }
    expect(f.sequence).toEqual([]);
    expect(f.writes).toHaveLength(0);
  });

  test("a duplicate callback cannot hand back its earlier vote after a caught error", async () => {
    const f = dispatchFixture();
    const run = f.writer.transaction;
    let secondRefused = false;
    f.writer.transaction = async (work) =>
      run(async (tx) => {
        const original = await work(tx);
        secondRefused = await work(tx).then(
          () => false,
          () => true
        );
        return original;
      });
    expect(await f.port().dispatch()).toBe(PENDING);
    expect(secondRefused).toBe(true);
    expect(f.committed.link).toBeDefined();
    expect(f.writes).toHaveLength(0);
  });

  test("denies a repeated transaction callback and a returned result without its own insert", async () => {
    const f = dispatchFixture();
    const run = f.writer.transaction;
    f.writer.transaction = async (work) =>
      run(async (tx) => {
        await work(tx);
        return work(tx);
      });
    expect(await f.port().dispatch()).toBe(PENDING);
    expect(f.writes).toHaveLength(0);
    expect(f.committed).toEqual({});
  });
});

function provideReceipt(f: ReturnType<typeof dispatchFixture>) {
  const item = {
    id: ITEM,
    name: "deliver_message",
    namespace: "minsky",
    kind: "delegation",
    type: "functionCallOutput",
    output: f.output(),
  };
  const other = { ...item, id: "neighbor", output: TEXT };
  const turn = { id: TURN, itemsView: "full", status: "completed", items: [other, item] };
  f.history = { thread: { id: TO, turns: [turn] } };
  f.item = { data: [{ turnId: TURN, item }] };
  f.permission.action = "reconcile";
  return { turn, item, other };
}

describe("reconciliation uses observations independent of the admission result", () => {
  test("a lost send result can be reconciled after reopening without any retry", async () => {
    const f = dispatchFixture("chat");
    f.onWrite = () => {
      throw new Error(TEXT);
    };
    expect(await f.port().dispatch()).toBe(PENDING);
    expect(await f.port().dispatch()).toBe(DENIED);
    expect(await f.port().reconcile()).toBe(DENIED);
    provideReceipt(f);
    expect(await f.port().dispatch()).toBe(DENIED);
    expect(await f.port().reconcile()).toBe(INSERTED);
    expect(f.committed.record?.evidence).toEqual({
      state: INSERTED,
      receipt: { turnId: TURN, itemId: ITEM },
    });
    expect(await f.port().reconcile()).toBe(INSERTED);
    expect(f.writes).toHaveLength(1);
    expect(f.sequence.filter((event) => event === INSERTED)).toHaveLength(1);
  });

  test("reconciles a historical item only under a new explicit host permission", async () => {
    const f = dispatchFixture();
    expect(await f.port().dispatch()).toBe(ACCEPTED);
    provideReceipt(f);
    const generation = FROM;
    const restart = { ...f.host, generation };
    const cold = () => createInterchatDispatch(restart, f.writer, f.archive, f.issue());
    expect(await cold().reconcile()).toBe(DENIED);
    f.permission.generation = generation;
    f.permission.revision = "historical-only";
    expect(await cold().reconcile()).toBe(INSERTED);
    f.permission.action = "dispatch";
    expect(await cold().dispatch()).toBe(DENIED);
    expect(f.writes).toHaveLength(1);
  });

  test("refuses mixed items, duplicate outputs, incomplete evidence and mid-read revocation", async () => {
    for (const fault of ["other", "duplicate", "partial", "turn", "namespace", "revoke"] as const) {
      const f = dispatchFixture();
      expect(await f.port().dispatch()).toBe(ACCEPTED);
      const { turn, item, other } = provideReceipt(f);
      if (fault === "other") f.item = { data: [{ turnId: TURN, item: other }] };
      if (fault === "duplicate") other.output = item.output;
      if (fault === "partial") f.item = { truncated: true, data: [{ turnId: TURN, item }] };
      if (fault === "turn") turn.id = "elsewhere";
      if (fault === "namespace") item.namespace = "other";
      if (fault === "revoke")
        f.beforeItem = () => {
          f.active = false;
        };
      expect(await f.port().reconcile()).toBe(PENDING);
      if (fault === "revoke") expect(f.active).toBe(false);
      expect(f.committed.record?.evidence).toEqual({ state: ACCEPTED, turnId: TURN });
      expect(f.writes).toHaveLength(1);
    }
  });
});

describe("one trusted operation per delivery handle", () => {
  for (const action of ["dispatch", "reconcile"] as const) {
    test(`a retained ${action} cannot follow a new pair for the same request`, async () => {
      const f = dispatchFixture();
      f.permission.action = action;
      const old = f.port();
      f.attempt = {
        ...f.attempt,
        deliveryId: "20101010-0000-4000-8000-000000000017",
        attemptId: "20101010-0000-4000-8000-000000000018",
      };
      // Keep the writer valid for B, including the independently committed link.
      f.permission.action = "dispatch";
      f.permission.attempt = structuredClone(f.attempt);
      if (action === "reconcile") {
        expect(await f.port().dispatch()).toBe(ACCEPTED);
        provideReceipt(f);
      }
      const before = [...f.sequence];
      expect(await old[action]()).toBe(DENIED);
      expect(f.sequence).toEqual(before);
      expect(await f.port()[action]()).toBe(action === "dispatch" ? ACCEPTED : INSERTED);
      expect(f.writes).toHaveLength(1);
    });
  }

  test("a handle cannot adopt a new tenure for the same sender, holder and pair", async () => {
    const f = dispatchFixture("chat");
    const old = f.port();
    f.attempt.appointment.recipient.tenure++;
    f.permission.attempt.appointment.recipient.tenure++;
    expect(await old.dispatch()).toBe(DENIED);
    expect(f.sequence).toEqual([]);
    expect(await f.port().dispatch()).toBe(ACCEPTED);
    expect(f.writes).toHaveLength(1);
  });

  test("the independently issued operation must match at bind time", async () => {
    const f = dispatchFixture();
    const different = structuredClone(f.permission);
    different.attempt.grant.revision = "other";
    const stale = createInterchatDispatch(f.host, f.writer, f.archive, different);
    expect(await stale.dispatch()).toBe(DENIED);
    expect(f.sequence).toEqual([]);
    expect(await f.port().dispatch()).toBe(ACCEPTED);
  });

  test("a copied operation cannot bind even before first use", async () => {
    const f = dispatchFixture();
    const copy = structuredClone(f.permission);
    const forged = createInterchatDispatch(f.host, f.writer, f.archive, copy);
    expect(await forged.dispatch()).toBe(DENIED);
    expect(f.sequence).toEqual([]);
    const real = createInterchatDispatch(f.host, f.writer, f.archive, f.permission);
    expect(await real.dispatch()).toBe(ACCEPTED);
  });

  test("a second handle cannot borrow the first operation, including after a wrong action", async () => {
    const f = dispatchFixture();
    const operation = f.permission;
    const handle = () => createInterchatDispatch(f.host, f.writer, f.archive, operation);
    const bound = handle();
    expect(await handle().dispatch()).toBe(DENIED);
    expect(await bound.reconcile()).toBe(DENIED);
    expect(await bound.dispatch()).toBe(DENIED);
    expect(await handle().dispatch()).toBe(DENIED);
    expect(f.sequence).toEqual([]);
    expect(await f.port().dispatch()).toBe(ACCEPTED);
  });

  test("equal replacement cannot authorize a saved reconciliation handle", async () => {
    const f = dispatchFixture();
    expect(await f.port().dispatch()).toBe(ACCEPTED);
    provideReceipt(f);
    const saved = f.port();
    f.permission = structuredClone(f.permission);
    expect(await saved.reconcile()).toBe(DENIED);
    expect(f.sequence).not.toContain("history");
    const read = () => createInterchatDispatch(f.host, f.writer, f.archive, f.permission);
    const first = read();
    expect(await read().reconcile()).toBe(DENIED);
    expect(await first.reconcile()).toBe(INSERTED);
    expect(await read().reconcile()).toBe(DENIED);
    expect(f.sequence.filter((step) => step === "history")).toHaveLength(1);
  });

  test("the winning dispatch handle cannot turn into a receipt reader", async () => {
    const f = dispatchFixture("chat");
    const old = f.port();
    expect(await old.dispatch()).toBe(ACCEPTED);
    provideReceipt(f);
    expect(await old.reconcile()).toBe(DENIED);
    expect(f.sequence).not.toContain("history");
    expect(await f.port().reconcile()).toBe(INSERTED);
  });

  test("an unused handle cannot switch actions, and an invalid call consumes it", async () => {
    const f = dispatchFixture();
    f.permission.action = "reconcile";
    const old = f.port();
    f.permission.action = "dispatch";
    expect(await old.dispatch()).toBe(DENIED);
    expect(f.sequence).toEqual([]);
    const next = f.port();
    expect(await next.reconcile()).toBe(DENIED);
    expect(await next.dispatch()).toBe(DENIED);
    expect(await f.port().dispatch()).toBe(ACCEPTED);
  });

  test("a missing lease at binding cannot be supplied after the fact", async () => {
    const f = dispatchFixture();
    f.active = false;
    const old = f.port();
    f.active = true;
    expect(await old.dispatch()).toBe(DENIED);
    expect(f.sequence).toEqual([]);
    expect(await f.port().dispatch()).toBe(ACCEPTED);
  });

  test("reconciliation consumes the handle before its first asynchronous read", async () => {
    const f = dispatchFixture();
    expect(await f.port().dispatch()).toBe(ACCEPTED);
    provideReceipt(f);
    const old = f.port();
    const pending = old.reconcile();
    expect(await old.reconcile()).toBe(DENIED);
    expect(await pending).toBe(INSERTED);
    expect(await old.reconcile()).toBe(DENIED);
    expect(f.sequence.filter((item) => item === "linked")).toHaveLength(2);
    expect(await f.port().reconcile()).toBe(INSERTED);
  });
});
