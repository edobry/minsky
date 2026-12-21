import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  buildProposalReport,
  type BindableAssessment,
  type HistoryReading,
  type ProposalInput,
} from "./demand-proposal";
import { SqliteWorkerEventStore } from "./sqlite-worker-interval-store";
import {
  captureWorker,
  readWorkerIntervals,
  type CaptureDeps,
  type SpawnedWorker,
  type WorkerMeta,
} from "./worker-interval-recorder";
import {
  WorkerIntervalError,
  WorkerIntervalLog,
  attributeIntervals,
  intervalsForDecision,
  type WorkerEvent,
  type WorkerEventBuilder,
  type WorkerEventStore,
  type WorkerLaunchInput,
} from "./worker-intervals";

const H = 3_600_000;
const T0 = Date.UTC(2026, 11, 1);
const NOW = T0 + 10 * 24 * H;
const RESET = T0 + 14 * 24 * H;
const WEEK = 10_080;
const A = "a".repeat(32);
const B = "b".repeat(32);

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
  isolation: "attested-exclusive",
  account: A,
  ...o,
});

/** One completed worker, an hour long, on account A unless overridden. */
function run(
  log: WorkerIntervalLog,
  i: number,
  o: { launch?: Partial<WorkerLaunchInput>; end?: Partial<{ account: string | null }> } = {}
) {
  const l = launch(i, o.launch);
  log.recordStarted(l);
  log.recordFinished({
    intervalId: l.intervalId,
    at: l.at + H,
    outcome: "exited-zero",
    account: A,
    ...o.end,
  });
}

describe("WorkerIntervalLog", () => {
  test("replaying a launch and a completion is a no-op", () => {
    const log = new WorkerIntervalLog(new MemoryStore());
    expect(log.recordStarted(launch(0))).toBe(true);
    expect(log.recordStarted(launch(0))).toBe(false);
    const fin = { intervalId: "w0", at: T0 + 7 * H, outcome: "exited-zero", account: A } as const;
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
    log.recordFinished({ intervalId: "w0", at: T0 + 7 * H, outcome: "exited-zero", account: A });
    expect(() =>
      log.recordFinished({ intervalId: "w0", at: T0 + 8 * H, outcome: "exited-zero", account: A })
    ).toThrow("already-finished");
  });

  test("a completion needs a launch and cannot precede it", () => {
    const log = new WorkerIntervalLog(new MemoryStore());
    const fin = { intervalId: "w0", at: T0, outcome: "exited-zero", account: A } as const;
    expect(() => log.recordFinished(fin)).toThrow("no-start");
    log.recordSpawnFailed(launch(0));
    expect(() => log.recordFinished(fin)).toThrow("no-start");
    log.recordStarted(launch(1));
    expect(() => log.recordFinished({ ...fin, intervalId: "w1", at: 1 })).toThrow(
      "finish-before-start"
    );
  });

  test("free text, unknown fields and secret-shaped ids are refused", () => {
    const log = new WorkerIntervalLog(new MemoryStore());
    const bad = (o: object) => () => log.recordStarted({ ...launch(0), ...o } as WorkerLaunchInput);
    expect(bad({ command: "claude -p secret" })).toThrow("malformed");
    expect(bad({ decisionId: "ghp_abcdef" })).toThrow("malformed");
    expect(bad({ model: "my model with spaces" })).toThrow("malformed");
    expect(bad({ account: "not-a-fingerprint" })).toThrow("malformed");
  });

  test("a spawn failure and an unfinished launch are distinct from a completed run", () => {
    const log = new WorkerIntervalLog(new MemoryStore());
    log.recordSpawnFailed(launch(0));
    log.recordStarted(launch(1));
    run(log, 2);
    expect(log.records().map((r) => r.status)).toEqual(["spawn-failed", "incomplete", "complete"]);
  });

  test("the sqlite store replays idempotently and refuses past its bound", () => {
    const log = new WorkerIntervalLog(new SqliteWorkerEventStore(new Database(":memory:"), 2));
    expect(log.recordStarted(launch(0))).toBe(true);
    expect(log.recordStarted(launch(0))).toBe(false);
    log.recordFinished({ intervalId: "w0", at: T0 + 7 * H, outcome: "signaled", account: null });
    expect(() => log.recordStarted(launch(1))).toThrow("ledger-full");
    expect(log.records()[0]).toMatchObject({ outcome: "signaled", accountAtEnd: null });
  });
});

describe("attributeIntervals", () => {
  const attribute = (fill: (log: WorkerIntervalLog) => void, current: string | null = A) => {
    const log = new WorkerIntervalLog(new MemoryStore());
    fill(log);
    return attributeIntervals(log.records(), current, NOW);
  };
  const isolation = (r: ReturnType<typeof attribute>) => r.intervals.map((i) => i.isolation);

  test("exclusivity needs the attestation, a clean exit and a verified, unchanged account", () => {
    const r = attribute((log) => {
      run(log, 0);
      run(log, 1, { launch: { isolation: "unattested" } });
      run(log, 2, { end: { account: B } });
      run(log, 3, { end: { account: null } });
      run(log, 4, { launch: { account: null }, end: { account: null } });
    });
    expect(isolation(r)).toEqual(["exclusive", undefined, undefined, undefined, undefined]);
    expect(r.coverage).toMatchObject({
      complete: 5,
      attestedExclusive: 4,
      unattested: 1,
      accountSwitched: 1,
      accountUnverified: 2,
      exclusivityInferredFromSilence: false,
    });
  });

  test("an unknown current account never yields exclusivity", () => {
    expect(isolation(attribute((log) => run(log, 0), null))).toEqual([undefined]);
  });

  test("work on a different verified account is left out and counted", () => {
    const r = attribute((log) => {
      run(log, 0, { launch: { account: B }, end: { account: B } });
      run(log, 1);
    });
    expect(r.intervals).toHaveLength(1);
    expect(r.coverage.otherAccount).toBe(1);
  });

  test("a failed worker and an unfinished one are never exclusive, and the latter runs to now", () => {
    const r = attribute((log) => {
      run(log, 0);
      log.recordStarted(launch(1));
      const l = launch(2);
      log.recordStarted(l);
      log.recordFinished({ intervalId: "w2", at: l.at + H, outcome: "exited-nonzero", account: A });
    });
    expect(isolation(r)).toEqual(["exclusive", undefined, undefined]);
    expect(r.intervals[1]?.endedAt).toBe(NOW);
    expect(r.coverage).toMatchObject({ incomplete: 1, notSuccessful: 1 });
  });

  test("a spawn failure draws on nothing and is not exported", () => {
    const r = attribute((log) => log.recordSpawnFailed(launch(0)));
    expect(r.intervals).toEqual([]);
    expect(r.coverage.spawnFailed).toBe(1);
  });

  test("cold start is an empty, honest report", () => {
    const r = attributeIntervals([], A, NOW);
    expect(r.intervals).toEqual([]);
    expect(r.coverage).toMatchObject({
      records: 0,
      spanStart: null,
      spanEnd: null,
      recordedMs: 0,
      exclusivityInferredFromSilence: false,
    });
  });

  test("coverage counts overlapping wall-clock time once", () => {
    const r = attribute((log) => {
      run(log, 0);
      run(log, 1, { launch: { at: T0 + 7 * H + 30 * 60_000 } });
    });
    // w0: 6h..7h, w1 (placed 30 min after w0's 7h end is not overlapping) -> two 1h spans
    expect(r.coverage.recordedMs).toBe(2 * H);
    const o = attribute((log) => {
      run(log, 0);
      run(log, 1, { launch: { at: T0 + 6 * H + 30 * 60_000 } });
    });
    expect(o.coverage.recordedMs).toBe(H + 30 * 60_000);
  });
});

describe("join by decision id", () => {
  test("returns only that decision's intervals, with no account material", () => {
    const log = new WorkerIntervalLog(new MemoryStore());
    run(log, 0, { launch: { decisionId: "d-1" } });
    run(log, 1, { launch: { decisionId: "d-2" } });
    log.recordStarted(launch(2, { decisionId: "d-1" }));
    const views = intervalsForDecision(log.records(), "d-1");
    expect(views.map((v) => [v.intervalId, v.status])).toEqual([
      ["w0", "complete"],
      ["w2", "incomplete"],
    ]);
    expect(views[0]).toMatchObject({
      durationMs: H,
      account: "verified-same",
      attribution: "unverified",
    });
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
      reading({ scope, observedAt: launch(i).at - 5 * 60_000, usedPercent: 10 }),
      reading({ scope, observedAt: launch(i).at + H + 5 * 60_000, usedPercent: 10 + delta }),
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
    current: string | null = A
  ) => {
    const log = new WorkerIntervalLog(new MemoryStore());
    fill(log);
    const { intervals } = attributeIntervals(log.records(), current, NOW);
    return buildProposalReport(assessment(scopes), history(rows, scopes), input(intervals), NOW, {
      kind: "bound",
      subscription: "sub-a",
    });
  };

  test("three recorded, attested runs become measured evidence with a holdout", () => {
    const r = report(
      (log) => [0, 1, 2, 3, 4].forEach((i) => run(log, i)),
      [0, 1, 2, 3, 4].flatMap((i) => brackets(i, 2 + (i % 2)))
    );
    expect(r.screening.eligible).toBe(5);
    expect(r.allowances[0]?.estimate).toMatchObject({ kind: "estimate", basis: "measured" });
    expect(r.holdout.kind).toBe("evaluated");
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
    const r = report((log) => run(log, 0, { end: { account: B } }), brackets(0, 3));
    expect(r.screening.eligible).toBe(0);
    expect(r.screening.rejected["unknown-overlap"]).toBe(1);
  });

  test("overlapping recorded runs exclude each other", () => {
    const r = report(
      (log) => {
        run(log, 0);
        run(log, 1, { launch: { at: launch(0).at + 30 * 60_000 } });
      },
      [
        ...brackets(0, 3),
        ...brackets(1, 3).map((x) => ({ ...x, observedAt: x.observedAt + 30 * 60_000 })),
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
    const r = report((log) => run(log, 0), [...brackets(0, 3, scopes)], scopes);
    expect(r.screening.derivedOutcomes).toBe(2);
    expect(r.allowances.map((a) => a.allowance.scope)).toEqual(["shared", "opus"]);
  });

  test("a plan change inside a run drops it", () => {
    const rows: HistoryReading[] = brackets(0, 3).map((x, i) =>
      i === 1 ? { ...x, planType: "team" as const } : x
    );
    const r = report((log) => run(log, 0), rows);
    expect(r.screening.eligible).toBe(0);
  });

  test("no records is a cold start that abstains", () => {
    const r = report(() => undefined, []);
    expect(r.screening.intervals).toBe(0);
    expect(r.allowances[0]?.estimate).toMatchObject({ kind: "abstain", reason: "no-data" });
    expect(r.holdout.kind).toBe("insufficient-data");
  });
});

describe("captureWorker", () => {
  const meta: WorkerMeta = {
    provider: "anthropic",
    model: "claude-opus",
    kind: "implementation",
    size: "m",
    decisionId: "d-1",
    exclusive: true,
  };

  function harness(
    exit: { code: number | null; signal: string | null } | "spawn-throws",
    o: { log?: WorkerIntervalLog | null; accounts?: (string | null)[] } = {}
  ) {
    const store = new MemoryStore();
    const log = o.log === undefined ? new WorkerIntervalLog(store) : o.log;
    const spawned: string[][] = [];
    const warns: string[] = [];
    const killed: string[] = [];
    const accounts = [...(o.accounts ?? [A, A])];
    let probes = 0;
    let clock = T0;
    let forward: (s: string) => void = () => undefined;
    const deps: CaptureDeps = {
      now: () => (clock += 1000),
      log,
      newId: () => "w-test",
      probeAccount: async () => {
        probes += 1;
        return accounts.shift() ?? null;
      },
      spawn: (argv) => {
        if (exit === "spawn-throws") throw new Error(`ENOENT ${argv.join(" ")}`);
        spawned.push([...argv]);
        const child: SpawnedWorker = {
          exited: new Promise((resolve) => setTimeout(() => resolve(exit), 10)),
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

  test("records a successful run with the worker's own argv untouched", async () => {
    const h = harness({ code: 0, signal: null });
    expect(await captureWorker(argv, meta, h.deps)).toBe(0);
    expect(h.spawned).toEqual([argv]);
    expect(h.store.all().map((e) => e.type)).toEqual(["started", "finished"]);
    expect(h.store.all()[0]).toMatchObject({
      decisionId: "d-1",
      account: A,
      isolation: "attested-exclusive",
    });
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

  test("without opt-in or valid labels the worker still runs and nothing is recorded", async () => {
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

  test("a changed or unverifiable account is kept as such", async () => {
    const h = harness({ code: 0, signal: null }, { accounts: [A, B] });
    await captureWorker(argv, meta, h.deps);
    expect(new WorkerIntervalLog(h.store).records()[0]).toMatchObject({
      accountAtStart: A,
      accountAtEnd: B,
    });
    const u = harness({ code: 0, signal: null }, { accounts: [null, A] });
    await captureWorker(argv, meta, u.deps);
    expect(new WorkerIntervalLog(u.store).records()[0]?.accountAtStart).toBeNull();
  });

  test("termination signals are forwarded to the worker", async () => {
    const h = harness({ code: 0, signal: null });
    const done = captureWorker(argv, meta, h.deps);
    await new Promise((resolve) => setTimeout(resolve, 2));
    h.forward()("SIGINT");
    await done;
    expect(h.killed).toEqual(["SIGINT"]);
  });

  test("reading with no file is a cold start and creates nothing", () => {
    expect(readWorkerIntervals({ stateDir: "/nonexistent-worker-interval-state-dir" })).toEqual([]);
  });
});
