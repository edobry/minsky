import { z } from "zod";

const CONTROL_SECONDS = 12;
const RECOVERY_SECONDS = 12;
// ps displays cumulative CPU in hundredths. Each endpoint can be off by one tick.
const DELTA_ERROR = 2 * 0.01;
const NOT_RESOLVED = "inconclusive";
const seconds = z.number().finite().nonnegative();
const label = z.string().regex(/^\S+$/);
const reading = z.strictObject({
  before: seconds,
  after: seconds,
  cpu: seconds,
  pid: z.number().int().positive(),
  lifetime: label,
  residentKiB: z.number().int().nonnegative(),
});
const worker = z.strictObject({
  // Identity comes from the observed worker, independently of its timing or slot.
  workerId: label,
  activation: z.enum(["ordinary", "clove", "fallback", "failed"]),
  start: seconds,
  ready: seconds,
  released: seconds,
  completed: z.boolean(),
});
const block = z.strictObject({
  arm: z.enum(["ordinary", "clove"]),
  workload: label,
  logicalCpus: z.number().int().positive(),
  hostIdle: z.boolean(),
  scheduledStart: seconds,
  window: seconds.positive(),
  requested: z.union([z.literal(1), z.literal(2)]),
  workers: z.array(worker).max(2),
  lead: reading,
  launch: reading,
  release: reading,
  endpoint: reading,
  trail: reading,
});
type Block = z.infer<typeof block>;
type Reading = z.infer<typeof reading>;
type Range = { low: number; high: number };
type Costs = { raw: number; leadAdjusted: number; meanAdjusted: number };

function midpoint(r: Reading) {
  return r.before + (r.after - r.before) / 2;
}

function interval(first: Reading, last: Reading) {
  return {
    low: last.before - first.after,
    high: last.after - first.before,
    observed: midpoint(last) - midpoint(first),
  };
}

function validateSamples(first: Block, second: Block) {
  const samples = (b: Block) => [b.lead, b.launch, b.release, b.endpoint, b.trail];
  const sequence = [...samples(first), ...samples(second)];
  const previous: Reading[] = [];
  for (const r of sequence) {
    if (r.pid !== first.lead.pid || r.lifetime !== first.lead.lifetime) return "process";
    if (r.before > r.after) return "bracket";
    const last = previous.at(-1);
    if (last && last.after > r.before) return "ordering";
    // There are only ten reads. Check all spans so adjacent intervals cannot
    // each claim the same time inside an intermediate sampling bracket.
    for (const start of previous) {
      const delta = r.cpu - start.cpu;
      const capacity = (r.after - start.before) * first.logicalCpus;
      // Compare the displayed endpoints directly. Subtracting 120 from
      // 160.02 rounds above 40.02, even though the boundary is inclusive.
      if (!Number.isFinite(capacity) || delta < 0 || r.cpu > start.cpu + (capacity + DELTA_ERROR)) {
        return "counter";
      }
    }
    previous.push(r);
  }
  return undefined;
}

function overlap(b: Block) {
  if (b.requested === 1) return 0;
  return Math.min(...b.workers.map((w) => w.released)) - Math.max(...b.workers.map((w) => w.start));
}

// Check the recorded deadline on the clock that supplied the readings. Subtracting
// two independently rounded timestamps can turn exactly 12 seconds into a shorter interval.
function covers(start: number, end: number, duration: number) {
  const deadline = start + duration;
  return deadline > start && end >= deadline;
}

function validateWork(b: Block) {
  if (!b.hostIdle) return "busy";
  if (b.requested !== b.workers.length) return "count";
  if (new Set(b.workers.map((w) => w.workerId)).size !== b.requested) return "duplicate-worker";
  for (const w of b.workers) {
    if (!w.completed) return "incomplete";
    if (w.activation !== b.arm) return "activation";
    if (
      w.start < b.launch.after ||
      w.start > w.ready ||
      w.ready > w.released ||
      w.released > b.release.before
    )
      return "worker-times";
  }
  if (b.requested === 2 && overlap(b) <= 0) return "overlap";
  const targetEnd = b.scheduledStart + b.window;
  const lastRelease = Math.max(...b.workers.map((w) => w.released));
  if (
    !Number.isFinite(targetEnd) ||
    !covers(lastRelease, Math.min(b.endpoint.before, targetEnd), RECOVERY_SECONDS)
  ) {
    return "recovery";
  }
  // Neither sampling bracket counts as proven idle coverage.
  if (
    !covers(b.lead.after, b.launch.before, CONTROL_SECONDS) ||
    !covers(b.endpoint.after, b.trail.before, CONTROL_SECONDS)
  )
    return "control";
  if (interval(b.launch, b.endpoint).low <= 0) return "window";
  return undefined;
}

function rate(first: Reading, last: Reading) {
  const elapsed = interval(first, last);
  const delta = last.cpu - first.cpu;
  return {
    durationLow: elapsed.low,
    observed: delta / elapsed.observed,
    low: Math.max(0, delta - DELTA_ERROR) / elapsed.high,
    high: (delta + DELTA_ERROR) / elapsed.low,
  };
}

function distance(r: Reading, target: number) {
  return Math.max(Math.abs(r.before - target), Math.abs(r.after - target));
}

function measure(b: Block) {
  const lead = rate(b.lead, b.launch);
  const trail = rate(b.endpoint, b.trail);
  const span = interval(b.launch, b.endpoint);
  const elapsed = span.observed;
  const raw = b.endpoint.cpu - b.launch.cpu;
  const leadAdjusted = raw - elapsed * lead.observed;
  const meanAdjusted = raw - (elapsed * (lead.observed + trail.observed)) / 2;

  // Any thread may run during either displaced boundary. Use the furthest possible
  // endpoint in each bracket, even when the two displacements would cancel in elapsed.
  const displacement =
    distance(b.launch, b.scheduledStart) + distance(b.endpoint, b.scheduledStart + b.window);
  // Allow for cancellation of large cumulative readings and clock offsets as
  // well as the finite precision of the arithmetic near a zero comparison.
  // A rate computed from a short control applies to the whole window. Reserve
  // rounding error at both scales, including the largest possible ratio.
  const longest = Math.max(span.high, b.window);
  const amplification = longest / Math.min(lead.durationLow, trail.durationLow);
  const scale = b.trail.cpu + b.logicalCpus * b.trail.after;
  const slack = 16 * Number.EPSILON * scale * (1 + amplification);
  const error = DELTA_ERROR + b.logicalCpus * displacement + slack;
  const rawLow = raw - error;
  const rawHigh = raw + error;
  const low = rawLow - longest * Math.max(lead.high, trail.high);
  const high = rawHigh - Math.min(span.low, b.window) * Math.min(lead.low, trail.low);
  const latency =
    Math.max(...b.workers.map((w) => w.released)) - Math.min(...b.workers.map((w) => w.start));
  return {
    raw,
    leadAdjusted,
    meanAdjusted,
    elapsed,
    latency,
    overlap: overlap(b),
    leadRate: lead.observed,
    trailRate: trail.observed,
    rawLow,
    rawHigh,
    low,
    high,
  };
}

// The smallest difference uses B's lowest cost and A's highest. Correlated
// background drift cannot be assumed just because the two arms ran close together.
function difference(a: Range, b: Range): Range {
  return { low: b.low - a.high, high: b.high - a.low };
}

function direction(raw: Range, adjusted: Range, delta: Costs) {
  const bounds = [...Object.values(raw), ...Object.values(adjusted), ...Object.values(delta)];
  if (Math.max(...bounds) < 0) return "lower";
  if (Math.min(...bounds) > 0) return "higher";
  return NOT_RESOLVED;
}

/** Replay two consecutive warm blocks in observation order. No extrapolation to other pairs. */
export function compareCloveCpu(first: unknown, second: unknown) {
  const attempts = [first, second] as const;
  const invalid = (reason: string) =>
    ({
      attempts,
      direction: NOT_RESOLVED,
      reasons: [reason],
      measurements: null,
    }) as const;
  const inputs = z.tuple([block, block]).safeParse(attempts);
  if (!inputs.success) {
    // Point to the first malformed observation without echoing any supplied data.
    const [index, ...field] = inputs.error.issues[0]?.path ?? [];
    const position = index === 0 ? "first" : "second";
    return invalid(`invalid ${[position, ...field].join(".")}`);
  }
  const [x, y] = inputs.data;
  if (x.arm === y.arm) return invalid("arm");
  if (
    x.workload !== y.workload ||
    x.requested !== y.requested ||
    x.logicalCpus !== y.logicalCpus ||
    x.window !== y.window
  )
    return invalid("unmatched");
  const problem = validateSamples(x, y) ?? validateWork(x) ?? validateWork(y);
  if (problem) return invalid(problem);

  const a = measure(x.arm === "ordinary" ? x : y);
  const b = measure(x.arm === "clove" ? x : y);
  const delta = {
    raw: b.raw - a.raw,
    leadAdjusted: b.leadAdjusted - a.leadAdjusted,
    meanAdjusted: b.meanAdjusted - a.meanAdjusted,
  };
  const raw = difference({ low: a.rawLow, high: a.rawHigh }, { low: b.rawLow, high: b.rawHigh });
  const envelope = difference(a, b);
  const perWorker = {
    raw: delta.raw / x.requested,
    leadAdjusted: delta.leadAdjusted / x.requested,
    meanAdjusted: delta.meanAdjusted / x.requested,
  };
  const measurements = { ordinary: a, clove: b, delta, perWorker, raw, envelope };
  if (!Object.values(measurements).every((row) => Object.values(row).every(Number.isFinite))) {
    return invalid("arithmetic");
  }
  const verdict = direction(raw, envelope, delta);
  return {
    attempts,
    direction: verdict,
    reasons: verdict === NOT_RESOLVED ? ["sensitivity"] : [],
    measurements,
  };
}
