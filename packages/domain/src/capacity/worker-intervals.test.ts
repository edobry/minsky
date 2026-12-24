import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { untilTrue } from "@minsky/shared/test-support/fake-clock";
import {
  buildProposalReport,
  type BindableAssessment,
  type HistoryReading,
  type ProposalInput,
} from "./demand-proposal";
import { SqliteWorkerEventStore } from "./sqlite-worker-interval-store";
import { probeSubscription } from "./subscription-binding";
import {
  attestInterval,
  captureWorker,
  openWorkerIntervalLog,
  readWorkerIntervals,
  type CaptureDeps,
  type SpawnedWorker,
} from "./worker-interval-recorder";
import {
  WorkerIntervalError,
  WorkerIntervalLog,
  attributeIntervals,
  intervalsForDecision,
  ledgerFromBodies,
  parseStoredEvent,
  parseWorkerMeta,
  type WorkerEvent,
  type WorkerEventBuilder,
  type WorkerEventStore,
  type WorkerLaunchInput,
  type WorkerMeta,
} from "./worker-intervals";

const H = 3_600_000;
const MIN = 60_000;
const T0 = Date.UTC(2026, 11, 1);
const NOW = T0 + 10 * 24 * H;
const RESET = T0 + 14 * 24 * H;
const WEEK = 10_080;
const MISMATCH = "attestation-mismatch";
const INSUFFICIENT = "insufficient-data";
const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";

class MemoryStore implements WorkerEventStore {
  private events: WorkerEvent[] = [];
  private keys = new Set<string>();
  append(key: string, build: WorkerEventBuilder): boolean {
    const event = build(this.events);
    if (event === "skip" || this.keys.has(key)) return false;
    this.keys.add(key);
    this.events.push(event);
    return true;
  }
  all() {
    return this.events;
  }
}

const launch = (i: number, o: Partial<WorkerLaunchInput> = {}): WorkerLaunchInput => ({
  intervalId: `w${i}`,
  at: T0 + (i + 1) * 6 * H,
  provider: "anthropic",
  model: "claude-opus",
  kind: "implementation",
  size: "m",
  subscription: A,
  ...o,
});

interface RunOptions {
  launch?: Partial<WorkerLaunchInput>;
  end?: Partial<{ subscription: string | null; outcome: "exited-zero" | "exited-nonzero" }>;
  /** false = never attested; otherwise overrides of the default window (10 min either side). */
  attest?: false | { from?: number; to?: number; subscription?: string; model?: string };
}

/** One completed worker, an hour long, on subscription A, attested unless told otherwise. */
function run(log: WorkerIntervalLog, i: number, o: RunOptions = {}) {
  const l = launch(i, o.launch);
  log.recordStarted(l);
  log.recordFinished({
    intervalId: l.intervalId,
    at: l.at + H,
    outcome: o.end?.outcome ?? "exited-zero",
    subscription: o.end && "subscription" in o.end ? (o.end.subscription ?? null) : A,
  });
  if (o.attest === false) return;
  const to = o.attest?.to ?? l.at + H + 10 * MIN;
  log.recordAttested({
    intervalId: l.intervalId,
    at: to,
    subscription: o.attest?.subscription ?? A,
    model: o.attest?.model ?? l.model,
    from: o.attest?.from ?? l.at - 10 * MIN,
    to,
  });
}

describe("parseWorkerMeta", () => {
  const ok = { provider: "anthropic", model: "claude-opus", kind: "review", size: "s" } as const;
  test("accepts the canonical labels and rejects what storage would reject", () => {
    expect(parseWorkerMeta(ok)).toEqual(ok);
    expect(parseWorkerMeta({ ...ok, decisionId: "d-1" })?.decisionId).toBe("d-1");
    expect(parseWorkerMeta({ ...ok, decisionId: "ghp_secretshaped" })).toBeNull();
    expect(parseWorkerMeta({ ...ok, model: "my model" })).toBeNull();
    expect(parseWorkerMeta({ ...ok, kind: "other" })).toBeNull();
    expect(parseWorkerMeta({ ...ok, command: "claude -p" })).toBeNull();
    expect(parseWorkerMeta({ ...ok, provider: undefined })).toBeNull();
  });
});

describe("WorkerIntervalLog", () => {
  test("replaying a launch and a completion is a no-op", () => {
    const log = new WorkerIntervalLog(new MemoryStore());
    expect(log.recordStarted(launch(0))).toBe(true);
    expect(log.recordStarted(launch(0))).toBe(false);
    const fin = {
      intervalId: "w0",
      at: T0 + 7 * H,
      outcome: "exited-zero",
      subscription: A,
    } as const;
    expect(log.recordFinished(fin)).toBe(true);
    expect(log.recordFinished(fin)).toBe(false);
    expect(log.records()).toHaveLength(1);
    expect(log.records()[0]).toMatchObject({ status: "complete", outcome: "exited-zero" });
  });

  test("a different event under the same id is refused, not merged", () => {
    const log = new WorkerIntervalLog(new MemoryStore());
    log.recordStarted(launch(0));
    expect(() => log.recordStarted(launch(0, { size: "l" }))).toThrow(WorkerIntervalError);
    expect(() => log.recordSpawnFailed(launch(0))).toThrow("conflicting-duplicate");
    const fin = {
      intervalId: "w0",
      at: T0 + 7 * H,
      outcome: "exited-zero",
      subscription: A,
    } as const;
    log.recordFinished(fin);
    expect(() => log.recordFinished({ ...fin, at: T0 + 8 * H })).toThrow("already-finished");
  });

  test("a completion needs a launch and cannot precede it", () => {
    const log = new WorkerIntervalLog(new MemoryStore());
    const fin = { intervalId: "w0", at: T0, outcome: "exited-zero", subscription: A } as const;
    expect(() => log.recordFinished(fin)).toThrow("no-start");
    log.recordSpawnFailed(launch(0));
    expect(() => log.recordFinished(fin)).toThrow("no-start");
    log.recordStarted(launch(1));
    expect(() => log.recordFinished({ ...fin, intervalId: "w1", at: 1 })).toThrow(
      "finish-before-start"
    );
  });

  test("free text, unknown fields, a launch promise and non-uuid subscriptions are refused", () => {
    const log = new WorkerIntervalLog(new MemoryStore());
    const bad = (o: object) => () => log.recordStarted({ ...launch(0), ...o } as WorkerLaunchInput);
    expect(bad({ command: "claude -p secret" })).toThrow("malformed");
    expect(bad({ isolation: "attested-exclusive" })).toThrow("malformed");
    expect(bad({ decisionId: "ghp_abcdef" })).toThrow("malformed");
    expect(bad({ model: "my model with spaces" })).toThrow("malformed");
    expect(bad({ subscription: "not-a-uuid" })).toThrow("malformed");
  });

  test("a spawn failure and an unfinished launch are distinct from a completed run", () => {
    const log = new WorkerIntervalLog(new MemoryStore());
    log.recordSpawnFailed(launch(0));
    log.recordStarted(launch(1));
    run(log, 2, { attest: false });
    expect(log.records().map((r) => r.status)).toEqual(["spawn-failed", "incomplete", "complete"]);
  });

  test("the sqlite store replays idempotently and refuses past its bound", () => {
    const log = new WorkerIntervalLog(new SqliteWorkerEventStore(new Database(":memory:"), 2));
    expect(log.recordStarted(launch(0))).toBe(true);
    expect(log.recordStarted(launch(0))).toBe(false);
    log.recordFinished({
      intervalId: "w0",
      at: T0 + 7 * H,
      outcome: "signaled",
      subscription: null,
    });
    expect(() => log.recordStarted(launch(1))).toThrow("ledger-full");
    expect(log.records()[0]).toMatchObject({ outcome: "signaled", subscriptionAtEnd: null });
  });

  test("a stored row that no longer validates is corrupt, not an event", () => {
    expect(parseStoredEvent("not json")).toBeNull();
    expect(parseStoredEvent(JSON.stringify({ type: "started", intervalId: "x" }))).toBeNull();
    expect(parseStoredEvent(JSON.stringify({ type: "started", ...launch(0) }))).not.toBeNull();
  });
});

describe("post-run attestation", () => {
  const finished = (o: RunOptions = {}) => {
    const log = new WorkerIntervalLog(new MemoryStore());
    run(log, 0, { ...o, attest: false });
    return log;
  };
  const attest = (
    log: WorkerIntervalLog,
    o: Partial<Parameters<WorkerIntervalLog["recordAttested"]>[0]> = {}
  ) =>
    log.recordAttested({
      intervalId: "w0",
      at: launch(0).at + H + 20 * MIN,
      subscription: A,
      model: "claude-opus",
      from: launch(0).at - 10 * MIN,
      to: launch(0).at + H + 10 * MIN,
      ...o,
    });

  test("is its own immutable event; replay is a no-op and a different one is refused", () => {
    const log = finished();
    expect(attest(log)).toBe(true);
    expect(attest(log)).toBe(false);
    expect(() => attest(log, { to: launch(0).at + H + 15 * MIN })).toThrow("already-attested");
    expect(log.records()[0]?.attestation).toMatchObject({ subscription: A, model: "claude-opus" });
  });

  test("is refused for an unfinished, failed, mismatched or too-narrow run", () => {
    const open = new WorkerIntervalLog(new MemoryStore());
    open.recordStarted(launch(0));
    expect(() => attest(open)).toThrow("not-finished");
    expect(() => attest(new WorkerIntervalLog(new MemoryStore()))).toThrow("no-start");
    expect(() => attest(finished({ end: { outcome: "exited-nonzero" } }))).toThrow(MISMATCH);
    expect(() => attest(finished(), { subscription: B })).toThrow(MISMATCH);
    expect(() => attest(finished({ end: { subscription: B } }))).toThrow(MISMATCH);
    expect(() => attest(finished({ end: { subscription: null } }))).toThrow(MISMATCH);
    expect(() => attest(finished(), { model: "claude-sonnet" })).toThrow(MISMATCH);
    expect(() => attest(finished(), { from: launch(0).at + MIN })).toThrow(MISMATCH);
    expect(() => attest(finished(), { to: launch(0).at })).toThrow(MISMATCH);
    expect(() => attest(finished(), { at: launch(0).at + H })).toThrow(MISMATCH);
  });

  test("the command path appends only for the exact current verified subscription", async () => {
    const log = finished();
    const input = {
      intervalId: "w0",
      model: "claude-opus",
      from: launch(0).at - 10 * MIN,
      to: launch(0).at + H + 10 * MIN,
    };
    const now = () => launch(0).at + H + 20 * MIN;
    await expect(
      attestInterval(log, input, { now, currentSubscription: async () => null })
    ).rejects.toThrow("unverified-subscription");
    await expect(
      attestInterval(log, input, { now, currentSubscription: async () => B })
    ).rejects.toThrow(MISMATCH);
    await expect(
      attestInterval(
        log,
        { ...input, intervalId: "nope" },
        { now, currentSubscription: async () => A }
      )
    ).rejects.toThrow("unknown-interval");
    expect(log.records()[0]?.attestation).toBeNull();
    const done = await attestInterval(log, input, { now, currentSubscription: async () => A });
    expect(done.recorded).toBe(true);
    expect(log.records()[0]?.attestation).not.toBeNull();
  });
});

describe("attributeIntervals", () => {
  const attribute = (
    fill: (log: WorkerIntervalLog) => void,
    current: string | null = A,
    corrupt = 0
  ) => {
    const log = new WorkerIntervalLog(new MemoryStore());
    fill(log);
    return attributeIntervals(log.records(), current, NOW, corrupt);
  };
  const isolation = (r: ReturnType<typeof attribute>) => r.intervals.map((i) => i.isolation);

  test("exclusivity needs an attestation, a clean exit and a verified, unchanged subscription", () => {
    const r = attribute((log) => {
      run(log, 0);
      run(log, 1, { attest: false });
      run(log, 2, { end: { subscription: B }, attest: false });
      run(log, 3, { end: { subscription: null }, attest: false });
      run(log, 4, { launch: { subscription: null }, end: { subscription: null }, attest: false });
      run(log, 5, { end: { outcome: "exited-nonzero" }, attest: false });
    });
    expect(isolation(r)).toEqual(["exclusive", ...Array(5).fill(undefined)]);
    expect(r.coverage).toMatchObject({
      complete: 6,
      attested: 1,
      unattested: 5,
      accountSwitched: 1,
      accountUnverified: 2,
      notSuccessful: 1,
      exclusivityInferredFromSilence: false,
    });
  });

  test("an unknown current subscription never yields exclusivity", () => {
    expect(isolation(attribute((log) => run(log, 0), null))).toEqual([undefined]);
  });

  test("corrupt rows in the ledger block every exclusivity claim", () => {
    const r = attribute((log) => run(log, 0), A, 1);
    expect(isolation(r)).toEqual([undefined]);
    expect(r.coverage.corruptEvents).toBe(1);
  });

  test("a later remap cannot re-attribute an earlier run: it is left out, not reused", () => {
    // The account now maps to subscription B; the run recorded under A stays A.
    const r = attribute((log) => run(log, 0), B);
    expect(r.intervals).toEqual([]);
    expect(r.coverage.otherAccount).toBe(1);
  });

  test("only an attestation, not the ambient probes, can place a run on another subscription", () => {
    const unattested = attribute((log) =>
      run(log, 0, { launch: { subscription: B }, end: { subscription: B }, attest: false })
    );
    expect(unattested.intervals).toHaveLength(1);
    expect(unattested.intervals[0]?.isolation).toBeUndefined();
    expect(unattested.coverage.otherAccount).toBe(0);
    const attestedElsewhere = attribute((log) =>
      run(log, 0, {
        launch: { subscription: B },
        end: { subscription: B },
        attest: { subscription: B },
      })
    );
    expect(attestedElsewhere.intervals).toEqual([]);
    expect(attestedElsewhere.coverage.otherAccount).toBe(1);
  });

  test("an attestation window that does not span the run is not exclusive", () => {
    const log = new WorkerIntervalLog(new MemoryStore());
    run(log, 0);
    const [rec] = log.records();
    const narrowed = {
      ...(rec as NonNullable<typeof rec>),
      attestation: { ...(rec?.attestation as object), from: launch(0).at + MIN } as never,
    };
    expect(attributeIntervals([narrowed], A, NOW).intervals[0]?.isolation).toBeUndefined();
  });

  test("an unfinished launch runs to now; a spawn failure draws on nothing", () => {
    const r = attribute((log) => {
      run(log, 0);
      log.recordStarted(launch(1));
      log.recordSpawnFailed(launch(2));
    });
    expect(r.intervals).toHaveLength(2);
    expect(r.intervals[1]?.endedAt).toBe(NOW);
    expect(r.coverage).toMatchObject({ incomplete: 1, spawnFailed: 1 });
  });

  test("every row is marked captured and carries no identifier", () => {
    const r = attribute((log) => run(log, 0));
    expect(r.intervals[0]).toMatchObject({ origin: "captured", subscription: "current" });
    expect(JSON.stringify(r)).not.toContain(A);
  });

  test("cold start is an empty, honest report", () => {
    const r = attributeIntervals([], A, NOW);
    expect(r.intervals).toEqual([]);
    expect(r.coverage).toMatchObject({ records: 0, spanStart: null, recordedMs: 0 });
  });

  test("coverage counts overlapping wall-clock time once", () => {
    const o = attribute((log) => {
      run(log, 0);
      run(log, 1, { launch: { at: T0 + 6 * H + 30 * MIN } });
    });
    expect(o.coverage.recordedMs).toBe(H + 30 * MIN);
  });
});

describe("join by decision id", () => {
  test("returns only that decision's intervals, with no subscription material", () => {
    const log = new WorkerIntervalLog(new MemoryStore());
    run(log, 0, { launch: { decisionId: "d-1" } });
    run(log, 1, { launch: { decisionId: "d-2" } });
    log.recordStarted(launch(2, { decisionId: "d-1" }));
    const views = intervalsForDecision(log.records(), "d-1");
    expect(views.map((v) => [v.intervalId, v.status])).toEqual([
      ["w0", "complete"],
      ["w2", "incomplete"],
    ]);
    expect(views[0]).toMatchObject({ durationMs: H, account: "verified-same", attested: true });
    expect(views[0]?.attribution).toBe("unverified");
    expect(JSON.stringify(views)).not.toContain(A);
    expect(intervalsForDecision(log.records(), "none")).toEqual([]);
  });
});

describe("recorded intervals feed the demand proposal", () => {
  const reading = (o: Partial<HistoryReading> & { observedAt: number }): HistoryReading => ({
    subscription: "sub-a",
    limitId: "claude",
    scope: "shared",
    durationMinutes: WEEK,
    receivedAt: o.observedAt,
    usedPercent: 10,
    resetAt: RESET,
    planType: "pro",
    ...o,
  });
  const observation = (scope: string) => ({
    allowance: { limitId: "claude", scope, durationMinutes: WEEK },
    observedAt: NOW - 60_000,
    usedPercent: 40,
    resetAt: RESET,
    headroomPercent: 60,
  });
  const assessment = (scopes = ["shared"]): BindableAssessment => ({
    kind: "assessment",
    provider: "anthropic",
    assessedAt: NOW,
    observations: scopes.map(observation),
    plan: { observed: "pro", observedAt: NOW - 60_000 },
  });
  const input = (intervals: readonly unknown[]): ProposalInput => ({
    provider: "anthropic",
    workload: { model: "claude-opus", kind: "implementation", size: "m" },
    intervals,
  });
  /** Bracketing readings five minutes either side of worker i, for each scope. */
  const brackets = (i: number, delta: number, scopes = ["shared"]) =>
    scopes.flatMap((scope) => [
      reading({ scope, observedAt: launch(i).at - 5 * MIN, usedPercent: 10 }),
      reading({ scope, observedAt: launch(i).at + H + 5 * MIN, usedPercent: 10 + delta }),
    ]);
  const history = (rows: HistoryReading[], scopes = ["shared"]) => [
    ...scopes.map((scope) => reading({ scope, observedAt: T0, usedPercent: 0 })),
    ...scopes.map((scope) => reading({ scope, observedAt: NOW - 60_000, usedPercent: 40 })),
    ...rows,
  ];
  const report = (
    fill: (log: WorkerIntervalLog) => void,
    rows: HistoryReading[],
    scopes = ["shared"],
    extra: readonly unknown[] = []
  ) => {
    const log = new WorkerIntervalLog(new MemoryStore());
    fill(log);
    const { intervals } = attributeIntervals(log.records(), A, NOW);
    return buildProposalReport(
      assessment(scopes),
      history(rows, scopes),
      input([...intervals, ...extra]),
      NOW,
      { kind: "bound", subscription: "sub-a" }
    );
  };
  const five = (kindOf: (i: number) => "implementation" | "review" = () => "implementation") => ({
    fill: (log: WorkerIntervalLog) =>
      [0, 1, 2, 3, 4].forEach((i) => run(log, i, { launch: { kind: kindOf(i) } })),
    rows: [0, 1, 2, 3, 4].flatMap((i) => brackets(i, 2 + (i % 2))),
  });

  test("five attested runs become measured evidence with a captured holdout", () => {
    const f = five();
    const r = report(f.fill, f.rows);
    expect(r.screening.eligible).toBe(5);
    expect(r.allowances[0]?.estimate).toMatchObject({ kind: "estimate", basis: "measured" });
    expect(r.holdout.kind).toBe("evaluated");
  });

  test("without a post-run attestation nothing is eligible, however clean the run", () => {
    const r = report(
      (log) => [0, 1, 2].forEach((i) => run(log, i, { attest: false })),
      [0, 1, 2].flatMap((i) => brackets(i, 3))
    );
    expect(r.screening.eligible).toBe(0);
    expect(r.screening.rejected["unknown-overlap"]).toBe(3);
    expect(r.holdout.kind).toBe(INSUFFICIENT);
  });

  test("an attestation that stops at process exit does not cover the measured bracket", () => {
    // Window ends at exit; the next reading is five minutes later, so work in that gap is unseen.
    const r = report((log) => run(log, 0, { attest: { to: launch(0).at + H } }), brackets(0, 3));
    expect(r.screening.eligible).toBe(0);
    expect(r.screening.attestationWindowGaps).toBe(1);
    expect(r.capturedBrackets).toEqual([
      { workUnit: "w0", from: launch(0).at - 5 * MIN, to: launch(0).at + H + 5 * MIN },
    ]);
  });

  test("hand-supplied intervals are never pooled into the captured holdout", () => {
    const hand = [0, 1, 2, 3, 4].map((i) => ({
      workUnit: `hand${i}`,
      provider: "anthropic",
      subscription: "current",
      model: "claude-opus",
      kind: "implementation",
      size: "m",
      startedAt: launch(i).at,
      endedAt: launch(i).at + H,
      isolation: "exclusive",
    }));
    const r = report(
      () => undefined,
      [0, 1, 2, 3, 4].flatMap((i) => brackets(i, 3)),
      ["shared"],
      hand
    );
    expect(r.screening.eligible).toBe(5);
    expect(r.holdout).toMatchObject({ kind: INSUFFICIENT, eligible: 0 });
  });

  test("a split with no paired comparison is insufficient data, not an evaluation", () => {
    const f = five((i) => (i < 3 ? "implementation" : "review"));
    const r = report(f.fill, f.rows);
    expect(r.screening.eligible).toBe(5);
    expect(r.holdout).toMatchObject({ kind: INSUFFICIENT, reason: "no-paired-comparison" });
  });

  test("replayed launches and completions count once", () => {
    const r = report(
      (log) => {
        [0, 1, 2].forEach((i) => run(log, i));
        [0, 1, 2].forEach((i) => run(log, i));
      },
      [0, 1, 2].flatMap((i) => brackets(i, 3))
    );
    expect(r.screening.intervals).toBe(3);
    expect(r.screening.eligible).toBe(3);
  });

  test("an account switch inside a run makes it ineligible", () => {
    const r = report(
      (log) => run(log, 0, { end: { subscription: B }, attest: false }),
      brackets(0, 3)
    );
    expect(r.screening.eligible).toBe(0);
  });

  test("overlapping recorded runs exclude each other", () => {
    const r = report(
      (log) => {
        run(log, 0);
        run(log, 1, { launch: { at: launch(0).at + 30 * MIN } });
      },
      [
        ...brackets(0, 3),
        ...brackets(1, 3).map((x) => ({ ...x, observedAt: x.observedAt + 30 * MIN })),
      ]
    );
    expect(r.screening.eligible).toBe(0);
    expect(r.screening.rejected["tracked-overlap"]).toBeGreaterThan(0);
  });

  test("an unfinished launch contaminates later runs instead of being ignored", () => {
    const r = report(
      (log) => {
        log.recordStarted(launch(-1));
        run(log, 0);
      },
      brackets(0, 3)
    );
    expect(r.screening.eligible).toBe(0);
    expect(r.screening.rejected["tracked-overlap"]).toBeGreaterThan(0);
  });

  test("shared and model-scoped windows are separate allowances of one run", () => {
    const scopes = ["shared", "opus"];
    const r = report((log) => run(log, 0), brackets(0, 3, scopes), scopes);
    expect(r.screening.derivedOutcomes).toBe(2);
    expect(r.allowances.map((a) => a.allowance.scope)).toEqual(["shared", "opus"]);
  });

  test("a plan change inside a run drops it", () => {
    const rows: HistoryReading[] = brackets(0, 3).map((x, i) =>
      i === 1 ? { ...x, planType: "team" as const } : x
    );
    expect(report((log) => run(log, 0), rows).screening.eligible).toBe(0);
  });

  const handRow = (i: number, workUnit: string) => ({
    workUnit,
    provider: "anthropic",
    subscription: "current",
    model: "claude-opus",
    kind: "implementation",
    size: "m",
    startedAt: launch(i).at,
    endedAt: launch(i).at + H,
    isolation: "exclusive",
  });

  test("an imported row cannot borrow a captured run's id to enter the captured holdout", () => {
    // Four attested captured runs plus an UNATTESTED captured run w4; an imported exclusive
    // row reuses the id "w4" for the same hour.
    const rows = [0, 1, 2, 3, 4].flatMap((i) => brackets(i, 3));
    const r = report(
      (log) => {
        [0, 1, 2, 3].forEach((i) => run(log, i));
        run(log, 4, { attest: false });
      },
      rows,
      ["shared"],
      [handRow(4, "w4")]
    );
    expect(r.screening.duplicateWorkUnits).toBeGreaterThan(0);
    expect(r.holdout).toMatchObject({ eligible: 4 });
    // Neither row sharing the id is eligible evidence.
    expect(r.screening.eligible).toBe(4);
  });

  test("an imported row sharing a captured id does not hide the captured run's overlap", () => {
    // w1 overlaps w0 in time; an imported row named "w0" must not exempt w1 from w0's check.
    const r = report(
      (log) => {
        run(log, 0, { attest: false });
        run(log, 1, { launch: { at: launch(0).at + 30 * MIN } });
      },
      [
        ...brackets(0, 3),
        ...brackets(1, 3).map((x) => ({ ...x, observedAt: x.observedAt + 30 * MIN })),
      ],
      ["shared"],
      [handRow(0, "w0")]
    );
    expect(r.screening.eligible).toBe(0);
  });

  test("an unattested overlapping run whose endpoints report another subscription still contaminates", () => {
    const t = launch(0).at;
    const r = report(
      (log) => {
        // w0 really ran on this account but both ambient probes saw B; never attested.
        run(log, 0, { launch: { subscription: B }, end: { subscription: B }, attest: false });
        // w1 starts inside w0; its attestation window spans the whole measured bracket.
        run(log, 1, {
          launch: { at: t + 30 * MIN },
          attest: { from: t - 10 * MIN, to: t + 2 * H + 10 * MIN },
        });
      },
      [
        reading({ observedAt: t - 5 * MIN, usedPercent: 10 }),
        reading({ observedAt: t + 25 * MIN, usedPercent: 12 }),
        reading({ observedAt: t + H + 5 * MIN, usedPercent: 14 }),
        reading({ observedAt: t + 95 * MIN, usedPercent: 16 }),
      ]
    );
    expect(r.screening.rejected["tracked-overlap"]).toBe(1);
    expect(r.screening.eligible).toBe(0);
  });

  test("no records is a cold start that abstains", () => {
    const r = report(() => undefined, []);
    expect(r.screening.intervals).toBe(0);
    expect(r.allowances[0]?.estimate).toMatchObject({ kind: "abstain", reason: "no-data" });
    expect(r.holdout.kind).toBe(INSUFFICIENT);
  });
});

describe("probeSubscription", () => {
  const snapshot = { kind: "collected", provider: "anthropic", accountRef: "native" } as never;
  const deps = (o: Partial<Parameters<typeof probeSubscription>[2]> = {}) => ({
    collect: async () => snapshot,
    claudeVersion: async () => "2.1.0",
    resolve: async () => A,
    ...o,
  });

  test("resolves the stored subscription of the verified account", async () => {
    expect(await probeSubscription("anthropic", undefined, deps())).toBe(A);
  });

  test("any unconfirmed step is unknown, never a guess", async () => {
    expect(
      await probeSubscription("anthropic", undefined, deps({ claudeVersion: async () => null }))
    ).toBeNull();
    expect(
      await probeSubscription(
        "anthropic",
        undefined,
        deps({ collect: async () => ({ kind: "unknown" }) as never })
      )
    ).toBeNull();
    expect(
      await probeSubscription("anthropic", undefined, deps({ resolve: async () => null }))
    ).toBeNull();
    expect(
      await probeSubscription("anthropic", undefined, deps({ resolve: async () => "garbage" }))
    ).toBeNull();
    expect(
      await probeSubscription(
        "anthropic",
        undefined,
        deps({ collect: async () => Promise.reject(new Error("/secret/path")) })
      )
    ).toBeNull();
  });

  test("Codex is verified only through a native conversation id the caller supplies", async () => {
    const seen: unknown[] = [];
    const d = deps({ collect: async (r) => (seen.push(r), snapshot) });
    expect(await probeSubscription("openai", undefined, d)).toBeNull();
    expect(await probeSubscription("openai", "not-a-uuid", d)).toBeNull();
    expect(seen).toEqual([]);
    expect(await probeSubscription("openai", B, d)).toBe(A);
    expect(seen).toEqual([{ provider: "openai", sessionId: B }]);
  });
});

describe("captureWorker", () => {
  const meta: WorkerMeta = {
    provider: "anthropic",
    model: "claude-opus",
    kind: "implementation",
    size: "m",
    decisionId: "d-1",
  };

  function harness(
    exit: { code: number | null; signal: string | null } | "spawn-throws",
    o: { log?: WorkerIntervalLog | null; subs?: (string | null)[]; until?: Promise<void> } = {}
  ) {
    const store = new MemoryStore();
    const log = o.log === undefined ? new WorkerIntervalLog(store) : o.log;
    const spawned: string[][] = [];
    const warns: string[] = [];
    const killed: string[] = [];
    const subs = [...(o.subs ?? [A, A])];
    let probes = 0;
    let clock = T0;
    let forward: (s: string) => void = () => undefined;
    const deps: CaptureDeps = {
      now: () => (clock += 1000),
      log,
      newId: () => "w-test",
      probeSubscription: async () => {
        probes += 1;
        return subs.shift() ?? null;
      },
      spawn: (argv) => {
        if (exit === "spawn-throws") throw new Error(`ENOENT ${argv.join(" ")}`);
        spawned.push([...argv]);
        const child: SpawnedWorker = {
          exited: (o.until ?? Bun.sleep(10)).then(() => exit),
          kill: (s) => killed.push(s),
        };
        return child;
      },
      forwardSignals: (f) => {
        forward = f;
        return () => undefined;
      },
      warn: (c) => warns.push(c),
    };
    return { store, deps, spawned, warns, killed, probes: () => probes, forward: () => forward };
  }
  const argv = ["claude", "-p", "--secret-arg", "sk-should-never-be-stored"];

  test("records a run with the verified subscription and the worker's argv untouched", async () => {
    const h = harness({ code: 0, signal: null });
    expect(await captureWorker(argv, meta, h.deps)).toBe(0);
    expect(h.spawned).toEqual([argv]);
    expect(h.store.all().map((e) => e.type)).toEqual(["started", "finished"]);
    expect(h.store.all()[0]).toMatchObject({ decisionId: "d-1", subscription: A });
    expect(h.store.all()[0]).not.toHaveProperty("isolation");
    expect(JSON.stringify(h.store.all())).not.toContain("sk-should-never-be-stored");
    expect(JSON.stringify(h.store.all())).not.toContain("claude -p");
  });

  test("passes the worker's exit code through and records its class", async () => {
    const h = harness({ code: 3, signal: null });
    expect(await captureWorker(argv, meta, h.deps)).toBe(3);
    expect(h.store.all()[1]).toMatchObject({ outcome: "exited-nonzero" });
    const s = harness({ code: null, signal: "SIGTERM" });
    expect(await captureWorker(argv, meta, s.deps)).toBe(143);
    expect(s.store.all()[1]).toMatchObject({ outcome: "signaled" });
  });

  test("a failed spawn is recorded as such, reports a fixed code and exits 127", async () => {
    const h = harness("spawn-throws");
    expect(await captureWorker(argv, meta, h.deps)).toBe(127);
    expect(h.store.all().map((e) => e.type)).toEqual(["spawn-failed"]);
    expect(h.warns).toEqual(["worker-spawn-failed"]);
    expect(JSON.stringify(h.warns)).not.toContain("claude");
  });

  test("without opt-in or valid labels the worker still runs and nothing is probed or recorded", async () => {
    const off = harness({ code: 0, signal: null }, { log: null });
    expect(await captureWorker(argv, meta, off.deps)).toBe(0);
    expect(off.spawned).toEqual([argv]);
    expect(off.probes()).toBe(0);
    const bad = harness({ code: 0, signal: null });
    expect(await captureWorker(argv, null, bad.deps)).toBe(0);
    expect(bad.store.all()).toEqual([]);
    expect(bad.probes()).toBe(0);
  });

  test("a recording failure never changes the worker's result", async () => {
    const broken: WorkerEventStore = {
      append: () => {
        throw new Error("disk full /private/path");
      },
      all: () => [],
    };
    const h = harness({ code: 5, signal: null }, { log: new WorkerIntervalLog(broken) });
    expect(await captureWorker(argv, meta, h.deps)).toBe(5);
    expect(h.warns).toEqual(["worker-interval-not-recorded"]);
  });

  test("a changed or unverifiable subscription is kept as such", async () => {
    const h = harness({ code: 0, signal: null }, { subs: [A, B] });
    await captureWorker(argv, meta, h.deps);
    expect(new WorkerIntervalLog(h.store).records()[0]).toMatchObject({
      subscriptionAtStart: A,
      subscriptionAtEnd: B,
    });
    const u = harness({ code: 0, signal: null }, { subs: [null, A] });
    await captureWorker(argv, meta, u.deps);
    expect(new WorkerIntervalLog(u.store).records()[0]?.subscriptionAtStart).toBeNull();
  });

  test("termination signals are forwarded to the worker", async () => {
    const end = Promise.withResolvers<void>();
    const h = harness({ code: 0, signal: null }, { until: end.promise });
    const done = captureWorker(argv, meta, h.deps);
    await untilTrue(() => h.spawned.length === 1);
    h.forward()("SIGINT");
    end.resolve();
    await done;
    expect(h.killed).toEqual(["SIGINT"]);
  });

  test("reading with no file is a cold start and creates nothing", () => {
    expect(readWorkerIntervals({ stateDir: "/nonexistent-worker-interval-state-dir" })).toEqual({
      records: [],
      corruptEvents: 0,
      inconsistentEvents: 0,
    });
  });

  test("with the opt-in off nothing is opened or created", async () => {
    const stateDir = "/nonexistent-worker-interval-optin-dir";
    expect(await openWorkerIntervalLog({ env: {}, stateDir })).toBeNull();
    expect(
      await openWorkerIntervalLog({ env: { MINSKY_WORKER_INTERVALS: "0" }, stateDir })
    ).toBeNull();
    expect(readWorkerIntervals({ stateDir })).toEqual({
      records: [],
      corruptEvents: 0,
      inconsistentEvents: 0,
    });
  });
});

describe("persisted ledger consistency", () => {
  const T = launch(0).at;
  const started = (o: object = {}) => ({ type: "started", ...launch(0), ...o });
  const finished = (o: object = {}) => ({
    type: "finished",
    intervalId: "w0",
    at: T + H,
    outcome: "exited-zero",
    subscription: A,
    ...o,
  });
  const attested = (o: object = {}) => ({
    type: "attested",
    intervalId: "w0",
    at: T + H + 10 * MIN,
    subscription: A,
    model: "claude-opus",
    from: T - 10 * MIN,
    to: T + H + 10 * MIN,
    ...o,
  });
  /** Reads rows the way the persisted path does: raw bodies, parse, then audit. */
  const read = (...rows: object[]) => ledgerFromBodies(rows.map((r) => JSON.stringify(r)));
  const attribute = (rows: object[], current: string | null = A) => {
    const l = read(...rows);
    return {
      l,
      a: attributeIntervals(l.records, current, NOW, l.corruptEvents, l.inconsistentEvents),
    };
  };

  test("a consistent ledger is trusted: exclusive, no anomalies", () => {
    const { l, a } = attribute([started(), finished(), attested()]);
    expect(l).toMatchObject({ corruptEvents: 0, inconsistentEvents: 0 });
    expect(a.intervals[0]?.isolation).toBe("exclusive");
  });

  test("an attestation contradicting both endpoints cannot remove a possible contaminant", () => {
    // Endpoints say A, the stored attestation says B; assessing B must not drop the run.
    const { l, a } = attribute([started(), finished(), attested({ subscription: B })], B);
    expect(l.records[0]).toMatchObject({ inconsistent: true, attestation: null });
    expect(a.intervals).toHaveLength(1);
    expect(a.intervals[0]?.isolation).toBeUndefined();
    expect(a.coverage).toMatchObject({ inconsistentRuns: 1, otherAccount: 0 });
  });

  test("an attestation for the assessed subscription cannot make a run exclusive when both endpoints disagree", () => {
    const rows = [
      started({ subscription: B }),
      finished({ subscription: B }),
      attested({ subscription: A }),
    ];
    const { a } = attribute(rows, A);
    expect(a.intervals[0]?.isolation).toBeUndefined();
    expect(a.coverage.inconsistentRuns).toBe(1);
  });

  test("an attestation whose model, window or time contradicts the run is not used", () => {
    for (const bad of [
      { model: "claude-sonnet-5-5" },
      { from: T + MIN },
      { to: T + 30 * MIN },
      { at: T + H },
    ]) {
      const { a } = attribute([started(), finished(), attested(bad)]);
      expect(a.intervals[0]?.isolation).toBeUndefined();
      expect(a.coverage.inconsistentRuns).toBe(1);
    }
  });

  test("an attestation on a failed run is not used", () => {
    const { a } = attribute([started(), finished({ outcome: "exited-nonzero" }), attested()]);
    expect(a.intervals[0]?.isolation).toBeUndefined();
    expect(a.coverage.inconsistentRuns).toBe(1);
  });

  test("a completion before its launch is an unknown end, not a short run", () => {
    const { l, a } = attribute([started(), finished({ at: T - H }), attested()]);
    expect(l.records[0]).toMatchObject({ status: "incomplete", endedAt: null, inconsistent: true });
    expect(a.intervals[0]?.endedAt).toBe(NOW);
    expect(a.intervals[0]?.isolation).toBeUndefined();
  });

  test("orphan or repeated events make the whole ledger untrusted for exclusivity", () => {
    const good = [started(), finished(), attested()];
    const orphanFinish = attribute([...good, finished({ intervalId: "ghost" })]);
    const orphanAttest = attribute([...good, attested({ intervalId: "ghost" })]);
    const attestNoFinish = attribute([
      ...good,
      started({ intervalId: "w1" }),
      attested({ intervalId: "w1" }),
    ]);
    const repeated = attribute([...good, finished({ at: T + 2 * H })]);
    const afterSpawnFailure = attribute([
      ...good,
      { ...started({ intervalId: "w2", type: "spawn-failed" }) },
      finished({ intervalId: "w2" }),
    ]);
    for (const r of [orphanFinish, orphanAttest, attestNoFinish, repeated, afterSpawnFailure]) {
      expect(r.l.inconsistentEvents).toBeGreaterThan(0);
      expect(r.a.intervals.every((i) => i.isolation === undefined)).toBe(true);
    }
  });

  test("every persisted order except launch, completion, attestation is untrusted but still counted", () => {
    const rows = [started(), finished(), attested()];
    const orders = [
      [0, 1, 2],
      [0, 2, 1],
      [1, 0, 2],
      [1, 2, 0],
      [2, 0, 1],
      [2, 1, 0],
    ];
    for (const order of orders) {
      const ordered = order.map((i) => rows[i] as object);
      const inOrder = order.join("") === "012";
      const { a } = attribute(ordered, A);
      expect(a.intervals).toHaveLength(1);
      expect(a.intervals[0]?.isolation === "exclusive").toBe(inOrder);
      // A stored attestation naming another subscription must not drop the run either way.
      const other = order.map((i) =>
        i === 2 ? attested({ subscription: B }) : (rows[i] as object)
      );
      const assessed = attribute(other, B);
      expect(assessed.a.intervals).toHaveLength(1);
      expect(assessed.a.intervals[0]?.isolation).toBeUndefined();
      expect(assessed.a.coverage.otherAccount).toBe(0);
    }
  });

  test("a completion persisted before its launch leaves the run running to now", () => {
    const { l, a } = attribute([finished(), started()]);
    expect(l.inconsistentEvents).toBeGreaterThan(0);
    expect(l.records[0]).toMatchObject({ status: "incomplete", endedAt: null, inconsistent: true });
    expect(a.intervals[0]?.endedAt).toBe(NOW);
  });

  test("an attestation persisted before its completion is dropped and flagged", () => {
    const { l } = attribute([started(), attested(), finished()]);
    expect(l.inconsistentEvents).toBeGreaterThan(0);
    expect(l.records[0]).toMatchObject({ attestation: null, inconsistent: true });
  });

  test("interleaved valid lifecycles stay trusted", () => {
    const w1 = (o: object) => ({ ...o, intervalId: "w1" });
    const { l, a } = attribute([
      started(),
      started({ intervalId: "w1", at: T + MIN }),
      finished(),
      w1(finished({ at: T + H + MIN })),
      attested(),
    ]);
    expect(l.inconsistentEvents).toBe(0);
    expect(a.intervals).toHaveLength(2);
  });

  test("duplicates and missing prerequisites are counted, never consumed", () => {
    const dupStart = read(started(), started({ at: T + MIN }), finished(), attested());
    expect(dupStart.inconsistentEvents).toBe(1);
    const noStart = read(finished(), attested());
    expect(noStart.records).toHaveLength(0);
    expect(noStart.inconsistentEvents).toBe(2);
    const dupAttest = read(started(), finished(), attested(), attested({ at: T + 2 * H }));
    expect(dupAttest.inconsistentEvents).toBe(1);
  });

  test("an early event followed by a complete valid sequence still loses the attestation", () => {
    // Stored: a stray completion, then a clean launch, completion and attestation for B.
    const rows = [
      finished({ subscription: B }),
      started({ subscription: B }),
      finished({ subscription: B }),
      attested({ subscription: B }),
    ];
    const { l, a } = attribute(rows, A);
    expect(l.records[0]).toMatchObject({ inconsistent: true, attestation: null });
    expect(a.intervals).toHaveLength(1);
    expect(a.intervals[0]?.isolation).toBeUndefined();
    expect(a.coverage).toMatchObject({ otherAccount: 0, attested: 0, unattested: 1 });
    // The same ledger assessed as B cannot make the run exclusive either.
    expect(attribute(rows, B).a.intervals[0]?.isolation).toBeUndefined();
  });

  test("duplicated launches use the earliest start and lose the attestation", () => {
    const rows = [started(), started({ at: T - 20 * MIN }), finished(), attested()];
    const { l, a } = attribute(rows, B);
    expect(l.records[0]).toMatchObject({
      startedAt: T - 20 * MIN,
      inconsistent: true,
      attestation: null,
    });
    expect(a.intervals).toHaveLength(1);
    expect(a.intervals[0]?.startedAt).toBe(T - 20 * MIN);
    expect(a.intervals[0]?.isolation).toBeUndefined();
  });

  test("duplicated completions leave the end unknown and the run attestation-free", () => {
    const rows = [started(), finished(), finished({ at: T + 2 * H }), attested()];
    const { l, a } = attribute(rows, B);
    expect(l.records[0]).toMatchObject({ status: "incomplete", endedAt: null, attestation: null });
    expect(a.intervals).toHaveLength(1);
    expect(a.intervals[0]?.endedAt).toBe(NOW);
    expect(a.intervals[0]?.isolation).toBeUndefined();
  });

  test("a launch recorded as both started and spawn-failed is treated as a run that happened", () => {
    const rows = [started({ type: "spawn-failed" }), started({ at: T + MIN }), finished()];
    const { l, a } = attribute(rows);
    expect(l.records[0]).toMatchObject({ inconsistent: true, startedAt: T, attestation: null });
    expect(l.records[0]?.status).not.toBe("spawn-failed");
    expect(a.intervals).toHaveLength(1);
  });

  test("a completion for a spawn failure leaves a run of unknown end, not a vanished one", () => {
    const { l, a } = attribute([started({ type: "spawn-failed" }), finished(), attested()]);
    expect(l.records[0]).toMatchObject({ status: "incomplete", endedAt: null, attestation: null });
    expect(a.intervals).toHaveLength(1);
    expect(a.intervals[0]?.endedAt).toBe(NOW);
  });

  test("a contradictory run cannot train and cannot hide from a hand-supplied exclusive row", () => {
    const rows = [
      finished({ subscription: B }),
      started({ subscription: B }),
      finished({ subscription: B }),
      attested({ subscription: B }),
    ];
    const l = read(...rows);
    const { intervals } = attributeIntervals(
      l.records,
      A,
      NOW,
      l.corruptEvents,
      l.inconsistentEvents
    );
    const hand = {
      workUnit: "hand0",
      provider: "anthropic",
      subscription: "current",
      model: "claude-opus",
      kind: "implementation",
      size: "m",
      startedAt: T,
      endedAt: T + H,
      isolation: "exclusive",
    };
    const r = buildProposalReport(
      {
        kind: "assessment",
        provider: "anthropic",
        assessedAt: NOW,
        observations: [
          {
            allowance: { limitId: "claude", scope: "shared", durationMinutes: WEEK },
            observedAt: NOW - 60_000,
            usedPercent: 40,
            resetAt: RESET,
            headroomPercent: 60,
          },
        ],
        plan: { observed: "pro", observedAt: NOW - 60_000 },
      },
      [
        { observedAt: T0, usedPercent: 0 },
        { observedAt: NOW - 60_000, usedPercent: 40 },
        { observedAt: T - 5 * MIN, usedPercent: 10 },
        { observedAt: T + H + 5 * MIN, usedPercent: 13 },
      ].map((x) => ({
        subscription: "sub-a",
        limitId: "claude",
        scope: "shared",
        durationMinutes: WEEK,
        receivedAt: x.observedAt,
        resetAt: RESET,
        planType: "pro",
        ...x,
      })),
      {
        provider: "anthropic",
        workload: { model: "claude-opus", kind: "implementation", size: "m" },
        intervals: [...intervals, hand],
      },
      NOW,
      { kind: "bound", subscription: "sub-a" }
    );
    expect(r.screening.eligible).toBe(0);
    expect(r.screening.rejected["tracked-overlap"]).toBeGreaterThan(0);
  });

  test("attesting a run whose stored events contradict each other is refused", async () => {
    const store = new MemoryStore();
    const log = new WorkerIntervalLog(store);
    run(log, 0, { attest: false });
    // A second completion that append would have refused, as a damaged file could hold.
    (store.all() as unknown as object[]).push(finished({ at: launch(0).at + 2 * H }));
    await expect(
      attestInterval(
        log,
        { intervalId: "w0", model: "claude-opus", from: T - MIN, to: T + 3 * H },
        { now: () => T + 4 * H, currentSubscription: async () => A }
      )
    ).rejects.toBeDefined();
  });

  describe("a contradiction in one run blocks exclusivity for an unrelated clean run", () => {
    const clean = () => [started(), finished(), attested()];
    const second = (o: { f?: object; a?: object } = {}) => {
      const id = { intervalId: "w1" };
      const t = T + 6 * H;
      return [
        started({ ...id, at: t }),
        finished({ ...id, at: t + H, ...o.f }),
        attested({
          ...id,
          at: t + H + 10 * MIN,
          from: t - 10 * MIN,
          to: t + H + 10 * MIN,
          ...o.a,
        }),
      ];
    };
    const cases: [string, object[]][] = [
      ["an attestation naming the wrong subscription", second({ a: { subscription: B } })],
      ["an attestation for the wrong model", second({ a: { model: "claude-sonnet-5-5" } })],
      ["an attestation that stops before the run ends", second({ a: { to: T + 6 * H + MIN } })],
      ["a completion stamped before its launch", second({ f: { at: T + 5 * H } })],
    ];
    for (const [name, other] of cases) {
      test(name, () => {
        const { l, a } = attribute([...clean(), ...other]);
        expect(l.records.some((r) => r.inconsistent)).toBe(true);
        expect(l.inconsistentEvents).toBe(1);
        expect(a.intervals.every((i) => i.isolation === undefined)).toBe(true);
      });
    }

    test("an inconsistent run always implies an anomaly, and no event is counted twice", () => {
      const ledgers: object[][] = [
        [started(), finished({ at: T - H }), attested()],
        [started(), started({ at: T - MIN }), finished(), attested()],
        [finished(), started(), finished(), attested()],
        [started(), attested(), finished()],
        [started({ type: "spawn-failed" }), finished(), attested()],
        [started(), finished(), finished({ at: T + 2 * H }), attested()],
        [started(), finished(), attested(), attested({ at: T + 2 * H })],
        [started(), finished({ outcome: "exited-nonzero" }), attested()],
      ];
      for (const rows of ledgers) {
        const l = read(...rows);
        expect(l.records.some((r) => r.inconsistent)).toBe(true);
        expect(l.inconsistentEvents).toBeGreaterThan(0);
        expect(l.inconsistentEvents).toBeLessThanOrEqual(rows.length);
      }
      expect(read(...clean()).inconsistentEvents).toBe(0);
    });
  });

  test("rows that fail validation still count as corrupt alongside", () => {
    const l = ledgerFromBodies([JSON.stringify(started()), "{nope", JSON.stringify(finished())]);
    expect(l).toMatchObject({ corruptEvents: 1, inconsistentEvents: 0 });
  });
});
