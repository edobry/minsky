import { expect, test } from "bun:test";
import { compareCloveCpu } from "./clove-paired-results";

const ORDINARY = "ordinary";
const CLOVE = "clove";
const UNKNOWN = "inconclusive";
const CONTROL = 12;
const SINGLE_WINDOW = 34;
const PAIR_WINDOW = 57.907;
const FIRST = 20;
const SECOND = 120;

function block(arm: "ordinary" | "clove", at: number, cpu: number, count = 1) {
  const window = count === 1 ? SINGLE_WINDOW : PAIR_WINDOW;
  const worker = (workerId: string, offset: number) => ({
    workerId,
    activation: arm as string,
    start: at + offset,
    ready: at + offset + 3,
    released: at + offset + 8,
    completed: true,
  });
  const sample = (offset: number, consumed: number) => ({
    before: at + offset,
    after: at + offset,
    cpu: at + consumed,
    pid: 73,
    lifetime: "boot1:daemon1",
    residentKiB: 4096,
  });
  return {
    arm,
    workload: "baseline/update-1",
    logicalCpus: 4,
    hostIdle: true,
    scheduledStart: at,
    window,
    requested: count,
    workers: count === 1 ? [worker("one", 0)] : [worker("one", 0), worker("two", 1.907)],
    lead: sample(-CONTROL, -6),
    launch: sample(0, 0),
    release: sample(10, 10),
    endpoint: sample(window, cpu),
    trail: sample(window + CONTROL, cpu + 6),
  };
}

function workerAt(input: ReturnType<typeof block>, index: number) {
  const worker = input.workers[index];
  if (!worker) throw new Error(`Missing fixture worker ${index}`);
  return worker;
}

const ordinary = () => block(ORDINARY, FIRST, 24);
const clove = () => block(CLOVE, SECOND, 20);

test.each([true, false])("the sign is Clove minus ordinary in either order (AB %s)", (ab) => {
  const a = block(ORDINARY, ab ? FIRST : SECOND, 24);
  const b = block(CLOVE, ab ? SECOND : FIRST, 20);
  const inputs = (ab ? [a, b] : [b, a]) as [typeof a, typeof b];
  const original = structuredClone(inputs);
  const result = compareCloveCpu(...inputs);
  expect(inputs).toEqual(original);
  expect(result.attempts).toEqual(original);
  expect(result.direction).toBe("lower");
  expect(result.reasons).toEqual([]);
  const m = result.measurements;
  expect(m?.ordinary).toMatchObject({
    raw: 24,
    leadRate: 0.5,
    trailRate: 0.5,
    leadAdjusted: 7,
    meanAdjusted: 7,
    elapsed: SINGLE_WINDOW,
    latency: 8,
  });
  expect(m?.clove).toMatchObject({ raw: 20, leadAdjusted: 3, meanAdjusted: 3 });
  expect(m?.delta).toEqual({ raw: -4, leadAdjusted: -4, meanAdjusted: -4 });
  // Four displayed endpoints per difference plus the two rate estimates.
  const width = 0.04 * (1 + SINGLE_WINDOW / CONTROL);
  expect(m?.envelope.low).toBeCloseTo(-4 - width, 9);
  expect(m?.envelope.high).toBeCloseTo(-4 + width, 9);
});

test("consecutive sampling brackets can touch but cannot overlap across blocks", () => {
  const a = ordinary();
  const b = clove();
  b.lead.before = a.trail.after;
  expect(compareCloveCpu(a, b).measurements).not.toBeNull();

  b.lead.before -= 1;
  const result = compareCloveCpu(a, b);
  expect(result.reasons).toEqual(["ordering"]);
  expect(result.direction).toBe(UNKNOWN);
  expect(result.measurements).toBeNull();
  expect(result.attempts).toEqual([a, b]);
});

test("a trailing-rate reversal remains visible, with no claim of a saving", () => {
  const b = clove();
  b.trail.cpu = b.endpoint.cpu + 2.4;
  const result = compareCloveCpu(ordinary(), b);
  expect(result.direction).toBe(UNKNOWN);
  expect(result.measurements?.delta.leadAdjusted).toBe(-4);
  expect(result.measurements?.delta.meanAdjusted).toBeCloseTo(1.1, 9);
  expect(result.measurements?.clove.trailRate).toBeCloseTo(0.2, 9);
});

test("independent control extremes can cross zero while all point differences agree", () => {
  const a = ordinary();
  const b = clove();
  // Both trailing rates rise equally. A's high rate and B's low rate erase the saving.
  a.trail.cpu += 2;
  b.trail.cpu += 2;
  const result = compareCloveCpu(a, b);
  expect(result.measurements?.delta.meanAdjusted).toBeCloseTo(-4, 9);
  expect(result.measurements?.envelope.high).toBeGreaterThan(0);
  expect(result.direction).toBe(UNKNOWN);
});

test("display resolution, read brackets and displacement can each erase a difference", () => {
  expect(compareCloveCpu(ordinary(), block(CLOVE, SECOND, 23.99)).direction).toBe(UNKNOWN);
  const wide = clove();
  // Keep a full twelve seconds of control even for the earliest launch reading.
  wide.lead.before -= 1.5;
  wide.lead.after -= 1.5;
  wide.launch.before -= 1.5;
  const displaced = clove();
  displaced.scheduledStart -= 1;
  const control = clove();
  // A five-second bracket leaves all three point differences negative.
  // Only the possible control durations extend the upper bound past zero.
  control.lead.before -= 5;
  const varying = compareCloveCpu(ordinary(), control);
  expect(varying.measurements?.delta.raw).toBeLessThan(0);
  expect(varying.measurements?.delta.leadAdjusted).toBeLessThan(0);
  expect(varying.measurements?.delta.meanAdjusted).toBeLessThan(0);
  expect(varying.measurements?.envelope.high).toBeGreaterThan(0);
  for (const observation of [wide, displaced, control]) {
    const result = compareCloveCpu(ordinary(), observation);
    expect(result.direction).toBe(UNKNOWN);
    expect(result.reasons.length).toBeGreaterThan(0);
    expect(result.reasons).toEqual(["sensitivity"]);
  }
});

test("a wide intermediate reading cannot spend the same CPU time twice", () => {
  // Both adjacent deltas fit separately (50 in 14 s, 95 in 26 s). The complete
  // observation would need 145 CPU seconds on four CPUs in just 34 seconds.
  const b = block(CLOVE, SECOND, 145);
  b.release = { ...b.release, before: SECOND + 8, after: SECOND + 14, cpu: SECOND + 50 };
  const result = compareCloveCpu(ordinary(), b);
  expect(result.reasons).toEqual(["counter"]);
  expect(result.direction).toBe(UNKNOWN);
  expect(result.measurements).toBeNull();
});

test("negative adjusted samples are preserved, and higher CPU is reportable", () => {
  const result = compareCloveCpu(block(ORDINARY, FIRST, 12), clove());
  expect(result.measurements?.ordinary.meanAdjusted).toBe(-5);
  expect(result.direction).toBe("higher");
});

test("repeating a completed worker cannot satisfy a two-worker request", () => {
  const a = block(ORDINARY, FIRST, 24, 2);
  const b = block(CLOVE, SECOND, 20, 2);
  b.workers[1] = { ...workerAt(b, 0) };
  const result = compareCloveCpu(a, b);
  expect(result.direction).toBe(UNKNOWN);
  expect(result.reasons).toEqual(["duplicate-worker"]);
  expect(result.measurements).toBeNull();
  expect(result.attempts).toEqual([a, b]);
});

test("observed identity distinguishes workers even when their recorded times match", () => {
  const a = block(ORDINARY, FIRST, 24, 2);
  const b = block(CLOVE, SECOND, 20, 2);
  const first = workerAt(a, 0);
  workerAt(a, 1).workerId = first.workerId;
  const duplicate = compareCloveCpu(a, b);
  expect(duplicate.reasons).toEqual(["duplicate-worker"]);
  expect(duplicate.measurements).toBeNull();

  a.workers[1] = { ...first, workerId: "two" };
  expect(compareCloveCpu(a, b).measurements?.perWorker.raw).toBe(-2);
});

test("per-worker estimates require both real workers to finish and overlap", () => {
  const a = block(ORDINARY, FIRST, 24, 2);
  const b = block(CLOVE, SECOND, 20, 2);
  const result = compareCloveCpu(a, b);
  expect(result.measurements?.perWorker.raw).toBe(-2);
  expect(result.measurements?.clove.overlap).toBeCloseTo(6.093, 8);
  // A stagger was requested but the second worker never overlapped the first.
  const second = workerAt(b, 1);
  second.start = SECOND + 8;
  second.ready = SECOND + 9;
  const serial = compareCloveCpu(a, b);
  expect(serial.direction).toBe(UNKNOWN);
  expect(serial.reasons).toEqual(["overlap"]);
  expect(serial.measurements).toBeNull();
  expect(serial.attempts).toEqual([a, b]);
});

test("incomplete, ambiguous and physically inconsistent evidence stays inconclusive", () => {
  const b = clove();
  const first = workerAt(b, 0);
  const worker = (patch: Partial<typeof first>) => [{ ...first, ...patch }];
  const noTrail = { ...b, trail: undefined };
  const invalid: [unknown, string][] = [
    [noTrail, "invalid second.trail"],
    [{ ...b, arm: ORDINARY }, "arm"],
    [{ ...b, hostIdle: false }, "busy"],
    [{ ...b, workload: "unmatched" }, "unmatched"],
    [{ ...b, window: 30 }, "unmatched"],
    [{ ...b, logicalCpus: 0 }, "invalid second.logicalCpus"],
    // Changing the request mismatches the pair. Missing actual work is a count failure.
    [{ ...b, requested: 2 }, "unmatched"],
    [{ ...b, workers: [] }, "count"],
    [{ ...b, workers: worker({ workerId: "" }) }, "invalid second.workers.0.workerId"],
    [{ ...b, workers: [{ ...first, workerId: undefined }] }, "invalid second.workers.0.workerId"],
    [{ ...b, workers: worker({ completed: false }) }, "incomplete"],
    [{ ...b, workers: worker({ activation: "fallback" }) }, "activation"],
    [{ ...b, workers: worker({ ready: SECOND - 1 }) }, "worker-times"],
    [{ ...b, launch: { ...b.launch, pid: 74 } }, "process"],
    [{ ...b, release: { ...b.release, lifetime: "another" } }, "process"],
    [{ ...b, endpoint: { ...b.endpoint, cpu: b.release.cpu - 1 } }, "counter"],
    [{ ...b, release: { ...b.release, cpu: Number.NaN } }, "invalid second.release.cpu"],
    [
      { ...b, endpoint: { ...b.endpoint, after: Number.POSITIVE_INFINITY } },
      "invalid second.endpoint.after",
    ],
    [{ ...b, lead: { ...b.lead, after: SECOND } }, "control"],
    [{ ...b, trail: b.endpoint }, "control"],
    [{ ...b, trail: { ...b.trail, cpu: Number.MAX_VALUE } }, "counter"],
    [{ ...b, launch: { ...b.launch, before: SECOND + 1 } }, "bracket"],
    [{ ...b, delta: -400 }, "invalid second"],
    [undefined, "invalid second"],
    [{ ...b, release: { ...b.release, before: SECOND - 1 } }, "ordering"],
  ];
  for (const [input, reason] of invalid) {
    const a = ordinary();
    const result = compareCloveCpu(a, input);
    expect(result.direction).toBe(UNKNOWN);
    expect(result.reasons).toEqual([reason]);
    expect(result.attempts).toEqual([a, input]);
    expect(result.measurements).toBeNull();
  }
});

test("a malformed attempt names the reading to inspect without quoting its value", () => {
  const b = clove();
  const missing = compareCloveCpu(ordinary(), { ...b, trail: undefined });
  expect(missing.reasons).toEqual(["invalid second.trail"]);
  const broken = { ...b, release: { ...b.release, cpu: Number.NaN } };
  const badCounter = compareCloveCpu(ordinary(), broken);
  expect(badCounter.reasons).toEqual(["invalid second.release.cpu"]);
  const badTime = { ...ordinary(), lead: { ...ordinary().lead, after: -1 } };
  expect(compareCloveCpu(badTime, b).reasons).toEqual(["invalid first.lead.after"]);
});

test("a control that may have been shorter than twelve seconds is refused", () => {
  // The other end of each bracket still allows the full twelve seconds.
  const lead = clove();
  lead.lead.after += 0.5;
  const trail = clove();
  trail.trail.before -= 0.5;
  for (const b of [lead, trail]) {
    expect(compareCloveCpu(ordinary(), b).reasons).toEqual(["control"]);
  }
});

test("work must start after the launch read and be released before the release read", () => {
  const launch = clove();
  launch.launch.after += 0.25;
  const release = clove();
  release.release.before = SECOND + 7;
  for (const b of [launch, release]) {
    expect(compareCloveCpu(ordinary(), b).reasons).toEqual(["worker-times"]);
  }
});

test("rounding cannot turn an envelope that touches zero into a saving", () => {
  // By hand: -4.04 raw, +0.04 display error, +1200 * 0.04 / 12 for the rates = 0.
  const window = 1200;
  const long = (arm: "ordinary" | "clove", at: number, base: number, raw: number) => {
    const b = block(arm, at, 24);
    const cpu = (offset: number) => Number((base + offset).toFixed(2));
    const sample = (offset: number, consumed: number) => ({
      ...b.launch,
      before: at + offset,
      after: at + offset,
      cpu: cpu(consumed),
    });
    return {
      ...b,
      window,
      lead: sample(-CONTROL, 0),
      launch: sample(0, 6),
      release: sample(10, 10),
      endpoint: sample(window, 6 + raw),
      trail: sample(window + CONTROL, 12 + raw),
    };
  };
  const directions = Array.from({ length: 100 }, (_, i) => {
    const base = 114390 + i / 100;
    const a = long(ORDINARY, FIRST, base, 604.04);
    const result = compareCloveCpu(a, long(CLOVE, 2000, base + 700, 600));
    expect(result.reasons).toEqual(["sensitivity"]);
    expect(result.measurements?.envelope.low).toBeLessThan(0);
    expect(result.measurements?.envelope.high).toBeGreaterThanOrEqual(0);
    return result.direction;
  });
  expect(directions.filter((d) => d !== UNKNOWN)).toEqual([]);
});

test("a late release cannot reclaim a fixed window by extending the observation", () => {
  const b = clove();
  workerAt(b, 0).released = SECOND + 24;
  b.release = { ...b.release, before: SECOND + 24, after: SECOND + 24 };
  b.endpoint.before += 2;
  b.endpoint.after += 2;
  b.trail.before += 2;
  b.trail.after += 2;
  const result = compareCloveCpu(ordinary(), b);
  expect(result.direction).toBe(UNKNOWN);
  expect(result.reasons).toContain("recovery");
});

test("a long observation cannot amplify rounding in the idle controls into a saving", () => {
  // Each control delta is multiplied by 100. The upper B minus A bound is
  // (600.02 - 100 * 6.12) - (601.02 - 100 * 6.13) = 0 in decimal seconds.
  const a = block(ORDINARY, FIRST, 24);
  const b = block(CLOVE, 2000, 20);
  for (const arm of [a, b]) {
    arm.window = 1200;
    arm.endpoint.before = arm.endpoint.after = arm.scheduledStart + arm.window;
    arm.trail.before = arm.trail.after = arm.endpoint.after + CONTROL;
  }
  [a.lead.cpu, a.launch.cpu, a.release.cpu, a.endpoint.cpu, a.trail.cpu] = [
    114390.07, 114396.18, 114400, 114997.22, 115002.22,
  ];
  [b.lead.cpu, b.launch.cpu, b.release.cpu, b.endpoint.cpu, b.trail.cpu] = [
    115100.18, 115106.32, 115110, 115706.32, 115713.32,
  ];
  const result = compareCloveCpu(a, b);
  expect(result.measurements?.envelope.high).toBeGreaterThanOrEqual(0);
  expect(result.direction).toBe(UNKNOWN);
  expect(result.reasons).toEqual(["sensitivity"]);
});

test("a control ending exactly at its decimal deadline counts, an early one does not", () => {
  const b = block(CLOVE, 2052.7, 20);
  // Use separate clock readings on opposite sides of 2048, not a derived duration.
  b.lead.before = b.lead.after = 2040.7;
  expect(compareCloveCpu(ordinary(), b).direction).toBe("lower");
  b.lead.after = 2040.700000000001;
  expect(compareCloveCpu(ordinary(), b).reasons).toEqual(["control"]);
});

test("a counter delta at the display precision boundary is physically possible", () => {
  const b = block(CLOVE, SECOND, 50);
  // Four CPUs for ten seconds plus one hundredth of display error per endpoint.
  b.release.cpu = 160.02;
  expect(compareCloveCpu(ordinary(), b).direction).toBe("higher");
  b.release.cpu = 160.03;
  expect(compareCloveCpu(ordinary(), b).reasons).toEqual(["counter"]);
});

test("finite timestamps whose displacement overflows cannot support a direction", () => {
  const b = clove();
  b.scheduledStart = Number.MAX_VALUE;
  const result = compareCloveCpu(ordinary(), b);
  expect(result.reasons).toEqual(["arithmetic"]);
  expect(result.measurements).toBeNull();
  expect(result.direction).toBe(UNKNOWN);
});
