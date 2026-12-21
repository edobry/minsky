/**
 * Tests for decision telemetry (mt#5644): schema allowlist, staleness classes, the private store's
 * idempotence and isolation from the dispatch ledger, and the report and join API. Time is
 * injected through fixtures; nothing here reads a clock, a client file or a provider.
 */
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  buildObservation,
  classifyStaleness,
  eventKey,
  observationSchema,
  ID_SHAPES,
  projectOptions,
  type OptionView,
  type AdviceView,
  type Observation,
  type TelemetryEvent,
} from "./decision-telemetry";
import {
  buildTelemetryReport,
  decisionJoinRows,
  joinByDecisionId,
} from "./decision-telemetry-report";
import { isTelemetryEnabled, SqliteTelemetryStore } from "./decision-telemetry-store";
import { DispatchLedger } from "./dispatch-ledger";
import { SqliteLedgerStore } from "./sqlite-ledger-store";

const T0 = Date.UTC(2026, 11, 21, 12, 0, 0);
const HORIZON = 90_000;
const DEC = "dec_aaaaaaaaaaaaaaaaaaaaaaaa";
const OTHER = "dec_bbbbbbbbbbbbbbbbbbbbbbbb";
const FOURTH = "dec_dddddddddddddddddddddddd";
const WAIT_ID = "wait_000000000000000000000001";

const STALE_ONLY: AdviceView = {
  kind: "recommendation",
  decision: { kind: "needs-evidence" },
  reasons: ["evidence-stale"],
  confidence: "low",
  nextCheck: { reason: "refresh-evidence" },
  evidence: { latestObservedAt: T0 - 200_000, oldestObservedAt: T0 - 400_000, valid: false },
  unassessed: [{ account: "codex", reason: "no-local-client" }],
  alternatives: [{ account: "claude", model: "sonnet", fit: "unknown", confidence: "low" }],
};
const CO_BLOCKED: AdviceView = { ...STALE_ONLY, reasons: ["demand-missing", "evidence-stale"] };
const ASSIGNED: AdviceView = {
  kind: "recommendation",
  decision: { kind: "assign", account: "claude", model: "sonnet" },
  reasons: ["fits"],
  confidence: "high",
  nextCheck: { reason: "evidence-expires" },
  evidence: { latestObservedAt: T0 - 5_000, oldestObservedAt: T0 - 10_000, valid: true },
  unassessed: [],
  alternatives: [],
};

let counter = 0;
function observe(
  decisionId: string,
  advice: AdviceView,
  at: number,
  request = {},
  options?: readonly OptionView[]
): Observation {
  counter += 1;
  return buildObservation({
    decisionId,
    attemptId: `att_${counter.toString(16).padStart(24, "0")}`,
    attempt: 1,
    at,
    horizonMs: HORIZON,
    advice,
    request,
    ...(options === undefined ? {} : { options }),
  });
}
const wait = (kind: "wait-begin" | "wait-end" | "wait-abandon", id: string, at: number) =>
  ({ v: 1, kind, decisionId: id, waitId: WAIT_ID, at }) as TelemetryEvent;
const STALE_OPTION: OptionView = {
  reasons: ["evidence-stale"],
  windows: [{ reasons: ["evidence-stale"], evidence: { observedAt: T0 - 400_000 } }],
};
const FRESH_OPTION: OptionView = {
  reasons: ["fits"],
  windows: [{ reasons: [], evidence: { observedAt: T0 - 5_000 } }],
};
const NO_DEMAND_OPTION: OptionView = {
  reasons: ["demand-missing", "evidence-stale"],
  windows: [
    { reasons: ["demand-missing", "evidence-stale"], evidence: { observedAt: T0 - 400_000 } },
  ],
};
const newStore = (max?: number) => new SqliteTelemetryStore(new Database(":memory:"), max);

describe("classifyStaleness", () => {
  test("separates sole-stale, co-blocked, incidental, none and unknown", () => {
    expect(classifyStaleness("needs-evidence", ["evidence-stale"])).toBe("stale-only");
    expect(classifyStaleness("wait", ["evidence-stale", "demand-missing"])).toBe("co-blocked");
    expect(classifyStaleness("assign", ["evidence-stale", "fits"])).toBe("incidental");
    expect(classifyStaleness("assign", ["fits"])).toBe("none");
    expect(classifyStaleness(null, ["evidence-stale"])).toBe("unknown");
  });
});

describe("observation allowlist", () => {
  test("derives ages, class, pin and demand provenance from the advice and request", () => {
    const o = observe(DEC, STALE_ONLY, T0, {
      pin: { account: "claude", model: "sonnet" },
      demand: { "all/300": null },
      workers: 2,
    });
    expect(o).toMatchObject({
      latestAgeMs: 200_000,
      oldestAgeMs: 400_000,
      staleness: "stale-only",
      pin: { account: "claude", model: "sonnet" },
      demand: { provenance: "unknown-stated", keys: 1 },
      horizonMs: HORIZON,
    });
  });

  test("rejects unsupported fields, free text and secret-shaped ids", () => {
    const base = observe(DEC, ASSIGNED, T0);
    expect(observationSchema.safeParse({ ...base, prompt: "fix the bug" }).success).toBe(false);
    expect(observationSchema.safeParse({ ...base, reasons: ["any free text here"] }).success).toBe(
      false
    );
    expect(ID_SHAPES.decision.test("sk-live-abcdef")).toBe(false);
    expect(ID_SHAPES.decision.test("dec_acct-user@example.com")).toBe(false);
    expect(ID_SHAPES.attempt.test("att_UPPERCASE00000000000000")).toBe(false);
    expect(ID_SHAPES.decision.test(DEC)).toBe(true);
    expect(() =>
      buildObservation({
        decisionId: DEC,
        attemptId: "att_000000000000000000000001",
        attempt: 1,
        at: T0,
        horizonMs: HORIZON,
        advice: { ...ASSIGNED, unassessed: [{ account: "/Users/me/.claude", reason: "x" }] },
        request: {},
      })
    ).toThrow();
  });

  test("a call that produced no recommendation is unknown, never a miss", () => {
    const o = observe(DEC, { kind: "unknown", reasons: [] }, T0);
    expect(o).toMatchObject({ outcome: "unknown", decision: null, staleness: "unknown" });
  });
});

describe("store", () => {
  test("stamps attempt numbers under the write lock and replays idempotently", () => {
    const store = newStore();
    const first = observe(DEC, STALE_ONLY, T0);
    expect(store.append(first)).toEqual({ status: "recorded", attempt: 1 });
    expect(store.append(first)).toEqual({ status: "duplicate", attempt: 1 });
    expect(store.append(observe(DEC, STALE_ONLY, T0 + 1000))).toEqual({
      status: "recorded",
      attempt: 2,
    });
    expect(store.all()).toHaveLength(2);
  });

  test("overlapping supervisors keep independent decisions and attempt counters", () => {
    const store = newStore();
    store.append(observe(DEC, STALE_ONLY, T0));
    store.append(observe(OTHER, STALE_ONLY, T0 + 1));
    store.append(observe(DEC, ASSIGNED, T0 + 2));
    store.append(observe(OTHER, STALE_ONLY, T0 + 3));
    const attempts = store.all().map((e) => (e.kind === "observation" ? e.attempt : 0));
    expect(attempts).toEqual([1, 1, 2, 2]);
  });

  test("refuses waits for an unknown decision, and appends past the bound", () => {
    const store = newStore(1);
    expect(store.append(wait("wait-begin", DEC, T0))).toEqual({
      status: "refused",
      reason: "unknown-decision",
    });
    store.append(observe(DEC, STALE_ONLY, T0));
    expect(store.append(observe(DEC, STALE_ONLY, T0 + 1))).toEqual({
      status: "refused",
      reason: "store-full",
    });
    expect(store.all()).toHaveLength(1);
  });

  test("shares a database file with the dispatch ledger without touching its history", () => {
    const db = new Database(":memory:");
    const ledger = new DispatchLedger(new SqliteLedgerStore(db), () => T0);
    ledger.recordDecision({
      decisionId: "led_1",
      mode: "manual",
      request: { taskRef: "mt#5644", kind: "implementation" },
      alternatives: [],
      recommended: null,
      chosen: { provider: "anthropic", model: "claude-sonnet-5-5" },
      overrideReasons: [],
      evidenceAt: null,
    });
    const store = new SqliteTelemetryStore(db);
    store.append(observe(DEC, ASSIGNED, T0));
    expect(ledger.records()).toHaveLength(1);
    expect(store.all()).toHaveLength(1);
  });

  test("a stored row from an unsupported schema is skipped, not repaired", () => {
    const db = new Database(":memory:");
    const store = new SqliteTelemetryStore(db);
    db.query("INSERT INTO decision_telemetry_event (key, body) VALUES (?, ?)").run(
      "old|1",
      JSON.stringify({ v: 0, kind: "observation", decisionId: DEC })
    );
    store.append(observe(DEC, ASSIGNED, T0));
    expect(store.all()).toHaveLength(1);
    expect(db.query("SELECT COUNT(*) AS n FROM decision_telemetry_event").get()).toEqual({ n: 2 });
  });
});

describe("opt-in", () => {
  const NO_DIR = "/nonexistent-minsky-telemetry-dir";
  test("is off by default, on with the env flag, and the env can force it off", async () => {
    expect(await isTelemetryEnabled({}, NO_DIR)).toBe(false);
    expect(await isTelemetryEnabled({ MINSKY_DECISION_TELEMETRY: "1" }, NO_DIR)).toBe(true);
    expect(await isTelemetryEnabled({ MINSKY_DECISION_TELEMETRY: "0" }, NO_DIR)).toBe(false);
  });
});

describe("report", () => {
  function run(events: TelemetryEvent[]) {
    const store = newStore();
    for (const e of events) store.append(e);
    return buildTelemetryReport(store.all());
  }

  test("one stale decision retried twice and resolved: elapsed gap, not blocked time", () => {
    const report = run([
      observe(DEC, STALE_ONLY, T0),
      observe(DEC, STALE_ONLY, T0 + 30_000),
      observe(DEC, ASSIGNED, T0 + 75_000),
    ]);
    expect(report).toMatchObject({
      decisions: 1,
      attempts: 3,
      decisionsWithRetries: 1,
      decisionsThatSawStale: 1,
      decisionsBlockedOnlyByStale: 1,
      staleResolved: 1,
      staleUnresolved: 0,
      retryToUsable: { count: 1, medianMs: 75_000, meaning: "elapsed-between-attempts" },
      declaredWaits: { begun: 0 },
    });
    expect(report.declaredWaits.declaredDuration.count).toBe(0);
  });

  test("mixed blockers are counted apart; fresh first answers saw no staleness", () => {
    const report = run([
      observe(DEC, STALE_ONLY, T0),
      observe(OTHER, CO_BLOCKED, T0),
      observe("dec_cccccccccccccccccccccccc", ASSIGNED, T0),
    ]);
    expect(report).toMatchObject({
      decisions: 3,
      decisionsThatSawStale: 2,
      decisionsBlockedOnlyByStale: 1,
      decisionsBlockedByStaleAndOther: 1,
      decisionsByFirstStaleness: { none: 1, "stale-only": 1, "co-blocked": 1 },
    });
  });

  test("unresolved decisions are censored; abandoned and declared waits are explicit", () => {
    const report = run([
      observe(DEC, STALE_ONLY, T0),
      observe(OTHER, STALE_ONLY, T0),
      wait("wait-begin", OTHER, T0 + 1_000),
      wait("wait-abandon", OTHER, T0 + 9_000),
      observe(FOURTH, STALE_ONLY, T0),
      wait("wait-begin", FOURTH, T0 + 1_000),
      wait("wait-end", FOURTH, T0 + 61_000),
    ]);
    // Unresolved is about the placement, not the wait: all three saw stale and none assigned.
    expect(report.staleUnresolved).toBe(3);
    expect(report.staleUnresolvedByDeclaredWait).toEqual({
      none: 1,
      open: 0,
      ended: 1,
      abandoned: 1,
    });
    expect(report.declaredWaits).toMatchObject({ begun: 2, ended: 1, abandoned: 1, open: 0 });
    expect(report.declaredWaits.declaredDuration).toMatchObject({ count: 1, medianMs: 60_000 });
  });

  test("unknown outcomes are reported as unknown and sensitivity uses stored ages only", () => {
    const report = run([
      observe(DEC, { kind: "rejected" }, T0),
      observe(OTHER, STALE_ONLY, T0, {}, [STALE_OPTION]),
    ]);
    expect(report.outcomes.unknown).toBe(1);
    const at300 = report.sensitivity.find((s) => s.horizonMs === 300_000);
    expect(at300).toEqual({ horizonMs: 300_000, staleAttemptsWithKnownAge: 1, wouldBeFresh: 0 });
    const at600 = report.sensitivity.find((s) => s.horizonMs === 600_000);
    expect(at600?.wouldBeFresh).toBe(1);
  });

  test("an empty store reports zeros", () => {
    expect(run([]).decisions).toBe(0);
  });
});

describe("join API", () => {
  test("exposes opaque id, times and sanitized advice, and joins by decision id", () => {
    const events = [observe(DEC, STALE_ONLY, T0), observe(DEC, ASSIGNED, T0 + 5_000)];
    const rows = decisionJoinRows(events);
    expect(rows).toEqual([
      {
        decisionId: DEC,
        firstAt: T0,
        lastAt: T0 + 5_000,
        attempts: 2,
        lastAdvice: {
          outcome: "recommendation",
          decision: "assign",
          assigned: { account: "claude", model: "sonnet" },
          reasons: ["fits"],
          staleness: "none",
          confidence: "high",
        },
        declaredWaitIds: [],
      },
    ]);
    const joined = joinByDecisionId(rows, [
      { decisionId: DEC, event: "ack" },
      { decisionId: OTHER, event: "launch" },
    ]);
    expect(joined[0]?.matches).toEqual([{ decisionId: DEC, event: "ack" }]);
    const [firstEvent] = events;
    if (firstEvent === undefined) throw new Error("fixture missing");
    expect(eventKey(firstEvent)).toBe(`obs|${DEC}|${firstEvent.attemptId}`);
  });
});

describe("per-option staleness (review: summary reasons are not enough)", () => {
  const classify = (decision: string, options: OptionView[]) =>
    observe(
      DEC,
      { ...STALE_ONLY, decision: { kind: decision }, reasons: ["fits"] },
      T0,
      {},
      options
    );

  test("a fresh winner with a stale alternative is incidental, not none", () => {
    const o = classify("assign", [FRESH_OPTION, STALE_OPTION]);
    expect(o).toMatchObject({ staleness: "incidental", staleOptions: 1, optionsConsidered: 2 });
  });

  test("missing demand on one option does not hide an option blocked only by staleness", () => {
    const o = classify("needs-evidence", [NO_DEMAND_OPTION, STALE_OPTION]);
    expect(o).toMatchObject({ staleness: "stale-only", staleOptions: 2, staleOnlyOptions: 1 });
  });

  test("when every stale option has another blocker the attempt is co-blocked", () => {
    const o = classify("needs-evidence", [NO_DEMAND_OPTION, FRESH_OPTION]);
    expect(o).toMatchObject({ staleness: "co-blocked", staleOnlyOptions: 0 });
  });

  test("stale age comes from the stale windows, not the top option or the freshest evidence", () => {
    expect(projectOptions([FRESH_OPTION, STALE_OPTION], T0).staleMaxAgeMs).toBe(400_000);
    expect(projectOptions([FRESH_OPTION], T0)).toMatchObject({ stale: 0, staleMaxAgeMs: null });
    const unknownAge: OptionView = {
      reasons: ["evidence-stale"],
      windows: [{ reasons: ["evidence-stale"], evidence: { observedAt: null } }],
    };
    expect(projectOptions([STALE_OPTION, unknownAge], T0).staleMaxAgeMs).toBeNull();
  });

  test("sensitivity uses the stale windows' age even when the winner is fresh", () => {
    const store = newStore();
    store.append(classify("assign", [FRESH_OPTION, STALE_OPTION]));
    const report = buildTelemetryReport(store.all());
    expect(report.sensitivity.find((s) => s.horizonMs === 300_000)?.wouldBeFresh).toBe(0);
    expect(report.sensitivity.find((s) => s.horizonMs === 600_000)?.wouldBeFresh).toBe(1);
  });
});

describe("store guards (review)", () => {
  test("validates at the append boundary, so unissued ids never reach disk", () => {
    const store = newStore();
    const bad = { ...observe(DEC, ASSIGNED, T0), decisionId: "dec_acct-user-example" };
    expect(() => store.append(bad)).toThrow();
    expect(store.all()).toHaveLength(0);
  });

  test("a continuation of a decision that was never recorded is refused", () => {
    const store = newStore();
    expect(store.append(observe(DEC, ASSIGNED, T0), { continues: true })).toEqual({
      status: "refused",
      reason: "unknown-decision",
    });
    expect(store.append(observe(DEC, ASSIGNED, T0))).toMatchObject({ status: "recorded" });
    expect(store.append(observe(DEC, ASSIGNED, T0 + 1), { continues: true })).toMatchObject({
      status: "recorded",
      attempt: 2,
    });
  });

  test("the attempt limit is explicit and every acknowledged attempt stays reportable", () => {
    const store = new SqliteTelemetryStore(new Database(":memory:"), 100, 2);
    const results = [0, 1, 2].map((i) => store.append(observe(DEC, ASSIGNED, T0 + i)));
    expect(results.map((r) => r.status)).toEqual(["recorded", "recorded", "refused"]);
    expect(results[2]).toEqual({ status: "refused", reason: "attempt-limit" });
    expect(buildTelemetryReport(store.all()).attempts).toBe(2);
  });

  test("wait transitions are validated: no orphan end, no second terminal, no end before begin", () => {
    const store = newStore();
    store.append(observe(DEC, STALE_ONLY, T0));
    const refusal = { status: "refused", reason: "invalid-wait-transition" } as const;
    expect(store.append(wait("wait-end", DEC, T0 + 10))).toEqual(refusal);
    expect(store.append(wait("wait-begin", DEC, T0 + 100))).toMatchObject({ status: "recorded" });
    expect(store.append(wait("wait-end", DEC, T0 + 50))).toEqual(refusal);
    expect(store.append(wait("wait-end", DEC, T0 + 200))).toMatchObject({ status: "recorded" });
    expect(store.append(wait("wait-abandon", DEC, T0 + 300))).toEqual(refusal);
  });

  test("the report ignores orphan or contradictory wait events already on disk", () => {
    const report = buildTelemetryReport([
      observe(DEC, STALE_ONLY, T0, {}, [STALE_OPTION]),
      wait("wait-end", DEC, T0 + 10),
      wait("wait-abandon", DEC, T0 + 20),
    ]);
    expect(report.declaredWaits).toMatchObject({ begun: 0, ended: 0, abandoned: 0, open: 0 });
    expect(report.staleUnresolved).toBe(1);
    expect(report.staleUnresolvedByDeclaredWait.none).toBe(1);
  });
});
