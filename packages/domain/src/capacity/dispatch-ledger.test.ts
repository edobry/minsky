import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  DispatchLedger,
  MemoryLedgerStore,
  baselineMetrics,
  createDispatchLedger,
  type DecisionInput,
} from "./dispatch-ledger";
import { SqliteLedgerStore } from "./sqlite-ledger-store";

const T0 = Date.UTC(2026, 11, 20, 12);
const MIN = 60_000;

function clockAt(start = T0) {
  let t = start;
  return {
    now: () => t,
    advance(ms: number) {
      t += ms;
    },
  };
}

const sonnet = { provider: "anthropic", model: "claude-sonnet-5-5" } as const;
const codex = { provider: "openai", model: "gpt-synthetic" } as const;

function decision(over: Partial<DecisionInput> = {}): DecisionInput {
  return {
    decisionId: "d1",
    mode: "recommended",
    request: { taskRef: "mt#9001", kind: "implementation", estimate: { tokens: 1000 } },
    alternatives: [
      { ...sonnet, fit: "fits" },
      { ...codex, fit: "does-not-fit" },
    ],
    recommended: sonnet,
    chosen: sonnet,
    overrideReasons: [],
    evidenceAt: T0 - MIN,
    ...over,
  };
}

function setup() {
  const clock = clockAt();
  const ledger = new DispatchLedger(new MemoryLedgerStore(), clock.now);
  return { clock, ledger };
}

describe("dispatch ledger", () => {
  test("five replayed acknowledgments with no launch count zero starts; one launch counts one", () => {
    const { ledger, clock } = setup();
    ledger.recordDecision(decision());
    for (let i = 0; i < 5; i++) ledger.acknowledge("d1", "ack-1", true);
    let [rec] = ledger.records();
    expect(rec.acknowledgments).toBe(1);
    expect(rec.applied).toBe(true);
    expect(rec.started).toBe(false);
    expect(baselineMetrics(ledger.records()).starts).toBe(0);

    clock.advance(MIN);
    expect(ledger.recordLaunch("d1", "launch-1")).toBe(true);
    expect(ledger.recordLaunch("d1", "launch-1")).toBe(false);
    expect(ledger.recordLaunch("d1", "launch-2")).toBe(false);
    [rec] = ledger.records();
    expect(rec.started).toBe(true);
    expect(rec.extraLaunchAttempts).toBe(1);
    expect(baselineMetrics(ledger.records()).starts).toBe(1);
  });

  test("distinct acknowledgment ids are counted, applied is tracked separately", () => {
    const { ledger } = setup();
    ledger.recordDecision(decision());
    ledger.acknowledge("d1", "a", false);
    ledger.acknowledge("d1", "b", false);
    const [rec] = ledger.records();
    expect(rec.acknowledgments).toBe(2);
    expect(rec.applied).toBe(false);
  });

  test("completion links idempotently and rejects a conflicting second completion", () => {
    const { ledger, clock } = setup();
    ledger.recordDecision(decision());
    ledger.recordLaunch("d1", "l1");
    clock.advance(10 * MIN);
    const done = {
      completionId: "c1",
      outcome: "success",
      waitedMs: 0,
      interventions: 1,
      usage: { tokens: 900, costUsd: 0.5, tokensComplete: true, costComplete: true },
    } as const;
    expect(ledger.recordCompletion("d1", done)).toBe(true);
    expect(ledger.recordCompletion("d1", done)).toBe(false);
    expect(() => ledger.recordCompletion("d1", { ...done, completionId: "c2" })).toThrow(
      "already-completed"
    );
    expect(ledger.records()[0].completedAt).toBe(T0 + 10 * MIN);
  });

  test("overlapping launches on one provider mark deltas ambiguous; isolated stays unverified", () => {
    const { ledger, clock } = setup();
    ledger.recordDecision(decision({ decisionId: "a" }));
    ledger.recordDecision(decision({ decisionId: "b" }));
    ledger.recordDecision(decision({ decisionId: "c" }));
    ledger.recordLaunch("a", "la");
    clock.advance(MIN);
    ledger.recordLaunch("b", "lb");
    clock.advance(MIN);
    const usage = { tokens: 10, costUsd: 0, tokensComplete: true, costComplete: true };
    ledger.recordCompletion("a", {
      completionId: "ca",
      outcome: "success",
      waitedMs: 0,
      interventions: 0,
      usage,
    });
    clock.advance(MIN);
    ledger.recordCompletion("b", {
      completionId: "cb",
      outcome: "success",
      waitedMs: 0,
      interventions: 0,
      usage,
    });
    clock.advance(10 * MIN);
    ledger.recordLaunch("c", "lc");
    clock.advance(MIN);
    ledger.recordCompletion("c", {
      completionId: "cc",
      outcome: "success",
      waitedMs: 0,
      interventions: 0,
      usage,
    });
    const byId = Object.fromEntries(ledger.records().map((r) => [r.decisionId, r.attribution]));
    expect(byId).toEqual({
      a: "ambiguous-overlap",
      b: "ambiguous-overlap",
      c: "isolated-window-unverified",
    });
  });

  test("no observation differs from an observed zero cost", () => {
    const { ledger, clock } = setup();
    ledger.recordDecision(decision({ decisionId: "n" }));
    ledger.recordDecision(decision({ decisionId: "z" }));
    ledger.recordLaunch("n", "ln");
    clock.advance(MIN);
    ledger.recordCompletion("n", {
      completionId: "cn",
      outcome: "success",
      waitedMs: 0,
      interventions: 0,
      usage: null,
    });
    clock.advance(10 * MIN);
    ledger.recordLaunch("z", "lz");
    clock.advance(MIN);
    ledger.recordCompletion("z", {
      completionId: "cz",
      outcome: "success",
      waitedMs: 0,
      interventions: 0,
      usage: { tokens: 0, costUsd: 0, tokensComplete: true, costComplete: true },
    });
    const recs = Object.fromEntries(ledger.records().map((r) => [r.decisionId, r]));
    expect(recs.n.usage).toBeNull();
    expect(recs.n.attribution).toBe("no-observation");
    expect(recs.z.usage).toEqual({
      tokens: 0,
      costUsd: 0,
      tokensComplete: true,
      costComplete: true,
    });
    expect(recs.z.attribution).toBe("isolated-window-unverified");
  });

  test("rejects prompt text, secrets and unknown fields", () => {
    const { ledger } = setup();
    const bad = (d: unknown) => () => ledger.recordDecision(d as DecisionInput);
    expect(bad({ ...decision(), prompt: "Write me a function that" })).toThrow();
    expect(
      bad(decision({ chosen: { ...sonnet, model: "please fix the login bug now" } }))
    ).toThrow();
    expect(bad(decision({ decisionId: "sk-ant-abcdefghijklmnop" }))).toThrow();
    expect(bad(decision({ request: { taskRef: "eyJhbGciOi.secret", kind: "audit" } }))).toThrow();
    expect(
      bad(decision({ overrideReasons: ["because the user said so verbatim"] as never }))
    ).toThrow();
  });

  test("a manual override of the recommendation needs a reason code; evidence cannot postdate the decision", () => {
    const { ledger } = setup();
    expect(() =>
      ledger.recordDecision(decision({ mode: "manual", chosen: codex, overrideReasons: [] }))
    ).toThrow("override-reason-required");
    expect(
      ledger.recordDecision(
        decision({ mode: "manual", chosen: codex, overrideReasons: ["operator-directive"] })
      )
    ).toBe(true);
    expect(() =>
      ledger.recordDecision(decision({ decisionId: "f", evidenceAt: T0 + MIN }))
    ).toThrow("evidence-after-decision");
  });

  test("replaying a decision is idempotent; unknown decisions are rejected", () => {
    const { ledger } = setup();
    expect(ledger.recordDecision(decision())).toBe(true);
    expect(ledger.recordDecision(decision())).toBe(false);
    expect(ledger.records()).toHaveLength(1);
    expect(() => ledger.acknowledge("nope", "a", true)).toThrow("unknown-decision");
    expect(() => ledger.recordLaunch("nope", "l")).toThrow("unknown-decision");
  });

  test("a completed success requires a launch", () => {
    const { ledger } = setup();
    ledger.recordDecision(decision());
    expect(() =>
      ledger.recordCompletion("d1", {
        completionId: "c",
        outcome: "success",
        waitedMs: 0,
        interventions: 0,
        usage: null,
      })
    ).toThrow("completion-without-launch");
  });

  test("baseline: avoidable waits, interventions, failed starts, estimate error", () => {
    const { ledger, clock } = setup();
    const run = (
      id: string,
      outcome: "success" | "failed-start",
      waitedMs: number,
      interventions: number,
      tokens: number | null,
      estimate = 1000
    ) => {
      ledger.recordDecision(
        decision({
          decisionId: id,
          request: { taskRef: "mt#9001", kind: "implementation", estimate: { tokens: estimate } },
          // Another provider fit at decision time, so waiting on the chosen one was avoidable.
          alternatives: [
            { ...sonnet, fit: "does-not-fit" },
            { ...codex, fit: id === "w" ? "fits" : "unknown" },
          ],
        })
      );
      if (outcome !== "failed-start") ledger.recordLaunch(id, `l-${id}`);
      clock.advance(MIN);
      ledger.recordCompletion(id, {
        completionId: `c-${id}`,
        outcome,
        waitedMs,
        interventions,
        usage:
          tokens === null
            ? null
            : { tokens, costUsd: 0.1, tokensComplete: true, costComplete: true },
      });
      clock.advance(10 * MIN);
    };
    run("w", "success", 5 * MIN, 2, 1500); // waited while another provider fit: avoidable; error 50%
    run("f", "failed-start", 0, 1, null);
    run("q", "success", 0, 0, null, 1000);
    const m = baselineMetrics(ledger.records());
    expect(m.decisions).toBe(3);
    expect(m.avoidableWaits).toBe(1);
    expect(m.interventions).toBe(3);
    expect(m.failedStarts).toBe(1);
    expect(m.estimateError).toEqual({ samples: 1, meanAbsoluteRelativeError: 0.5 });
  });

  test("baseline estimate error is null, not zero, without usable samples", () => {
    const { ledger } = setup();
    expect(baselineMetrics(ledger.records()).estimateError).toEqual({
      samples: 0,
      meanAbsoluteRelativeError: null,
    });
  });

  test("opt-in: a disabled ledger records nothing", () => {
    const off = createDispatchLedger({ enabled: false });
    expect(off).toBeNull();
    const on = createDispatchLedger({
      enabled: true,
      store: new MemoryLedgerStore(),
      now: () => T0,
    });
    expect(on?.recordDecision(decision())).toBe(true);
  });

  test("sqlite store persists, dedupes by key and refuses beyond its bound", () => {
    const db = new Database(":memory:");
    try {
      const store = new SqliteLedgerStore(db, 3);
      const ledger = new DispatchLedger(store, () => T0);
      expect(ledger.recordDecision(decision())).toBe(true);
      expect(ledger.recordDecision(decision())).toBe(false);
      ledger.acknowledge("d1", "a", true);
      ledger.recordLaunch("d1", "l");
      expect(() => ledger.acknowledge("d1", "b", true)).toThrow("ledger-full");
      const reopened = new DispatchLedger(new SqliteLedgerStore(db, 3), () => T0);
      expect(reopened.records()[0].started).toBe(true);
    } finally {
      db.close();
    }
  });
});
