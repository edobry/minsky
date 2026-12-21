/**
 * Delegation offer tests (mt#5592). Pure: time, storage and the recommendation are all synthetic.
 */
import { describe, expect, test } from "bun:test";
import {
  buildOffer,
  compareToManual,
  planDelivery,
  renderOffer,
  trackAdoption,
  type CaptureView,
  type OfferEvent,
} from "./delegation-offer";
import type { WorkerIntervalRecord } from "./worker-intervals";
import type { WaitEvent } from "./decision-telemetry";

const DEC = "dec_0123456789abcdef01234567";
const T0 = Date.UTC(2026, 11, 21, 12, 0, 0);
const MIN = 60_000;
const EXPIRES = "evidence-expires";
const WAIT_ID = "wait_000000000000000000000001";

const assign = (model = "opus", extra: Record<string, unknown> = {}) => ({
  kind: "recommendation" as const,
  summary: "Assign claude/opus: fits all allowances.",
  decision: { kind: "assign" as const, account: "claude", model },
  confidence: "high",
  reasons: ["fits", "preferred"],
  nextCheck: { at: T0 + 5 * MIN, reason: EXPIRES },
  binding: { allowance: { scope: "all", durationMinutes: 300 } },
  ...extra,
});
const tracked: CaptureView = { capture: "pending", decisionId: DEC, attemptId: "att_x" };

describe("buildOffer", () => {
  test("assign yields an adopt path through the interval wrapper with the minted decision id", () => {
    const o = buildOffer({ advice: assign(), capture: tracked, kind: "implementation", size: "m" });
    expect(o.decisionId).toBe(DEC);
    expect(o.tracking).toBe("tracked");
    expect(o.assignment).toEqual({ account: "claude", provider: "anthropic", model: "opus" });
    expect(o.adopt?.command).toBe(
      `MINSKY_WORKER_INTERVALS=1 bun scripts/run-worker-interval.ts --provider anthropic --model claude-opus --kind implementation --size m --decision-id ${DEC} -- <worker command>`
    );
    expect(o.override?.command).toContain(`--decision-id ${DEC}`);
    expect(o.fallback).toContain("without the wrapper");
  });

  test("labels the caller has not stated stay placeholders, never guessed", () => {
    const o = buildOffer({ advice: assign(), capture: tracked });
    expect(o.adopt?.command).toContain("--kind <kind> --size <size>");
    expect(o.adopt?.missing).toEqual(["kind", "size"]);
  });

  test("a codex slug passes through as the recordable model label", () => {
    const o = buildOffer({
      advice: {
        ...assign("gpt-5.1-codex"),
        decision: { kind: "assign", account: "codex", model: "gpt-5.1-codex" },
      },
      capture: tracked,
      kind: "review",
      size: "s",
    });
    expect(o.adopt?.command).toContain("--provider openai --model gpt-5.1-codex");
  });

  test("untracked capture states give no decision id and say so, without inventing one", () => {
    for (const capture of ["disabled", "diagnostic", "failed", "invalid-decision-id"] as const) {
      const o = buildOffer({ advice: assign(), capture: { capture }, kind: "review", size: "s" });
      expect(o.decisionId).toBeNull();
      expect(o.tracking).toBe(capture);
      expect(o.adopt?.command).not.toContain("--decision-id");
      expect(o.adopt?.joinable).toBe(false);
    }
    expect(buildOffer({ advice: assign(), capture: undefined }).tracking).toBe("absent");
  });

  test("a pinned decision keeps the fixed experiment: no override path is offered", () => {
    const o = buildOffer({ advice: assign(), capture: tracked, pinned: true });
    expect(o.pinned).toBe(true);
    expect(o.override).toBeNull();
    expect(o.fallback).toContain("new decision");
  });

  test("wait, needs-evidence, none and unknown never produce a launch path", () => {
    const cases = [
      {
        kind: "recommendation",
        decision: { kind: "wait", waitUntil: T0 + MIN },
        reasons: ["all-exceed"],
        summary: "wait",
      },
      {
        kind: "recommendation",
        decision: { kind: "needs-evidence" },
        reasons: ["evidence-stale"],
        summary: "x",
      },
      {
        kind: "recommendation",
        decision: { kind: "none" },
        reasons: ["no-eligible-assignment"],
        summary: "x",
      },
      { kind: "unknown", reason: "pinned-account-unavailable", explanation: "z" },
    ];
    for (const advice of cases) {
      const o = buildOffer({ advice, capture: tracked });
      expect(o.adopt).toBeNull();
      expect(o.override).toBeNull();
      expect(o.fallback.length).toBeGreaterThan(0);
    }
  });

  test("an untrusted answer carries no recommendation and no tracking id", () => {
    const o = buildOffer({
      advice: { kind: "unknown", reason: "untrusted-caller", explanation: "e" },
      capture: undefined,
    });
    expect(o.recommendation).toBe("unavailable");
    expect(o.decisionId).toBeNull();
  });

  test("a model label the worker ledger would reject disables the launch path explicitly", () => {
    const o = buildOffer({
      advice: assign("Weird Model!"),
      capture: tracked,
      kind: "review",
      size: "s",
    });
    expect(o.adopt).toBeNull();
    expect(o.launchBlocked).toBe("model-label-not-recordable");
  });

  test("the reason is bounded and carries no free text beyond the summary", () => {
    const o = buildOffer({
      advice: assign("opus", { summary: "x".repeat(2000) }),
      capture: tracked,
    });
    expect(o.reason.length).toBeLessThanOrEqual(240);
  });

  test("renderOffer is compact", () => {
    const text = renderOffer(
      buildOffer({ advice: assign(), capture: tracked, kind: "review", size: "s" })
    );
    expect(text.split("\n").length).toBeLessThanOrEqual(8);
    expect(text).toContain("adopt:");
    expect(text).toContain("override:");
  });
});

const factsOf = (o = buildOffer({ advice: assign(), capture: tracked })) => o.facts;

describe("planDelivery", () => {
  test("first delivery to a supervisor is delivered with no change list", () => {
    const o = buildOffer({ advice: assign(), capture: tracked });
    const p = planDelivery([], o, "sup-a");
    expect(p).toEqual({ deliver: true, changed: null, reason: "first" });
  });

  test("an identical notice to the same supervisor is suppressed", () => {
    const o = buildOffer({ advice: assign(), capture: tracked });
    const events: OfferEvent[] = [
      {
        type: "delivered",
        decisionId: DEC,
        supervisor: "sup-a",
        key: o.noticeKey,
        at: T0,
        facts: o.facts,
      },
    ];
    expect(planDelivery(events, o, "sup-a")).toEqual({
      deliver: false,
      changed: null,
      reason: "identical",
    });
  });

  test("evidence timing alone does not change the notice key", () => {
    const a = buildOffer({
      advice: assign("opus", { nextCheck: { at: T0, reason: EXPIRES } }),
      capture: tracked,
    });
    const b = buildOffer({
      advice: assign("opus", { nextCheck: { at: T0 + 99, reason: EXPIRES } }),
      capture: tracked,
    });
    expect(a.noticeKey).toBe(b.noticeKey);
  });

  test("a changed constraint before retry is delivered with the changed fields named", () => {
    const first = buildOffer({ advice: assign(), capture: tracked });
    const events: OfferEvent[] = [
      {
        type: "delivered",
        decisionId: DEC,
        supervisor: "sup-a",
        key: first.noticeKey,
        at: T0,
        facts: first.facts,
      },
    ];
    const retry = buildOffer({
      advice: {
        kind: "recommendation",
        summary: "wait",
        decision: { kind: "wait", waitUntil: T0 + 30 * MIN },
        reasons: ["all-exceed"],
        nextCheck: { at: T0 + 30 * MIN, reason: "window-renews" },
        binding: { allowance: { scope: "all", durationMinutes: 300 } },
      },
      capture: tracked,
    });
    const p = planDelivery(events, retry, "sup-a");
    expect(p.deliver).toBe(true);
    expect(p.reason).toBe("changed");
    expect(p.changed).toEqual(["recommendation", "account", "model", "reasons", "nextCheckReason"]);
  });

  test("two supervisors each get one notice; a late supervisor learns what changed since the first", () => {
    const first = buildOffer({ advice: assign(), capture: tracked });
    const second = buildOffer({ advice: assign("sonnet"), capture: tracked });
    const events: OfferEvent[] = [
      {
        type: "delivered",
        decisionId: DEC,
        supervisor: "sup-a",
        key: first.noticeKey,
        at: T0,
        facts: first.facts,
      },
    ];
    // sup-b has seen nothing: delivered, with the diff against what sup-a was told.
    const b = planDelivery(events, second, "sup-b");
    expect(b).toEqual({ deliver: true, changed: ["model"], reason: "changed" });
    events.push({
      type: "delivered",
      decisionId: DEC,
      supervisor: "sup-b",
      key: second.noticeKey,
      at: T0 + MIN,
      facts: second.facts,
    });
    // Repeats by either supervisor of the same notice: sup-b suppressed, sup-a still owed the change.
    expect(planDelivery(events, second, "sup-b").deliver).toBe(false);
    expect(planDelivery(events, second, "sup-a")).toEqual({
      deliver: true,
      changed: ["model"],
      reason: "changed",
    });
  });

  test("a different decision id never suppresses", () => {
    const o = buildOffer({ advice: assign(), capture: tracked });
    const events: OfferEvent[] = [
      {
        type: "delivered",
        decisionId: "dec_ffffffffffffffffffffffff",
        supervisor: "sup-a",
        key: o.noticeKey,
        at: T0,
        facts: factsOf(o),
      },
    ];
    expect(planDelivery(events, o, "sup-a").deliver).toBe(true);
  });

  test("an untracked offer is always delivered: it has no record to compare against", () => {
    const o = buildOffer({ advice: assign(), capture: { capture: "disabled" } });
    expect(planDelivery([], o, "sup-a")).toEqual({
      deliver: true,
      changed: null,
      reason: "untracked",
    });
  });
});

const rec = (over: Partial<WorkerIntervalRecord>): WorkerIntervalRecord => ({
  intervalId: "i1",
  decisionId: DEC,
  provider: "anthropic",
  model: "claude-opus",
  kind: "review",
  size: "s",
  status: "complete",
  startedAt: T0 + 6 * MIN,
  endedAt: T0 + 36 * MIN,
  outcome: "exited-zero",
  subscriptionAtStart: null,
  subscriptionAtEnd: null,
  attestation: null,
  inconsistent: false,
  ...over,
});
const delivered = (
  sup: string,
  at: number,
  o = buildOffer({ advice: assign(), capture: tracked })
): OfferEvent => ({
  type: "delivered",
  decisionId: DEC,
  supervisor: sup,
  key: o.noticeKey,
  at,
  facts: o.facts,
});
const acked = (sup: string, at: number, choice: "adopt" | "override", key: string): OfferEvent => ({
  type: "acknowledged",
  decisionId: DEC,
  supervisor: sup,
  key,
  at,
  choice,
});

describe("trackAdoption", () => {
  const key = buildOffer({ advice: assign(), capture: tracked }).noticeKey;
  const waits = (...w: [WaitEvent["kind"], string, number][]): WaitEvent[] =>
    w.map(
      ([kind, id, at]) => ({ v: 1, kind, decisionId: DEC, waitId: id, at }) as unknown as WaitEvent
    );

  test("distinguishes requested, delivered, acknowledged, started and completed", () => {
    const t = trackAdoption({
      decisionId: DEC,
      requestedAt: T0,
      offers: [delivered("sup-a", T0 + MIN), acked("sup-a", T0 + 2 * MIN, "adopt", key)],
      intervals: [rec({})],
      waits: [],
    });
    expect(t.stages).toEqual({
      requested: { state: "observed", at: T0 },
      delivered: { supervisors: 1, firstAt: T0 + MIN },
      acknowledged: { choice: "adopt", at: T0 + 2 * MIN, current: true },
      launchFailed: 0,
      started: { count: 1, firstAt: T0 + 6 * MIN },
      completed: { count: 1, succeeded: 1, lastAt: T0 + 36 * MIN },
    });
    expect(t.flags).toEqual([]);
  });

  test("a failed launch is tracked apart from acknowledgment and from a start", () => {
    const t = trackAdoption({
      decisionId: DEC,
      requestedAt: T0,
      offers: [delivered("sup-a", T0 + MIN), acked("sup-a", T0 + 2 * MIN, "adopt", key)],
      intervals: [rec({ status: "spawn-failed", endedAt: null, outcome: null })],
      waits: [],
    });
    expect(t.stages.acknowledged.choice).toBe("adopt");
    expect(t.stages.launchFailed).toBe(1);
    expect(t.stages.started.count).toBe(0);
    expect(t.stages.completed.count).toBe(0);
  });

  test("incomplete runs are started but not completed", () => {
    const t = trackAdoption({
      decisionId: DEC,
      requestedAt: T0,
      offers: [delivered("a", T0)],
      intervals: [rec({ status: "incomplete", endedAt: null, outcome: null })],
      waits: [],
    });
    expect(t.stages.started.count).toBe(1);
    expect(t.stages.completed).toEqual({ count: 0, succeeded: 0, lastAt: null });
  });

  test("absent evidence is reported as unobserved, never as not-happened", () => {
    const t = trackAdoption({
      decisionId: DEC,
      requestedAt: null,
      offers: [],
      intervals: [],
      waits: [],
    });
    expect(t.stages.requested).toEqual({ state: "unobserved", at: null });
    expect(t.stages.delivered).toEqual({ supervisors: 0, firstAt: null });
    expect(t.stages.acknowledged).toEqual({ choice: null, at: null, current: false });
  });

  test("a start with no acknowledgment, a model that differs from an adopt, and inconsistent rows are flagged", () => {
    const t = trackAdoption({
      decisionId: DEC,
      requestedAt: T0,
      offers: [delivered("a", T0), acked("a", T0 + MIN, "adopt", key)],
      intervals: [rec({ model: "claude-sonnet" }), rec({ intervalId: "i2", inconsistent: true })],
      waits: [],
    });
    expect(t.flags).toEqual([
      "adopted-model-differs",
      "inconsistent-interval-record",
      "multiple-intervals",
    ]);
    const u = trackAdoption({
      decisionId: DEC,
      requestedAt: T0,
      offers: [delivered("a", T0)],
      intervals: [rec({})],
      waits: [],
    });
    expect(u.flags).toEqual(["started-without-acknowledgment"]);
  });

  test("an acknowledgment of an older notice is stale once the notice changed", () => {
    const changed = buildOffer({ advice: assign("sonnet"), capture: tracked });
    const t = trackAdoption({
      decisionId: DEC,
      requestedAt: T0,
      offers: [
        delivered("a", T0),
        acked("a", T0 + MIN, "adopt", key),
        delivered("a", T0 + 2 * MIN, changed),
      ],
      intervals: [],
      waits: [],
    });
    expect(t.stages.acknowledged.current).toBe(false);
    expect(t.flags).toContain("acknowledgment-predates-changed-notice");
  });

  test("a delivery with no recommendation record is flagged as unconfirmed capture", () => {
    const t = trackAdoption({
      decisionId: DEC,
      requestedAt: null,
      offers: [delivered("a", T0)],
      intervals: [],
      waits: [],
    });
    expect(t.flags).toEqual(["capture-not-confirmed"]);
  });

  test("events for another decision are ignored", () => {
    const t = trackAdoption({
      decisionId: "dec_ffffffffffffffffffffffff",
      requestedAt: T0,
      offers: [delivered("a", T0)],
      intervals: [rec({})],
      waits: [],
    });
    expect(t.stages.delivered.supervisors).toBe(0);
    expect(t.stages.started.count).toBe(0);
  });

  test("elapsed time separates declared waits from unobserved gaps", () => {
    const t = trackAdoption({
      decisionId: DEC,
      requestedAt: T0,
      offers: [delivered("a", T0 + MIN)],
      intervals: [rec({ startedAt: T0 + 10 * MIN, endedAt: T0 + 20 * MIN })],
      waits: waits(["wait-begin", WAIT_ID, T0 + 2 * MIN], ["wait-end", WAIT_ID, T0 + 6 * MIN]),
    });
    expect(t.timing).toEqual({
      requestToStartMs: 10 * MIN,
      declaredWaitMs: 4 * MIN,
      unobservedMs: 6 * MIN,
      openWaits: 0,
    });
  });

  test("an open declared wait is not counted as time and is surfaced", () => {
    const t = trackAdoption({
      decisionId: DEC,
      requestedAt: T0,
      offers: [],
      intervals: [rec({ startedAt: T0 + 10 * MIN })],
      waits: waits(["wait-begin", WAIT_ID, T0 + 2 * MIN]),
    });
    expect(t.timing?.declaredWaitMs).toBe(0);
    expect(t.timing?.openWaits).toBe(1);
    expect(t.timing?.unobservedMs).toBe(10 * MIN);
  });

  test("timing is null when the request or the start is unobserved", () => {
    expect(
      trackAdoption({
        decisionId: DEC,
        requestedAt: null,
        offers: [],
        intervals: [rec({})],
        waits: [],
      }).timing
    ).toBeNull();
    expect(
      trackAdoption({ decisionId: DEC, requestedAt: T0, offers: [], intervals: [], waits: [] })
        .timing
    ).toBeNull();
  });
});

describe("compareToManual (synthetic December-style trial)", () => {
  test("reports measured and supplied figures side by side with no verdict", () => {
    const t = trackAdoption({
      decisionId: DEC,
      requestedAt: T0,
      offers: [
        delivered("a", T0 + MIN),
        acked(
          "a",
          T0 + 2 * MIN,
          "adopt",
          buildOffer({ advice: assign(), capture: tracked }).noticeKey
        ),
      ],
      intervals: [rec({ startedAt: T0 + 4 * MIN })],
      waits: [],
    });
    const c = compareToManual(t, { handoffs: 5, requestToStartMs: 25 * MIN });
    expect(c.offered).toEqual({ supervisorActions: 3, requestToStartMs: 4 * MIN });
    expect(c.manual).toEqual({ supervisorActions: 5, requestToStartMs: 25 * MIN });
    expect(c.delta).toEqual({ supervisorActions: -2, requestToStartMs: -21 * MIN });
    expect(Object.keys(c)).toEqual(["offered", "manual", "delta", "limits"]);
  });

  test("an unobserved start leaves the time comparison null instead of zero", () => {
    const t = trackAdoption({
      decisionId: DEC,
      requestedAt: T0,
      offers: [],
      intervals: [],
      waits: [],
    });
    const c = compareToManual(t, { handoffs: 5, requestToStartMs: 25 * MIN });
    expect(c.offered.requestToStartMs).toBeNull();
    expect(c.delta.requestToStartMs).toBeNull();
  });
});
