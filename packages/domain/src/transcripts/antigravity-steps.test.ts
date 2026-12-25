import { describe, expect, test } from "bun:test";
import { readAntigravitySteps } from "./antigravity-steps";

const CHAT = "fixture";
const TIME = "2026-12-25T10:00:00.000Z";
const USER = {
  type: "USER_INPUT",
  step_index: 0,
  source: "USER_EXPLICIT",
  created_at: TIME,
  content: "question",
};
const CALL_ID = "call-1";
const TOOL = { name: "lookup", args: { key: "word" }, id: CALL_ID };
const PLAN = { type: "PLANNER_RESPONSE", step_index: 1, step_id: "plan", tool_calls: [TOOL] };
const RESULT = {
  type: "GENERIC",
  step_index: 2,
  tool_call_id: CALL_ID,
  content: "answer",
  status: "DONE",
};
const read = (...records: unknown[]) => readAntigravitySteps(CHAT, records);

describe("Antigravity full steps", () => {
  test("app objects and CLI full lines yield the same ordered steps, once per exact replay", () => {
    const app = [USER, { type: "SYSTEM_MESSAGE", content: "context" }, PLAN, RESULT];
    const cli = app.map((step) => JSON.stringify(step));
    expect(read(...cli)).toEqual(read(...app));
    const { steps, diagnostics } = read(...app, ...cli);
    expect(diagnostics).toEqual({ malformed: 0, replayed: 4 });
    expect(steps.map((step) => step.role)).toEqual(["user", "system", "assistant", "tool"]);
    expect(steps[0]).toMatchObject({
      createdAt: TIME,
      stepIndex: 0,
      content: "question",
      origin: "unknown",
    });
    expect(steps[2]).toMatchObject({
      stepId: "plan",
      calls: [{ name: "lookup", input: TOOL.args, id: CALL_ID }],
    });
    expect(steps[3]).toMatchObject({
      status: "DONE",
      content: "answer",
      result: { callId: CALL_ID, linked: true, callStep: steps[2]?.key },
    });
  });

  test("a step number and even a supplied ID can recur without losing conflicting records", () => {
    const other = { ...PLAN, content: null };
    const edit = { ...PLAN, tool_calls: [{ ...TOOL, args: { key: "different" } }] };
    const reordered = {
      tool_calls: [{ id: CALL_ID, args: TOOL.args, name: "lookup" }],
      step_id: "plan",
      step_index: 1,
      type: PLAN.type,
    };
    const { steps } = read(PLAN, other, edit, reordered);
    expect(steps).toHaveLength(3);
    const [first, , changed] = steps;
    if (!first || !changed) throw new Error("Missing replay variants");
    expect(new Set(steps.map((step) => step.key)).size).toBe(3);
    expect(read(edit, reordered).steps.map((step) => step.key)).toEqual([changed.key, first.key]);
    expect(readAntigravitySteps("another", [PLAN]).steps.map((step) => step.key)).not.toEqual([
      first.key,
    ]);
  });

  test.each(["human", "peer", "worker", "hook", "unknown"] as const)(
    "preserves explicit %s provenance",
    (kind) => {
      expect(read({ ...USER, origin: { kind } }).steps[0]?.origin).toBe(kind);
    }
  );

  test("never infers human authorship from text, a launch mark or conflicting provenance", () => {
    const human = { kind: "human" };
    const { steps } = read(
      USER,
      { ...USER, content: "<hook>peer</hook>" },
      { ...USER, origin: human, source: "PEER" },
      { ...USER, origin: human, provenance: { kind: "worker" } },
      { ...USER, origin: human, source: "UNVERIFIED" },
      { ...USER, type: "SYSTEM_MESSAGE", origin: human }
    );
    expect(steps.map((step) => step.origin)).toEqual([
      "unknown",
      "unknown",
      "unknown",
      "unknown",
      "unknown",
      "system",
    ]);
  });

  test("recognizes explicit nonhuman sources independently of the user role", () => {
    expect(
      read(...["PEER", "WORKER", "HOOK"].map((source) => ({ ...USER, source }))).steps.map(
        (step) => step.origin
      )
    ).toEqual(["peer", "worker", "hook"]);
  });

  test("does not invent times, tool identifiers, inputs or outcomes", () => {
    const { steps } = read(
      { type: PLAN.type, tool_calls: [{ name: "missing" }, { name: "literal", args: "raw" }] },
      { type: RESULT.type, content: "success" },
      { type: "OTHER" }
    );
    expect(steps[0]?.createdAt).toBeUndefined();
    expect(steps[0]?.stepIndex).toBeUndefined();
    expect(steps[0]?.calls).toEqual([{ name: "missing" }, { name: "literal", input: "raw" }]);
    expect(steps[1]?.status).toBeUndefined();
    expect(steps[1]?.result).toEqual({ linked: false });
    expect(steps[2]).toMatchObject({ role: "unknown", origin: "unknown" });
  });

  test("requires one consistent explicit identifier on each side across the entire batch", () => {
    const unlinked = (...records: unknown[]) =>
      read(...records)
        .steps.filter((s) => s.result)
        .map((s) => s.result?.linked);
    expect(unlinked(RESULT)).toEqual([false]);
    expect(unlinked(PLAN, { type: RESULT.type, id: CALL_ID })).toEqual([false]);
    expect(unlinked(PLAN, RESULT, { ...PLAN, step_index: 3 })).toEqual([false]);
    expect(unlinked(PLAN, RESULT, { ...RESULT, content: "different" })).toEqual([false, false]);
    expect(unlinked(PLAN, { ...RESULT, call_id: "other" })).toEqual([false]);
    expect(
      unlinked(PLAN, RESULT, { ...PLAN, tool_calls: [{ ...TOOL, call_id: "conflict" }] })
    ).toEqual([false]);
    expect(unlinked(PLAN, RESULT, { ...PLAN, tool_calls: [{ id: CALL_ID }] })).toEqual([false]);
    expect(unlinked({ ...PLAN, tool_calls: [TOOL, TOOL] }, RESULT)).toEqual([false]);
  });

  test("pairs distinct IDs without relying on step order or tool names", () => {
    const second = "call-2";
    const { steps } = read(
      { ...PLAN, tool_calls: [TOOL, { ...TOOL, id: second, status: "FAILED", outcome: false }] },
      { ...RESULT, tool_call_id: second },
      RESULT
    );
    expect(steps[0]?.calls[1]).toMatchObject({ id: second, status: "FAILED", outcome: false });
    expect(steps[1]?.result).toMatchObject({ linked: true, callId: second, callIndex: 1 });
    expect(steps[2]?.result).toMatchObject({ linked: true, callId: CALL_ID, callIndex: 0 });
  });

  test("bad records cannot leak input in diagnostics or stop later steps", () => {
    const sentinel = "fixture-private";
    const cycle: Record<string, unknown> = { type: USER.type };
    cycle.self = cycle;
    const { steps, diagnostics } = read(
      null,
      [],
      {},
      false,
      `{${sentinel}`,
      cycle,
      { type: 42 },
      { ...PLAN, tool_calls: [null, {}, TOOL] },
      USER
    );
    expect(diagnostics).toEqual({ malformed: 7, replayed: 0 });
    expect(JSON.stringify(diagnostics)).not.toContain(sentinel);
    expect(steps.map((step) => step.calls.length)).toEqual([1, 0]);
    expect(() => readAntigravitySteps(" ", [USER])).toThrow(
      "Missing Antigravity conversation identity"
    );
  });

  test("retains supplied generic data without assigning it to a neighboring call", () => {
    const { steps } = read(
      PLAN,
      { type: "GENERIC", id: "record", status: "FAILED", outcome: false, content: { empty: null } },
      { ...PLAN, tool_calls: [{ name: TOOL.name, args: null }], model: "fixture", tokens: 0 }
    );
    expect(steps[1]).toMatchObject({
      id: "record",
      status: "FAILED",
      outcome: false,
      content: { empty: null },
      result: { linked: false },
    });
    expect(steps[2]).toMatchObject({
      model: "fixture",
      tokens: 0,
      calls: [{ name: TOOL.name, input: null }],
    });
  });

  test("does not collapse JSON integers rounded by the runtime into a single replay", () => {
    const { steps, diagnostics } = read(
      '{"type":"USER_INPUT","id":9007199254740992}',
      '{"type":"USER_INPUT","id":9007199254740993}',
      USER
    );
    expect(diagnostics).toEqual({ malformed: 2, replayed: 0 });
    expect(steps.map((step) => step.content)).toEqual([USER.content]);
  });

  test("a rounded CLI decimal cannot disappear as a replay or alter an argument", () => {
    const { steps, diagnostics } = read(
      '{"type":"USER_INPUT","content":0.1}',
      '{"type":"USER_INPUT","content":0.10000000000000001}',
      '{"type":"PLANNER_RESPONSE","tool_calls":[{"name":"lookup","args":[1e-400]}]}',
      '{"type":"GENERIC","outcome":1.0000000000000001}'
    );
    expect(steps.map((step) => step.content)).toEqual([0.1]);
    expect(diagnostics).toEqual({ malformed: 3, replayed: 0 });
  });

  test("equivalent decimal and exponent spellings replay as the same JSON value", () => {
    const { steps, diagnostics } = read(
      '{"type":"USER_INPUT","content":[0.10,1e-1,-10.00,2.35e+2,1.20e-10]}',
      { type: "USER_INPUT", content: [0.1, 0.1, -10, 235, 1.2e-10] }
    );
    expect(steps).toHaveLength(1);
    expect(diagnostics).toEqual({ malformed: 0, replayed: 1 });
  });

  test("rejects duplicate decoded members even in nested calls before linking", () => {
    const { steps, diagnostics } = read(
      PLAN,
      '{"type":"GENERIC","tool_call_id":"other","tool_call_id":"call-1"}',
      '{"type":"GENERIC","tool_call_id":"other","tool_call_\\u0069d" : "call-1"}',
      '{"type":"PLANNER_RESPONSE","tool_calls":[{"name":"lookup","id":"other","id":"call-1"}]}',
      '{"type":"USER_INPUT","origin":{"kind":"hook","kind":"human"}}'
    );
    expect(steps.map((step) => step.type)).toEqual([PLAN.type]);
    expect(diagnostics).toEqual({ malformed: 4, replayed: 0 });
  });

  test("does not interpret quoted punctuation or keys in siblings as conflicting fields", () => {
    const row = { ...USER, content: ['}"key":0.10000000000000001\\\\', { "\\": 1 }, { "\\": 2 }] };
    expect(read(JSON.stringify(row)).steps[0]?.content).toEqual(row.content);
  });
});
