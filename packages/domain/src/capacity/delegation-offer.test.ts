/**
 * Delegation offer tests (mt#5592). Pure: time, storage and the recommendation are all synthetic.
 */
import { describe, expect, test } from "bun:test";
import {
  buildOffer,
  compareToManual,
  planAcknowledgment,
  planDelivery,
  renderOffer,
  trackAdoption,
  type CaptureView,
  type OfferEvent,
} from "./delegation-offer";
import { ledgerFromBodies, type WorkerIntervalRecord } from "./worker-intervals";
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

const CHOICE_NOT_OFFERED = "choice-not-offered";
const DIFFERS_FLAG = "adopted-model-differs";
const UNACKED_FLAG = "started-without-acknowledgment";
const AMBIGUOUS_FLAG = "ambiguous-acknowledgment";
const PREDATES_FLAG = "acknowledgment-predates-changed-notice";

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
        choices: o.choices,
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
        choices: first.choices,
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
        choices: first.choices,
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
      choices: second.choices,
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
        choices: o.choices,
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
  choices: o.choices,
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
    expect(t.flags).toEqual([DIFFERS_FLAG, "inconsistent-interval-record", "multiple-intervals"]);
    const u = trackAdoption({
      decisionId: DEC,
      requestedAt: T0,
      offers: [delivered("a", T0)],
      intervals: [rec({})],
      waits: [],
    });
    expect(u.flags).toEqual([UNACKED_FLAG]);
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
    expect(t.flags).toContain(PREDATES_FLAG);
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

const BINDING = { allowance: { scope: "all", durationMinutes: 300 } };
const bound = (headroomPercent: number, high: number) => ({
  binding: { ...BINDING, headroomPercent, projectedPercent: { low: high - 5, high } },
});
const keyOf = (input: Parameters<typeof buildOffer>[0]) => buildOffer(input).noticeKey;
const PIN = { account: "claude", model: "sonnet" };

describe("constraints that change a notice (review regressions)", () => {
  test("a changed kind or size changes the key although the recommendation is identical", () => {
    const base = { advice: assign(), capture: tracked, kind: "review", size: "s" };
    expect(keyOf({ ...base, size: "m" })).not.toBe(keyOf(base));
    expect(keyOf({ ...base, kind: "audit" })).not.toBe(keyOf(base));
    expect(keyOf({ ...base })).toBe(keyOf(base));
  });

  test("a changed pin, demand or other request constraint changes the key", () => {
    const request = { pin: PIN, demand: { "all/300": 5 } };
    const base = { advice: assign(), capture: tracked, request };
    const withRequest = (r: Record<string, unknown>) => keyOf({ ...base, request: r });
    expect(withRequest({ ...request, pin: { ...PIN, model: "fable" } })).not.toBe(keyOf(base));
    expect(withRequest({ ...request, demand: { "all/300": 6 } })).not.toBe(keyOf(base));
    expect(withRequest({ ...request, workers: 3 })).not.toBe(keyOf(base));
    expect(withRequest({ ...request, difficulty: "hard" })).not.toBe(keyOf(base));
    // Negative control: the same constraints in another key order are the same notice.
    expect(
      withRequest({ demand: { "all/300": 5 }, pin: { model: "sonnet", account: "claude" } })
    ).toBe(keyOf(base));
    // Retry bookkeeping is not a constraint.
    expect(withRequest({ ...request, decisionId: DEC, intent: "decide" })).toBe(keyOf(base));
  });

  test("a same-category answer with moved headroom or projected use is a changed notice", () => {
    const at = (h: number, p: number) => ({
      advice: assign("opus", bound(h, p)),
      capture: tracked,
    });
    expect(keyOf(at(60, 20))).not.toBe(keyOf(at(40, 20)));
    expect(keyOf(at(60, 20))).not.toBe(keyOf(at(60, 45)));
    // Negative control: movement inside one 5-point bucket is not.
    expect(keyOf(at(60, 20))).toBe(keyOf(at(61, 21)));
  });

  test("the detailed and concise shapes of one answer carry the same facts", () => {
    const concise = assign("opus", bound(60, 20));
    const detailed = {
      ...concise,
      binding: undefined,
      options: [{ binding: bound(60, 20).binding }],
    };
    expect(keyOf({ advice: detailed, capture: tracked })).toBe(
      keyOf({ advice: concise, capture: tracked })
    );
    const moved = { ...detailed, options: [{ binding: bound(30, 20).binding }] };
    expect(keyOf({ advice: moved, capture: tracked })).not.toBe(
      keyOf({ advice: detailed, capture: tracked })
    );
  });

  test("a reset that decided the order is stored under its own code", () => {
    const advice = assign("fable", { reasons: ["fits-tight", "reset-backed"] });
    expect(buildOffer({ advice, capture: tracked }).facts.reasons).toEqual([
      "fits-tight",
      "reset-backed",
    ]);
  });

  test("a reason code that is not in the closed list is stored as other, never raw", () => {
    const o = buildOffer({
      advice: assign("opus", { reasons: ["fits", "rm -rf /tmp/x"] }),
      capture: tracked,
    });
    expect(o.facts.reasons).toEqual(["fits", "other"]);
  });
});

describe("pins and choices are protected in every state (review regressions)", () => {
  const states = [
    { kind: "unknown", reason: "pinned-account-unavailable", explanation: "z" },
    {
      kind: "recommendation",
      decision: { kind: "wait", waitUntil: T0 },
      reasons: ["all-exceed"],
      summary: "w",
    },
    {
      kind: "recommendation",
      decision: { kind: "needs-evidence" },
      reasons: ["evidence-stale"],
      summary: "n",
    },
    {
      kind: "recommendation",
      decision: { kind: "none" },
      reasons: ["pin-ineligible"],
      summary: "x",
    },
  ];
  test("a pinned request never gets advice to choose another worker, in any non-assign state", () => {
    for (const advice of states) {
      const o = buildOffer({ advice, capture: tracked, request: { pin: PIN } });
      expect(o.pinned).toBe(true);
      expect(o.fallback).toContain("Pinned");
      expect(o.fallback).not.toContain("choose the worker yourself");
    }
    // Negative control: an unpinned unavailable answer may say so.
    const free = buildOffer({ advice: states[0] as object, capture: tracked });
    expect(free.fallback).toContain("choose the worker yourself");
  });

  test("the offered choices follow the launch paths actually printed", () => {
    expect(buildOffer({ advice: assign(), capture: tracked }).choices).toEqual([
      "adopt",
      "override",
    ]);
    const pinned = buildOffer({ advice: assign(), capture: tracked, request: { pin: PIN } });
    expect(pinned.choices).toEqual(["adopt"]);
    for (const advice of states)
      expect(buildOffer({ advice, capture: tracked }).choices).toEqual([]);
  });

  test("an unmapped account or a model label the wrapper would reject offers no launch", () => {
    const codex = (model: string) => ({
      ...assign(model),
      decision: { kind: "assign", account: "codex", model },
    });
    expect(buildOffer({ advice: codex("GPT 6!"), capture: tracked }).launchBlocked).toBe(
      "model-label-not-recordable"
    );
    const other = {
      ...assign(),
      decision: { kind: "assign", account: "someone-else", model: "opus" },
    };
    const blocked = buildOffer({ advice: other, capture: tracked });
    expect(blocked.launchBlocked).toBe("account-unmapped");
    expect(blocked.choices).toEqual([]);
    // Negative control: a catalog slug the ledger accepts is offered as is.
    expect(
      buildOffer({ advice: codex("gpt-6.3-astra"), capture: tracked }).adopt?.command
    ).toContain("--model gpt-6.3-astra");
  });

  test("an acknowledgment must be a choice the delivered notice offered", () => {
    const wait = buildOffer({ advice: states[1] as object, capture: tracked });
    const pinned = buildOffer({ advice: assign(), capture: tracked, request: { pin: PIN } });
    const open = buildOffer({ advice: assign(), capture: tracked });
    const ack = (events: OfferEvent[], choice: "adopt" | "override") =>
      planAcknowledgment(events, { decisionId: DEC, supervisor: "a", choice, at: T0 + MIN });
    expect(ack([], "adopt")).toBe("no-delivered-notice-for-this-supervisor");
    expect(ack([delivered("a", T0, wait)], "adopt")).toBe(CHOICE_NOT_OFFERED);
    expect(ack([delivered("a", T0, pinned)], "override")).toBe(CHOICE_NOT_OFFERED);
    expect(ack([delivered("a", T0, pinned)], "adopt")).toMatchObject({
      type: "acknowledged",
      key: pinned.noticeKey,
    });
    expect(ack([delivered("a", T0, open)], "override")).toMatchObject({ choice: "override" });
    // The check reads the LATEST notice: a choice a newer notice withdrew is refused.
    expect(ack([delivered("a", T0, open), delivered("a", T0 + 1, wait)], "adopt")).toBe(
      CHOICE_NOT_OFFERED
    );
  });
});

describe("trackAdoption evidence joins (review regressions)", () => {
  const offerA = buildOffer({ advice: assign("opus"), capture: tracked });
  const offerB = buildOffer({ advice: assign("sonnet"), capture: tracked });
  const base = { decisionId: DEC, requestedAt: T0, waits: [] as WaitEvent[] };

  test("another supervisor's newer notice does not make this supervisor's answer stale", () => {
    const t = trackAdoption({
      ...base,
      intervals: [],
      offers: [
        delivered("a", T0, offerA),
        delivered("b", T0 + MIN, offerB),
        acked("a", T0 + 2 * MIN, "adopt", offerA.noticeKey),
      ],
    });
    expect(t.stages.acknowledged.current).toBe(true);
    expect(t.flags).not.toContain(PREDATES_FLAG);
    // Negative control: a newer notice to the SAME supervisor does.
    const stale = trackAdoption({
      ...base,
      intervals: [],
      offers: [
        delivered("a", T0, offerA),
        acked("a", T0 + MIN, "adopt", offerA.noticeKey),
        delivered("a", T0 + 2 * MIN, offerB),
      ],
    });
    expect(stale.stages.acknowledged.current).toBe(false);
    expect(stale.flags).toContain(PREDATES_FLAG);
  });

  test("an earlier override run is not judged against a later adopt acknowledgment", () => {
    const t = trackAdoption({
      ...base,
      offers: [
        delivered("a", T0, offerA),
        acked("a", T0 + MIN, "override", offerA.noticeKey),
        acked("a", T0 + 3 * MIN, "adopt", offerA.noticeKey),
      ],
      intervals: [
        rec({ intervalId: "i1", model: "claude-sonnet", startedAt: T0 + 2 * MIN }),
        rec({ intervalId: "i2", model: "claude-opus", startedAt: T0 + 4 * MIN }),
      ],
    });
    expect(t.flags).toEqual(["multiple-intervals"]);
    // Negative control: an adopted run that really used another model is flagged.
    const wrong = trackAdoption({
      ...base,
      offers: [delivered("a", T0, offerA), acked("a", T0 + MIN, "adopt", offerA.noticeKey)],
      intervals: [rec({ model: "claude-sonnet", startedAt: T0 + 2 * MIN })],
    });
    expect(wrong.flags).toEqual([DIFFERS_FLAG]);
  });

  test("a run started before any acknowledgment, or amid disagreeing ones, is not attributed", () => {
    const early = trackAdoption({
      ...base,
      offers: [delivered("a", T0, offerA), acked("a", T0 + 9 * MIN, "adopt", offerA.noticeKey)],
      intervals: [rec({ startedAt: T0 + MIN })],
    });
    expect(early.flags).toEqual([UNACKED_FLAG]);
    const split = trackAdoption({
      ...base,
      offers: [
        delivered("a", T0, offerA),
        delivered("b", T0, offerA),
        acked("a", T0 + MIN, "adopt", offerA.noticeKey),
        acked("b", T0 + MIN, "override", offerA.noticeKey),
      ],
      intervals: [rec({ model: "claude-sonnet", startedAt: T0 + 2 * MIN })],
    });
    expect(split.flags).toEqual([AMBIGUOUS_FLAG]);
  });

  test("two supervisors adopting different assignments make a run matching one of them ambiguous", () => {
    const both = (b: typeof offerA) => [
      delivered("a", T0, offerA),
      delivered("b", T0, b),
      acked("a", T0 + MIN, "adopt", offerA.noticeKey),
      acked("b", T0 + MIN, "adopt", b.noticeKey),
    ];
    const run = [rec({ model: "claude-sonnet", startedAt: T0 + 2 * MIN })];
    const split = trackAdoption({ ...base, offers: both(offerB), intervals: run });
    expect(split.flags).toEqual([AMBIGUOUS_FLAG]);
    // Negative control: both adopting the SAME assignment is not ambiguous, and a run that
    // matches it carries no flag.
    const same = trackAdoption({
      ...base,
      offers: both(offerA),
      intervals: [rec({ model: "claude-opus", startedAt: T0 + 2 * MIN })],
    });
    expect(same.flags).toEqual([]);
    // Negative control: a run that started before the second adoption is judged against the
    // first supervisor's choice alone.
    const early = trackAdoption({
      ...base,
      offers: [
        delivered("a", T0, offerA),
        delivered("b", T0, offerB),
        acked("a", T0 + MIN, "adopt", offerA.noticeKey),
        acked("b", T0 + 5 * MIN, "adopt", offerB.noticeKey),
      ],
      intervals: [rec({ model: "claude-opus", startedAt: T0 + 2 * MIN })],
    });
    expect(early.flags).toEqual([]);
  });

  describe("acknowledgment currency at the time of each run", () => {
    const opus = rec({ model: "claude-opus", startedAt: T0 + 3 * MIN });
    const sonnet = (at: number) => rec({ model: "claude-sonnet", startedAt: at });
    const changed = [
      delivered("a", T0, offerA),
      acked("a", T0 + MIN, "adopt", offerA.noticeKey),
      delivered("a", T0 + 2 * MIN, offerB),
    ];

    test("a run after a changed notice is not judged against the superseded acknowledgment", () => {
      const t = trackAdoption({ ...base, offers: changed, intervals: [sonnet(T0 + 3 * MIN)] });
      expect(t.flags).toContain(UNACKED_FLAG);
      expect(t.flags).not.toContain(DIFFERS_FLAG);
      // Negative control: a run BEFORE the change is judged against that acknowledgment.
      const before = trackAdoption({ ...base, offers: changed, intervals: [sonnet(T0 + 90_000)] });
      expect(before.flags).toContain(DIFFERS_FLAG);
      expect(before.flags).not.toContain(UNACKED_FLAG);
      const ok = trackAdoption({
        ...base,
        offers: changed,
        intervals: [rec({ model: "claude-opus", startedAt: T0 + 90_000 })],
      });
      expect(ok.flags).not.toContain(DIFFERS_FLAG);
      expect(ok.flags).not.toContain(UNACKED_FLAG);
    });

    test("acknowledging the changed notice before the run attributes it again", () => {
      const offers = [...changed, acked("a", T0 + 150_000, "adopt", offerB.noticeKey)];
      expect(trackAdoption({ ...base, offers, intervals: [sonnet(T0 + 3 * MIN)] }).flags).toEqual(
        []
      );
      expect(trackAdoption({ ...base, offers, intervals: [opus] }).flags).toEqual([DIFFERS_FLAG]);
    });

    test("the log's order does not decide anything; event time does", () => {
      const offers = [...changed, acked("a", T0 + 150_000, "adopt", offerB.noticeKey)];
      const run = { ...base, intervals: [sonnet(T0 + 3 * MIN)] };
      expect(trackAdoption({ ...run, offers: [...offers].reverse() }).flags).toEqual([]);
      // A supervisor's repeated or superseded acknowledgment of one notice: the latest wins.
      const flipped = [
        delivered("a", T0, offerA),
        acked("a", T0 + 2 * MIN, "override", offerA.noticeKey),
        acked("a", T0 + MIN, "adopt", offerA.noticeKey),
        acked("a", T0 + MIN, "adopt", offerA.noticeKey),
      ];
      const sonnetRun = { ...base, intervals: [sonnet(T0 + 3 * MIN)] };
      // Latest is the override, which has no assignment to compare against.
      expect(trackAdoption({ ...sonnetRun, offers: flipped }).flags).toEqual([]);
      expect(trackAdoption({ ...sonnetRun, offers: [...flipped].reverse() }).flags).toEqual([]);
    });

    test("equally-timed disagreement is ambiguous, never resolved by log order", () => {
      const tie = (choiceFirst: "adopt" | "override") => [
        delivered("a", T0, offerA),
        acked("a", T0 + MIN, choiceFirst, offerA.noticeKey),
        acked("a", T0 + MIN, choiceFirst === "adopt" ? "override" : "adopt", offerA.noticeKey),
      ];
      for (const first of ["adopt", "override"] as const) {
        const t = trackAdoption({ ...base, offers: tie(first), intervals: [opus] });
        expect(t.flags).toEqual([AMBIGUOUS_FLAG]);
      }
      // Negative control: the same choice recorded twice at one instant is not a conflict.
      const same = [
        delivered("a", T0, offerA),
        acked("a", T0 + MIN, "adopt", offerA.noticeKey),
        acked("a", T0 + MIN, "adopt", offerA.noticeKey),
      ];
      expect(trackAdoption({ ...base, offers: same, intervals: [opus] }).flags).toEqual([]);
      // Two different notices delivered at one instant: which one the supervisor held is unknown.
      const twin = [delivered("a", T0, offerA), delivered("a", T0, offerB)];
      expect(trackAdoption({ ...base, offers: twin, intervals: [opus] }).flags).toEqual([
        AMBIGUOUS_FLAG,
      ]);
    });

    test("a notice that returns to an earlier one (A, B, A) needs a fresh acknowledgment", () => {
      const aba = [
        delivered("a", T0, offerA),
        acked("a", T0 + MIN, "adopt", offerA.noticeKey),
        delivered("a", T0 + 2 * MIN, offerB),
        delivered("a", T0 + 3 * MIN, offerA),
      ];
      const run = rec({ model: "claude-opus", startedAt: T0 + 4 * MIN });
      const stale = trackAdoption({ ...base, offers: aba, intervals: [run] });
      expect(stale.flags).toContain(UNACKED_FLAG);
      expect(stale.flags).toContain(PREDATES_FLAG);
      expect(stale.stages.acknowledged.current).toBe(false);
      // Negative control: a fresh acknowledgment of the returned notice answers it.
      const fresh = trackAdoption({
        ...base,
        offers: [...aba, acked("a", T0 + 3.5 * MIN, "adopt", offerA.noticeKey)],
        intervals: [run],
      });
      expect(fresh.flags).toEqual([]);
      expect(fresh.stages.acknowledged.current).toBe(true);
      // The same holds in any log order, and for a run in the A window before the return.
      const shuffled = trackAdoption({ ...base, offers: [...aba].reverse(), intervals: [run] });
      expect(shuffled.flags).toContain(UNACKED_FLAG);
      const early = trackAdoption({
        ...base,
        offers: aba,
        intervals: [rec({ model: "claude-opus", startedAt: T0 + 90_000 })],
      });
      expect(early.flags).not.toContain(UNACKED_FLAG);
    });

    test("repeated identical notices and a re-acknowledgment keep the latest delivery's answer", () => {
      const twice = [
        delivered("a", T0, offerA),
        acked("a", T0 + MIN, "adopt", offerA.noticeKey),
        delivered("a", T0 + 2 * MIN, offerA),
      ];
      const run = rec({ model: "claude-opus", startedAt: T0 + 4 * MIN });
      // Same content delivered again after the answer: the answer predates that delivery.
      expect(trackAdoption({ ...base, offers: twice, intervals: [run] }).flags).toContain(
        UNACKED_FLAG
      );
      const reacked = [...twice, acked("a", T0 + 3 * MIN, "adopt", offerA.noticeKey)];
      expect(trackAdoption({ ...base, offers: reacked, intervals: [run] }).flags).toEqual([]);
    });

    test("with two supervisors, an A, B, A retry blurs only the supervisor who was retried", () => {
      const offers = [
        delivered("a", T0, offerA),
        delivered("b", T0, offerA),
        acked("a", T0 + MIN, "adopt", offerA.noticeKey),
        acked("b", T0 + MIN, "adopt", offerA.noticeKey),
        delivered("b", T0 + 2 * MIN, offerB),
        delivered("b", T0 + 3 * MIN, offerA),
      ];
      const run = rec({ model: "claude-opus", startedAt: T0 + 4 * MIN });
      expect(trackAdoption({ ...base, offers, intervals: [run] }).flags).toContain(AMBIGUOUS_FLAG);
      // Negative control: with b's fresh answer both supervisors stand and agree.
      const fresh = [...offers, acked("b", T0 + 3.5 * MIN, "adopt", offerA.noticeKey)];
      expect(trackAdoption({ ...base, offers: fresh, intervals: [run] }).flags).toEqual([]);
    });

    test("equally-timed deliveries are neither suppressed nor acknowledged by log order", () => {
      const twin = [delivered("a", T0, offerA), delivered("a", T0, offerB)];
      const plan = (events: OfferEvent[], offer = offerA) =>
        planDelivery(events, { ...offer, decisionId: DEC }, "a");
      expect(plan(twin).deliver).toBe(true);
      expect(plan([...twin].reverse()).deliver).toBe(true);
      // Negative control: a single identical delivery is still suppressed.
      expect(plan([delivered("a", T0, offerA)]).deliver).toBe(false);
      const input = { decisionId: DEC, supervisor: "a", choice: "adopt" as const, at: T0 + MIN };
      expect(planAcknowledgment(twin, input)).toBe("ambiguous-latest-notice");
      expect(planAcknowledgment([twin[0] as OfferEvent], input)).toMatchObject({
        type: "acknowledged",
      });
    });

    test("an acknowledgment at the exact start counts; one a moment later does not", () => {
      const at = (ackAt: number) => [
        delivered("a", T0, offerA),
        acked("a", ackAt, "adopt", offerA.noticeKey),
      ];
      expect(trackAdoption({ ...base, offers: at(T0 + 3 * MIN), intervals: [opus] }).flags).toEqual(
        []
      );
      expect(
        trackAdoption({ ...base, offers: at(T0 + 3 * MIN + 1), intervals: [opus] }).flags
      ).toEqual([UNACKED_FLAG]);
    });

    test("with several supervisors, one superseded answer makes the run ambiguous", () => {
      const offers = [
        delivered("a", T0, offerA),
        delivered("b", T0, offerA),
        acked("a", T0 + MIN, "adopt", offerA.noticeKey),
        acked("b", T0 + MIN, "adopt", offerA.noticeKey),
        delivered("b", T0 + 2 * MIN, offerB),
      ];
      expect(trackAdoption({ ...base, offers, intervals: [opus] }).flags).toContain(AMBIGUOUS_FLAG);
      // Negative control: a supervisor merely told, never having answered, does not blur it.
      const told = [
        delivered("a", T0, offerA),
        acked("a", T0 + MIN, "adopt", offerA.noticeKey),
        delivered("b", T0 + 2 * MIN, offerB),
      ];
      expect(trackAdoption({ ...base, offers: told, intervals: [opus] }).flags).toEqual([]);
    });
  });

  test("a spawn failure followed by a contradictory finish is not a start (real ledger fold)", () => {
    const launch = {
      provider: "anthropic",
      model: "claude-opus",
      kind: "review",
      size: "s",
      decisionId: DEC,
      intervalId: "i1",
      at: T0 + 5 * MIN,
      subscription: null,
    };
    const finish = {
      type: "finished",
      intervalId: "i1",
      at: T0 + 6 * MIN,
      outcome: "exited-zero",
      subscription: null,
    };
    const ledger = ledgerFromBodies([
      JSON.stringify({ type: "spawn-failed", ...launch }),
      JSON.stringify(finish),
    ]);
    expect(ledger.records[0]).toMatchObject({ status: "incomplete", inconsistent: true });
    const t = trackAdoption({ ...base, offers: [], intervals: ledger.records });
    expect(t.stages.started).toEqual({ count: 0, firstAt: null });
    expect(t.stages.completed.count).toBe(0);
    expect(t.unconfirmedRuns).toBe(1);
    expect(t.timing).toBeNull();
    expect(t.flags).toContain("inconsistent-interval-record");
    expect(
      compareToManual(t, { handoffs: 5, requestToStartMs: 25 * MIN }).offered.requestToStartMs
    ).toBeNull();
  });

  test("a start recorded before the request is flagged and never measured as zero", () => {
    const t = trackAdoption({
      ...base,
      requestedAt: T0 + 10 * MIN,
      offers: [],
      intervals: [rec({ startedAt: T0 + MIN })],
    });
    expect(t.timing).toBeNull();
    expect(t.flags).toContain("start-precedes-request");
    const c = compareToManual(t, { handoffs: 5, requestToStartMs: 25 * MIN });
    expect(c.offered.requestToStartMs).toBeNull();
    expect(c.delta.requestToStartMs).toBeNull();
    // Negative control: a start exactly at the request is a real zero-length measurement.
    const zero = trackAdoption({ ...base, offers: [], intervals: [rec({ startedAt: T0 })] });
    expect(zero.timing?.requestToStartMs).toBe(0);
  });
});
