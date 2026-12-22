import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  DispatchLedger,
  MemoryLedgerStore,
  baselineMetrics,
  createDispatchLedger,
  type DecisionInput,
  type DecisionRecord,
  type LedgerStore,
} from "./dispatch-ledger";
import {
  LEDGER_FILE_NAME,
  applyLedgerCommand,
  openDispatchLedger,
} from "./dispatch-ledger-recorder";
import { SqliteLedgerStore } from "./sqlite-ledger-store";

const T0 = Date.UTC(2026, 11, 20, 12);
const MIN = 60_000;
const AMBIGUOUS = "ambiguous-overlap";
const ISOLATED = "isolated-window-unverified";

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

type Src = "claude-consumption" | "codex-consumption" | "manual-delta";
function usage(from: number, to: number, tokens = 10, source: Src = "claude-consumption") {
  return {
    source,
    observedFrom: from,
    observedTo: to,
    tokens,
    costUsd: 0,
    tokensComplete: true,
    costComplete: true,
  };
}

function done(completionId: string, u: ReturnType<typeof usage> | null = null) {
  return {
    completionId,
    outcome: "success",
    waitedMs: 0,
    interventions: 0,
    usage: u,
  } as const;
}

function setup() {
  const clock = clockAt();
  const ledger = new DispatchLedger(new MemoryLedgerStore(), clock.now);
  return { clock, ledger };
}

function byId(ledger: DispatchLedger): Record<string, DecisionRecord> {
  return Object.fromEntries(ledger.records().map((r) => [r.decisionId, r]));
}

function only(ledger: DispatchLedger): DecisionRecord {
  const [rec] = ledger.records();
  if (!rec) throw new Error("expected one record");
  return rec;
}

function get(records: Record<string, DecisionRecord>, key: string): DecisionRecord {
  const rec = records[key];
  if (!rec) throw new Error(`missing record ${key}`);
  return rec;
}

describe("dispatch ledger", () => {
  test("five replayed acknowledgments with no launch count zero starts; one launch counts one", () => {
    const { ledger, clock } = setup();
    ledger.recordDecision(decision());
    for (let i = 0; i < 5; i++) ledger.acknowledge("d1", "ack-1", true);
    let rec = only(ledger);
    expect(rec.acknowledgments).toBe(1);
    expect(rec.applied).toBe(true);
    expect(rec.started).toBe(false);
    expect(baselineMetrics(ledger.records()).starts).toBe(0);

    clock.advance(MIN);
    expect(ledger.recordLaunch("d1", "launch-1")).toBe(true);
    expect(ledger.recordLaunch("d1", "launch-1")).toBe(false);
    expect(ledger.recordLaunch("d1", "launch-2")).toBe(false);
    rec = only(ledger);
    expect(rec.started).toBe(true);
    expect(rec.extraLaunchAttempts).toBe(1);
    expect(baselineMetrics(ledger.records()).starts).toBe(1);
  });

  test("distinct acknowledgment ids are counted, applied is tracked separately", () => {
    const { ledger } = setup();
    ledger.recordDecision(decision());
    ledger.acknowledge("d1", "a", false);
    ledger.acknowledge("d1", "b", false);
    const rec = only(ledger);
    expect(rec.acknowledgments).toBe(2);
    expect(rec.applied).toBe(false);
  });

  test("a non-boolean applied value is rejected and leaves no event", () => {
    const store = new MemoryLedgerStore();
    const ledger = new DispatchLedger(store, () => T0);
    ledger.recordDecision(decision());
    const before = store.all().length;
    expect(() => ledger.acknowledge("d1", "a", "yes" as never)).toThrow();
    expect(() => ledger.acknowledge("d1", "a", { x: 1 } as never)).toThrow();
    expect(store.all()).toHaveLength(before);
  });

  test("completion links idempotently and rejects a conflicting second completion", () => {
    const { ledger, clock } = setup();
    ledger.recordDecision(decision());
    ledger.recordLaunch("d1", "l1");
    clock.advance(10 * MIN);
    const c = done("c1", usage(T0, T0 + 10 * MIN, 900));
    expect(ledger.recordCompletion("d1", c)).toBe(true);
    expect(ledger.recordCompletion("d1", c)).toBe(false);
    expect(() => ledger.recordCompletion("d1", { ...c, completionId: "c2" })).toThrow(
      "already-completed"
    );
    expect(only(ledger).completedAt).toBe(T0 + 10 * MIN);
  });

  test("a launch after a terminal completion is refused; an accepted launch id still replays", () => {
    const { ledger, clock } = setup();
    ledger.recordDecision(decision({ decisionId: "x" }));
    ledger.recordDecision(decision({ decisionId: "y" }));
    ledger.recordCompletion("x", { ...done("cx"), outcome: "failed-start" });
    clock.advance(MIN);
    expect(() => ledger.recordLaunch("x", "lx")).toThrow("launch-after-completion");
    ledger.recordLaunch("y", "ly");
    clock.advance(MIN);
    ledger.recordCompletion("y", done("cy"));
    expect(ledger.recordLaunch("y", "ly")).toBe(false);
    const records = byId(ledger);
    expect(get(records, "x").started).toBe(false);
    expect(get(records, "x").outcome).toBe("failed-start");
  });

  test("conflicting completions through two store handles keep the first (sqlite atomicity)", () => {
    const db = new Database(":memory:");
    try {
      const a = new DispatchLedger(new SqliteLedgerStore(db), () => T0);
      const b = new DispatchLedger(new SqliteLedgerStore(db), () => T0);
      a.recordDecision(decision());
      a.recordLaunch("d1", "l1");
      expect(a.recordCompletion("d1", done("ca"))).toBe(true);
      expect(() => b.recordCompletion("d1", { ...done("cb"), outcome: "failed" })).toThrow(
        "already-completed"
      );
      expect(b.recordCompletion("d1", done("ca"))).toBe(false);
      expect(only(b).outcome).toBe("success");
      const rows = db
        .query<
          { n: number },
          [string]
        >("SELECT COUNT(*) AS n FROM dispatch_ledger_event WHERE key LIKE ?")
        .get("complete%");
      expect(rows?.n).toBe(1);
    } finally {
      db.close();
    }
  });

  test("an observation window outside the launch lifecycle still detects overlap", () => {
    const { ledger, clock } = setup();
    ledger.recordDecision(decision({ decisionId: "a" }));
    ledger.recordDecision(decision({ decisionId: "b" }));
    ledger.recordLaunch("b", "lb"); // b runs T0..T0+1m
    clock.advance(MIN);
    ledger.recordCompletion("b", done("cb"));
    clock.advance(30 * MIN);
    ledger.recordLaunch("a", "la"); // a runs T0+31m..T0+32m, isolated by lifecycle
    clock.advance(MIN);
    // ...but the account delta covers T0..T0+32m, which includes b's run.
    ledger.recordCompletion("a", done("ca", usage(T0, T0 + 32 * MIN)));
    expect(get(byId(ledger), "a").attribution).toBe(AMBIGUOUS);
  });

  test("a window that does not cover the lifecycle is excluded from estimate error", () => {
    const { ledger, clock } = setup();
    ledger.recordDecision(decision());
    ledger.recordLaunch("d1", "l1");
    clock.advance(10 * MIN);
    ledger.recordCompletion("d1", done("c1", usage(T0 + 5 * MIN, T0 + 10 * MIN, 1000)));
    const rec = only(ledger);
    expect(rec.attribution).toBe(ISOLATED);
    expect(baselineMetrics(ledger.records()).estimateError.samples).toBe(0);
  });

  test("inverted or future observation windows are refused", () => {
    const { ledger, clock } = setup();
    ledger.recordDecision(decision());
    ledger.recordLaunch("d1", "l1");
    clock.advance(MIN);
    expect(() => ledger.recordCompletion("d1", done("c", usage(T0 + MIN, T0)))).toThrow();
    expect(() => ledger.recordCompletion("d1", done("c", usage(T0, T0 + 5 * MIN)))).toThrow(
      "observation-after-recording"
    );
    expect(only(ledger).completedAt).toBeNull();
  });

  test("a delayed post-completion measurement still yields an estimate-error sample", () => {
    const { ledger, clock } = setup();
    ledger.recordDecision(decision());
    ledger.recordLaunch("d1", "l1");
    clock.advance(10 * MIN);
    const finished = T0 + 10 * MIN;
    clock.advance(2 * MIN); // recorded two minutes after the worker finished
    // measurement window closed one minute after completion, before recording
    const c = {
      ...done("c1", usage(T0, finished + MIN, 900)),
      workerCompletedAt: finished,
    };
    expect(ledger.recordCompletion("d1", c)).toBe(true);
    expect(ledger.recordCompletion("d1", c)).toBe(false);
    const rec = only(ledger);
    expect(rec.workerCompletedAt).toBe(finished);
    expect(rec.completedAt).toBe(finished + 2 * MIN);
    const e = baselineMetrics(ledger.records()).estimateError;
    expect(e.samples).toBe(1);
    expect(e.meanAbsoluteRelativeError).toBeCloseTo(0.1);
  });

  test("worker completion time must lie between launch and recording", () => {
    const { ledger, clock } = setup();
    ledger.recordDecision(decision());
    clock.advance(MIN);
    ledger.recordLaunch("d1", "l1");
    clock.advance(MIN);
    const bad = (t: number) => ({ ...done("c1"), workerCompletedAt: t });
    expect(() => ledger.recordCompletion("d1", bad(T0 + 3 * MIN))).toThrow(
      "worker-completion-after-recording"
    );
    expect(() => ledger.recordCompletion("d1", bad(T0))).toThrow("worker-completion-before-launch");
    expect(only(ledger).completedAt).toBeNull();
    expect(ledger.recordCompletion("d1", bad(T0 + MIN))).toBe(true);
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
    ledger.recordCompletion("a", done("ca", usage(T0, T0 + 2 * MIN)));
    clock.advance(MIN);
    ledger.recordCompletion("b", done("cb", usage(T0 + MIN, T0 + 3 * MIN)));
    clock.advance(10 * MIN);
    const cStart = T0 + 13 * MIN;
    ledger.recordLaunch("c", "lc");
    clock.advance(MIN);
    ledger.recordCompletion("c", done("cc", usage(cStart, cStart + MIN)));
    const records = byId(ledger);
    expect(Object.fromEntries(Object.entries(records).map(([k, r]) => [k, r.attribution]))).toEqual(
      {
        a: AMBIGUOUS,
        b: AMBIGUOUS,
        c: ISOLATED,
      }
    );
  });

  test("no observation differs from an observed zero cost", () => {
    const { ledger, clock } = setup();
    ledger.recordDecision(decision({ decisionId: "n" }));
    ledger.recordDecision(decision({ decisionId: "z" }));
    ledger.recordLaunch("n", "ln");
    clock.advance(MIN);
    ledger.recordCompletion("n", done("cn"));
    clock.advance(10 * MIN);
    const zStart = T0 + 11 * MIN;
    ledger.recordLaunch("z", "lz");
    clock.advance(MIN);
    ledger.recordCompletion("z", done("cz", usage(zStart, zStart + MIN, 0)));
    const recs = byId(ledger);
    expect(get(recs, "n").usage).toBeNull();
    expect(get(recs, "n").attribution).toBe("no-observation");
    expect(get(recs, "z").usage).toEqual(usage(zStart, zStart + MIN, 0));
    expect(get(recs, "z").attribution).toBe(ISOLATED);
  });

  test("mutating a returned record cannot alter replayed history", () => {
    const { ledger } = setup();
    ledger.recordDecision(decision());
    const first = only(ledger) as { chosen: { model: string }; alternatives: { fit: string }[] };
    first.chosen.model = "gpt-tampered";
    const alt = first.alternatives[0];
    if (alt) alt.fit = "does-not-fit";
    const again = only(ledger);
    expect(again.chosen.model).toBe("claude-sonnet-5-5");
    expect(again.alternatives[0]?.fit).toBe("fits");
  });

  test("rejects prompt text, secrets, opaque words and unknown fields", () => {
    const { ledger } = setup();
    const bad = (d: unknown) => () => ledger.recordDecision(d as DecisionInput);
    expect(bad({ ...decision(), prompt: "Write me a function that" })).toThrow();
    expect(
      bad(decision({ chosen: { ...sonnet, model: "please fix the login bug now" } }))
    ).toThrow();
    expect(bad(decision({ chosen: { ...sonnet, model: "hunter2secretvalue" } }))).toThrow();
    expect(bad(decision({ chosen: { ...sonnet, model: "refactor" } }))).toThrow();
    expect(bad(decision({ decisionId: "sk-ant-abcdefghijklmnop" }))).toThrow();
    expect(bad(decision({ request: { taskRef: "eyJhbGciOi.secret", kind: "audit" } }))).toThrow();
    expect(bad(decision({ request: { taskRef: "password", kind: "audit" } }))).toThrow();
    expect(bad(decision({ request: { taskRef: "fixthelogin", kind: "audit" } }))).toThrow();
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
    expect(() => ledger.recordCompletion("d1", done("c"))).toThrow("completion-without-launch");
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
      const start = clock.now();
      if (outcome !== "failed-start") ledger.recordLaunch(id, `l-${id}`);
      clock.advance(MIN);
      ledger.recordCompletion(id, {
        completionId: `c-${id}`,
        outcome,
        waitedMs,
        interventions,
        usage: tokens === null ? null : usage(start, clock.now(), tokens),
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
      expect(only(reopened).started).toBe(true);
    } finally {
      db.close();
    }
  });
});

describe("opt-in recorder", () => {
  test("does nothing unless opted in; records real commands through the private path when enabled", async () => {
    const prepared: string[] = [];
    const db = new Database(":memory:");
    const seams = {
      stateDir: "/mock/state",
      now: () => T0,
      prepare: async (dir: string) => {
        prepared.push(dir);
      },
      open: () => db,
    };
    expect(await openDispatchLedger({ env: {}, ...seams })).toBeNull();
    expect(prepared).toEqual([]);
    const opened = await openDispatchLedger({ env: { MINSKY_DISPATCH_LEDGER: "1" }, ...seams });
    if (!opened) throw new Error("expected an opened ledger");
    expect(prepared).toEqual(["/mock/state"]);
    const result = applyLedgerCommand(opened.ledger, { command: "decide", decision: decision() });
    expect(result).toEqual({ recorded: true });
    applyLedgerCommand(opened.ledger, { command: "launch", decisionId: "d1", launchId: "l1" });
    expect(only(opened.ledger).started).toBe(true);
    expect(LEDGER_FILE_NAME).toBe("dispatch-ledger.sqlite");
    opened.close();
  });
});

describe("transactional ordering and state guards (both stores)", () => {
  const stores: Array<[string, () => { store: LedgerStore; close: () => void }]> = [
    ["memory", () => ({ store: new MemoryLedgerStore(), close: () => {} })],
    [
      "sqlite",
      () => {
        const db = new Database(":memory:");
        return { store: new SqliteLedgerStore(db), close: () => db.close() };
      },
    ],
  ];
  for (const [name, make] of stores) {
    const withStore = (fn: (store: LedgerStore) => void) => {
      const { store, close } = make();
      try {
        fn(store);
      } finally {
        close();
      }
    };

    test(`${name}: a writer with a lagging clock cannot persist completion before launch`, () =>
      withStore((store) => {
        const lagging = new DispatchLedger(store, () => T0);
        const ahead = new DispatchLedger(store, () => T0 + 5 * MIN);
        lagging.recordDecision(decision());
        ahead.recordLaunch("d1", "l1");
        lagging.acknowledge("d1", "a1", true);
        lagging.recordCompletion("d1", done("c1"));
        const rec = only(lagging);
        expect(rec.startedAt).toBe(T0 + 5 * MIN);
        expect(rec.completedAt as number).toBeGreaterThanOrEqual(rec.startedAt as number);
      }));

    test(`${name}: failed-start after a recorded launch is refused and does not block completion`, () =>
      withStore((store) => {
        const ledger = new DispatchLedger(store, () => T0);
        ledger.recordDecision(decision());
        ledger.recordLaunch("d1", "l1");
        expect(() =>
          ledger.recordCompletion("d1", { ...done("c1"), outcome: "failed-start" })
        ).toThrow("failed-start-after-launch");
        expect(ledger.recordCompletion("d1", done("c2"))).toBe(true);
        expect(baselineMetrics(ledger.records()).failedStarts).toBe(0);
      }));

    test(`${name}: provider-specific usage must match the chosen provider, both directions`, () =>
      withStore((store) => {
        const ledger = new DispatchLedger(store, () => T0 + MIN);
        ledger.recordDecision(decision({ evidenceAt: T0 - MIN }));
        ledger.recordLaunch("d1", "l1");
        expect(() =>
          ledger.recordCompletion("d1", done("c1", usage(T0, T0, 10, "codex-consumption")))
        ).toThrow("usage-provider-mismatch");
        ledger.recordDecision(
          decision({ decisionId: "d2", chosen: codex, recommended: codex, alternatives: [] })
        );
        ledger.recordLaunch("d2", "l2");
        expect(() => ledger.recordCompletion("d2", done("c2", usage(T0, T0)))).toThrow(
          "usage-provider-mismatch"
        );
        expect(ledger.recordCompletion("d2", done("c3", usage(T0, T0, 10, "manual-delta")))).toBe(
          true
        );
        expect(ledger.recordCompletion("d1", done("c4", usage(T0, T0)))).toBe(true);
      }));
  }

  test("model fields reject credential-shaped values for chosen, recommended and alternatives", () => {
    const { ledger } = setup();
    const bad = { provider: "anthropic", model: "claude-sk-synthetic0123456789" } as const;
    expect(() => ledger.recordDecision(decision({ chosen: bad, recommended: null }))).toThrow();
    expect(() => ledger.recordDecision(decision({ recommended: bad, chosen: bad }))).toThrow();
    expect(() =>
      ledger.recordDecision(decision({ alternatives: [{ ...bad, fit: "fits" }] }))
    ).toThrow();
    expect(() =>
      ledger.recordDecision(
        decision({
          chosen: { provider: "openai", model: "gpt-abcdefghijklmnopqrstuvwxyz" },
          recommended: null,
        })
      )
    ).toThrow();
  });
});

test("a twenty-character model segment survives recording", () => {
  const { ledger } = setup();
  const target = { ...codex, model: "gpt-abcdefghijklmnopqrst" };
  ledger.recordDecision(decision({ chosen: target, recommended: target, alternatives: [] }));
  expect(only(ledger).chosen).toEqual(target);
});
