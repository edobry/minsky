import { describe, expect, test } from "bun:test";
import { identifyReceipt, confirmItem, deliveryInput } from "./receipts";
import { COUNTER, type Original } from "./types";

import { ATTEMPT, FROM, TO, ITEM, REQUEST, TEXT, TURN, example } from "./test-fixtures";

const original = example();
const output = deliveryInput(original).toolOutput;
const item = {
  type: "functionCallOutput",
  id: ITEM,
  name: output.name,
  namespace: output.namespace,
  kind: output.kind,
  output: output.output,
};
const receipt = { turnId: TURN, itemId: ITEM };
const turn = { id: TURN, status: "completed", itemsView: "full", items: [item] };
function history(...turns: unknown[]) {
  return { thread: { id: TO, turns } };
}
const identify = (result: unknown, expected?: string) =>
  identifyReceipt(original, result, expected);

describe("insertion evidence", () => {
  test("pins a full message verbatim and binds the original attempt and endpoints", () => {
    expect(output.retain).toBe(true);
    expect(JSON.parse(output.output)).toMatchObject({ binding: original.binding, body: TEXT });
    expect(identify(history(turn), TURN)).toEqual(receipt);
  });

  test("resolves distinct requests arriving out of order inside an already active turn", () => {
    const other = deliveryInput({
      ...original,
      binding: { ...original.binding, requestId: ATTEMPT, attemptId: REQUEST },
    });
    const unrelated = { ...item, id: "item-b", output: other.toolOutput.output };
    expect(identify(history({ ...turn, items: [unrelated, { ...item, isSteer: true }] }))).toEqual(
      receipt
    );
    expect(identify(history({ ...turn, items: [unrelated] }))).toBeUndefined();
  });

  test("refuses partial, duplicated, foreign or wrongly attributed evidence", () => {
    for (const bad of [
      undefined,
      history(),
      history(turn, turn),
      history(turn, { ...turn, id: "another" }),
      history({ ...turn, itemsView: "summary" }),
      history({ ...turn, status: "failed" }),
      history({ ...turn, items: [item, { ...item, id: "again" }] }),
      history({ ...turn, items: [{ id: ITEM, type: "userMessage" }, item] }),
      { thread: { id: FROM, turns: [turn] } },
    ])
      expect(identify(bad)).toBeUndefined();
    expect(identify(history(turn), "wrong-turn")).toBeUndefined();
  });

  test.each([
    { output: output.output.replace(FROM, TO) },
    { output: output.output.replace(ATTEMPT, REQUEST) },
    { output: output.output.normalize("NFC") },
    { output: output.output.slice(0, -1) },
    { output: [output.output] },
    { namespace: "peer" },
    { name: "peer" },
    { id: " " },
    { outputDeferred: true },
    { type: "userMessage" },
  ])("rejects a non-exact tool output %#", (change) => {
    expect(identify(history({ ...turn, items: [{ ...item, ...change }] }))).toBeUndefined();
  });

  test("denies incomplete delivery evidence even alongside one exact item", () => {
    const deferred = { ...item, id: "item-b", output: "", outputDeferred: true };
    const partial = history({ ...turn, items: [item, deferred] });
    expect(identify(partial)).toBeUndefined();
    const complete = { ...deferred, outputDeferred: false, output: "a different message" };
    expect(identify(history({ ...turn, items: [item, complete] }))).toEqual(receipt);
  });

  test("rejects a malformed deferral marker in history or the independent item", () => {
    const exact = { ...item, outputDeferred: false };
    const malformed = { ...item, outputDeferred: "false" };
    expect(identify(history({ ...turn, items: [exact] }))).toEqual(receipt);
    expect(identify(history({ ...turn, items: [malformed] }))).toBeUndefined();
    const check = (entry: unknown) =>
      confirmItem(original, receipt, { data: [{ turnId: TURN, item: entry }] });
    expect(check(exact)).toBe(true);
    expect(check(malformed)).toBe(false);
  });

  // An exact prefix and a positive truncation marker cannot establish a complete receipt.
  test("refuses explicit truncation at every enclosing response level", () => {
    const row = { turnId: TURN, item };
    const complete = history(turn);
    const truncated = { truncated: true };
    const histories = [
      history({ ...turn, items: [{ ...item, ...truncated }] }),
      history({ ...turn, ...truncated }),
      { thread: { ...complete.thread, ...truncated } },
      { ...complete, ...truncated },
      history({
        ...turn,
        items: [item, { ...item, id: "partial", output: "", outputTruncated: true }],
      }),
    ];
    const results = [
      { data: [{ ...row, item: { ...item, ...truncated } }] },
      { data: [{ ...row, ...truncated }] },
      { data: [row], ...truncated },
      { data: [{ ...row, outputTruncated: true }] },
      { data: [{ ...row, truncated: "false" }] },
    ];
    expect({
      history: histories.map((input) => identify(input)),
      items: results.map((input) => confirmItem(original, receipt, input)),
    }).toEqual({ history: histories.map(() => undefined), items: results.map(() => false) });
    expect(confirmItem(original, receipt, { truncated: false, data: [row] })).toBe(true);
  });

  test("requires exact, independently hydrated content for the same turn and item", () => {
    const row = { turnId: TURN, item };
    const check = (...data: unknown[]) => confirmItem(original, receipt, { data });
    expect(check(row)).toBe(true);
    expect(check(row, row)).toBe(false);
    expect(check({ ...row, outputDeferred: true })).toBe(false);
    expect(check({ ...row, turnId: "other" })).toBe(false);
    expect(check({ ...row, item: { ...item, id: "other" } })).toBe(false);
    expect(check({ ...row, item: { ...item, output: "cut" } })).toBe(false);
  });
});

describe("reference presentation", () => {
  const samples = [7, 7, 7];
  const body = samples
    .map((n, i) => `Display sample ${i + 1}. Read-only check succeeded, ${n} tiles visible.`)
    .join("\n");
  const status: Original = { ...original, body, presentation: { kind: COUNTER, samples } };

  test("pins only a retrievable summary for an explicitly allowed unchanged counter", () => {
    const result = deliveryInput(status).toolOutput;
    expect(result.retain).toBe(true);
    expect(JSON.parse(result.output)).toEqual({
      binding: status.binding,
      version: 1,
      reference: { tool: "minsky_read_original", requestId: REQUEST },
      counter: { count: 3, tiles: 7 },
    });
    expect(result.output).not.toContain(body);
  });

  test("never converts a free-form instruction or a changed observation into a reference", () => {
    expect(() => deliveryInput({ ...status, body: `${body}\nHold orders` })).toThrow();
    expect(() =>
      deliveryInput({
        ...status,
        presentation: { kind: COUNTER, samples: [7, 8, 7] },
      })
    ).toThrow();
    expect(JSON.parse(deliveryInput({ ...original, body }).toolOutput.output).body).toBe(body);
  });
});
