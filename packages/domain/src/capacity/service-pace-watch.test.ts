import { expect, test } from "bun:test";
import { inspectPaceDuties, type PaceDuty } from "./service-pace-watch";

const start = Date.UTC(2026, 11, 29, 7);
const due = start + 60_000;
const key = "private-duty";
const evaluator: PaceDuty = { key, kind: "evaluator", after: start, dueAt: due, proof: null };
const ok = { kind: "external-checkpoint", at: start + 500 } as const;

test("a separate clock sees an evaluator vanish even when the last sample stayed healthy", () => {
  const arrived = inspectPaceDuties(start + 500, [{ ...evaluator, proof: ok }]);
  expect(arrived.items[0]?.status).toBe("covered");
  expect(arrived.changes).toEqual([]);
  const next = { ...evaluator, after: due, dueAt: due + 60_000, proof: ok };
  const pending = inspectPaceDuties(due, [next], arrived.items);
  expect(pending.items[0]?.status).toBe("pending");
  const lost = inspectPaceDuties(next.dueAt, [], pending.items);
  expect(lost.items[0]?.status).toBe("overdue");
  expect(lost.changes).toEqual([{ index: 0, reason: "evaluator-missed" }]);
  const future = next.dueAt + 1;
  const retry = inspectPaceDuties(
    future,
    [{ ...next, dueAt: future + 1000 }],
    JSON.parse(JSON.stringify(lost.items))
  );
  expect(retry.changes).toEqual([]);
  expect(retry.items[0]?.status).toBe("overdue");
  const restored = inspectPaceDuties(
    future,
    [{ ...next, proof: { ...ok, at: future } }],
    retry.items
  );
  expect(restored.changes).toEqual([{ index: 0, reason: "evaluator-recovered" }]);
  expect(
    inspectPaceDuties(future, [{ ...next, proof: { ...ok, at: future } }], restored.items).changes
  ).toEqual([]);
});

test("a sender response or old recipient never proves receipt and no missing duty disappears", () => {
  const dispatch: PaceDuty = { ...evaluator, kind: "delivery" };
  // A receipt at the instant we first observed the gap cannot prove later recovery.
  const signed = { kind: "current-insertion", at: due + 1 } as const;
  const sample: PaceDuty = {
    ...evaluator,
    kind: "collection",
    proof: { kind: "bound-reading", at: due },
  };
  const current = inspectPaceDuties(due, [
    { ...dispatch, proof: { kind: "accepted", at: due } },
    sample,
  ]);
  expect(current.items.map((x) => x.status)).toEqual(["overdue", "covered"]);
  expect(current.changes).toEqual([{ index: 0, reason: "delivery-missed" }]);
  expect(JSON.stringify(current.changes)).not.toContain(key);
  const repeated = inspectPaceDuties(
    due,
    [{ ...dispatch, proof: { kind: "historical-insertion", at: due } }],
    current.items
  );
  expect(repeated.changes).toEqual([]);
  const missing = inspectPaceDuties(due, [], repeated.items);
  expect(missing.items.some((w) => w.kind === "delivery" && w.status === "overdue")).toBe(true);
  const delivered = inspectPaceDuties(due + 1, [{ ...dispatch, proof: signed }], missing.items);
  expect(delivered.changes).toEqual([{ index: 0, reason: "delivery-recovered" }]);
  expect(delivered.items[0]).not.toHaveProperty("authorized");
});

test("an invalid clock, self report, disabled source and future proof stay uncovered", () => {
  for (const proof of [
    { kind: "self-report", at: start + 500 },
    { ...ok, at: start - 1 },
    { ...ok, at: due + 1 },
    null,
  ] as const) {
    const state = inspectPaceDuties(due, [{ ...evaluator, proof }]);
    expect(state.items[0]?.status).toBe("overdue");
    expect(state.changes).toHaveLength(1);
  }
  const unknown = inspectPaceDuties(due, [{ ...evaluator, dueAt: null, proof: ok }]);
  expect(unknown.items[0]?.status).toBe("unverified");
  expect(inspectPaceDuties(NaN, [{ ...evaluator, proof: ok }]).items[0]?.status).toBe("unverified");
});

test("a delayed success at or before the first missed observation cannot prove recovery", () => {
  const missedAt = due + 500;
  const lost = inspectPaceDuties(missedAt, [evaluator]);
  let state = JSON.parse(JSON.stringify(lost.items));
  for (const at of [start + 10, due, missedAt]) {
    const still = inspectPaceDuties(
      missedAt + 1000,
      [{ ...evaluator, proof: { ...ok, at } }],
      state
    );
    expect(still.changes).toEqual([]);
    expect(still.items[0]?.gapOpen).toBe(true);
    state = JSON.parse(JSON.stringify(still.items));
  }
  const next = inspectPaceDuties(
    missedAt + 1000,
    [{ ...evaluator, proof: { ...ok, at: missedAt + 1 } }],
    state
  );
  expect(next.changes).toEqual([{ index: 0, reason: "evaluator-recovered" }]);
});
