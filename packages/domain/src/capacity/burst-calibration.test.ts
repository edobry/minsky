import { describe, expect, test } from "bun:test";
import { evaluateBursts, receiptCandidates, type BurstGroup } from "./burst-calibration";
import { CODEX_SESSION_LOG_SOURCE } from "./codex-source";
import type { QuotaObservation } from "./history-store";

const second = 1_000;
const minute = 60_000;
const end = 600 * minute;
const sessionA = `${"a".repeat(8)}-0000-4000-8000-000000000001`;
const sessionB = `${"b".repeat(8)}-0000-4000-8000-000000000002`;

/** Times are in seconds; receipt defaults to the observation (zero lag). */
function row(
  sec: number,
  usedPercent: number | null,
  override: Partial<QuotaObservation> = {}
): QuotaObservation {
  return {
    provider: "openai",
    source: CODEX_SESSION_LOG_SOURCE,
    scope: "none",
    limitId: "codex",
    durationMinutes: 300,
    accountRef: `oa_${"a".repeat(32)}`,
    sessionRef: sessionA,
    observedAt: sec * second,
    receivedAt: sec * second,
    resetAt: 400 * minute,
    share: null,
    epoch: null,
    usedPercent,
    ...override,
  };
}

/** `original` with every read of a field reported: what a pass over the rows does. */
function counted(original: QuotaObservation, onRead: () => void): QuotaObservation {
  const fields = Object.entries(original).map(([key, value]) => [
    key,
    { enumerable: true, get: () => (onRead(), value) },
  ]);
  return Object.defineProperties({}, Object.fromEntries(fields)) as QuotaObservation;
}

function group(
  rows: QuotaObservation[],
  options: { basis?: "receipt" | "observed"; cutoff?: number } = {}
): BurstGroup {
  const report = evaluateBursts(rows, options.cutoff ?? end);
  const found = report.groups.find((g) => g.basis === (options.basis ?? "receipt"));
  if (!found) throw new Error("missing group");
  return found;
}
const rule = (g: BurstGroup, id: string, variant: "break" | "skip" = "break") =>
  g.variants[variant].rules[id as "static-80"].outcomes;

describe("burst calibration", () => {
  test("cold-start burst warns without trend warmup and is credited once", () => {
    // Burst from the very first readings of the window, then exhaustion 20 minutes later.
    const rows = [
      row(0, 40),
      row(30, 48),
      row(60, 58),
      row(90, 60),
      row(1200, 100),
      row(1230, 100),
    ];
    const g = group(rows);
    expect(g.episodes).toBe(1);
    expect(rule(g, "rise-5pp-60s")).toMatchObject({ hits: 1, early: 0, misses: 0, warned: 1 });
    expect(rule(g, "rise-5pp-60s").leadMinutes.mean).toBeCloseTo(19.5 - 0, 0);
    expect(rule(g, "static-80")).toMatchObject({ misses: 1, hits: 0 });
    // Repeated qualifying readings never add credit.
    const more = [...rows.slice(0, 4), row(100, 70), row(110, 82), ...rows.slice(4)];
    expect(rule(group(more), "rise-5pp-60s")).toMatchObject({ hits: 1, warned: 1 });
  });

  test("a warning more than the outcome horizon before exhaustion is early, not a hit", () => {
    const rows = [row(0, 40), row(30, 50), row(3000, 100)];
    expect(rule(group(rows), "rise-10pp-120s")).toMatchObject({ early: 1, hits: 0, misses: 0 });
  });

  test("a late warning is reported separately from a useful one", () => {
    const rows = [row(0, 40), row(30, 50), row(60, 70), row(300, 100)];
    expect(rule(group(rows), "rise-10pp-120s")).toMatchObject({ late: 1, hits: 0 });
  });

  test("sparse sampling is unscorable rather than a miss for rise rules", () => {
    const rows = [row(0, 40), row(600, 60), row(1200, 100)];
    const g = group(rows);
    expect(rule(g, "rise-5pp-60s")).toMatchObject({ misses: 0, unscorable: { cadence: 1 } });
    expect(rule(g, "rise-10pp-120s")).toMatchObject({ misses: 0, unscorable: { cadence: 1 } });
    // A prior reading exists, so a static 80% miss is genuine.
    expect(rule(g, "static-80")).toMatchObject({ misses: 1 });
    expect(g.gaps).toMatchObject({ within600s: 2, within60s: 0, over600s: 0 });
  });

  test("an exhaustion with no earlier reading is unscorable for every rule", () => {
    const g = group([row(0, 100)]);
    for (const id of ["static-80", "rise-5pp-60s", "rise-10pp-120s"])
      expect(rule(g, id)).toMatchObject({ misses: 0, unscorable: { cadence: 1 } });
  });

  test("false alarm needs a verified follow-up; otherwise pending, expired or sparse", () => {
    const base = [row(0, 70), row(30, 82)];
    // Follow-up reading after the horizon below full: false alarm, counted once.
    const verified = group([...base, row(60, 83), row(1860, 84)]);
    expect(rule(verified, "static-80")).toMatchObject({ falseAlarms: 1, warned: 1 });
    // Horizon not yet elapsed at the cutoff.
    expect(rule(group(base, { cutoff: 20 * minute }), "static-80")).toMatchObject({ pending: 1 });
    // No follow-up reading near the horizon.
    expect(rule(group([...base, row(5000, 84)]), "static-80")).toMatchObject({
      unscorable: { sparse: 1 },
    });
    // The window expires before the horizon ends.
    const expiring = { resetAt: 20 * minute };
    expect(rule(group([row(0, 70, expiring), row(30, 82, expiring)]), "static-80")).toMatchObject({
      unscorable: { expired: 1 },
    });
  });

  test("a quiet window is a true negative only with late coverage", () => {
    const options = { resetAt: 100 * minute };
    const covered = group([row(0, 10, options), row(5700, 12, options)], { cutoff: 7000 * second });
    expect(rule(covered, "static-80")).toMatchObject({ trueNegatives: 1 });
    const open = group([row(0, 10), row(30, 12)], { cutoff: 100 * minute });
    expect(rule(open, "static-80")).toMatchObject({ pending: 1 });
  });

  test("true reset starts a new episode and never counts across the boundary", () => {
    const rows = [
      row(0, 70),
      row(30, 78),
      row(60, 100, { resetAt: 400 * minute }),
      row(90, 5, { resetAt: 700 * minute }),
      row(120, 8, { resetAt: 700 * minute }),
    ];
    const g = group(rows, { cutoff: 900 * minute });
    expect(g.episodes).toBe(2);
    expect(g.evidence.resetChanges).toBe(1);
    expect(g.evidence.drops.total).toBe(1);
    expect(g.evidence.drops.withResetChange).toBe(1);
    expect(rule(g, "rise-5pp-60s").warned).toBe(1);
  });

  test("interleaved stale snapshots are measured as drops at session switches", () => {
    const rows = [
      row(0, 50),
      row(20, 56, { sessionRef: sessionB }),
      row(40, 51, { sessionRef: sessionA }), // stale snapshot from another session
      row(60, 52, { sessionRef: sessionA }),
      row(80, 58, { sessionRef: sessionB }),
      row(100, 52, { sessionRef: sessionA, receivedAt: 100 * second }),
    ];
    const g = group(rows);
    expect(g.evidence.drops).toMatchObject({ total: 2, sessionSwitch: 2, sameSession: 0 });
    // Strict policy re-anchors on the drop; lenient policy ignores it as stale.
    expect(g.variants.break.skippedDrops).toBe(0);
    // Lenient policy treats anything below the high-water mark as stale.
    expect(g.variants.skip.skippedDrops).toBe(3);
    // Evidence is conservative: neither variant manufactures a warning from the drop itself.
    expect(rule(g, "rise-5pp-60s", "break").warned).toBeLessThanOrEqual(1);
  });

  test("ambiguity changes outcomes between variants and is reported", () => {
    // 50 -> 56 (burst) is the only rise; a drop then a rebound would be a second rise if drops re-anchor.
    const rows = [row(0, 50), row(20, 56), row(40, 49), row(60, 55)];
    const g = group(rows);
    expect(rule(g, "rise-5pp-60s", "break").warned).toBe(1);
    expect(rule(g, "rise-5pp-60s", "skip").warned).toBe(1);
    // Drop within one session is classified separately.
    expect(g.evidence.drops.sameSession).toBe(1);
  });

  test("duplicates collapse and disputed copies are excluded rather than trusted", () => {
    const pair = [row(0, 40), row(30, 48)];
    const dup = group([...pair, row(30, 48, { sessionRef: sessionB })]);
    expect(dup.evidence.duplicates).toBe(1);
    expect(rule(dup, "rise-5pp-60s")).toMatchObject({ warned: 1 });
    const disputed = group([...pair, row(30, 60, { sessionRef: sessionB })]);
    expect(disputed.evidence.disputed).toBe(1);
    expect(rule(disputed, "rise-5pp-60s").warned).toBe(0);
  });

  test("reset drift is reported and breaks the baseline chain without a new episode", () => {
    const rows = [
      row(0, 40, { resetAt: 400 * minute }),
      row(30, 50, { resetAt: 400 * minute + 5 * second }),
    ];
    const g = group(rows);
    expect(g.episodes).toBe(1);
    expect(g.evidence.resetDrift).toBe(1);
    expect(rule(g, "rise-5pp-60s").warned).toBe(0);
  });

  test("older reset windows and out-of-order readings are stale, not used", () => {
    const rows = [
      row(0, 40),
      row(60, 42),
      row(30, 90, { receivedAt: 61 * second }),
      row(70, 90, { resetAt: 300 * minute }),
    ];
    const g = group(rows);
    expect(g.evidence.stale).toBe(1);
    expect(g.evidence.staleReset).toBe(1);
    expect(rule(g, "static-80").warned).toBe(0);
  });

  test("retrospective event time is never receipt; missing or late receipts are excluded", () => {
    const rows = [
      row(0, 40, { receivedAt: null }),
      row(30, 50, { receivedAt: 30 * second + 10 * minute }),
      row(60, 60),
    ];
    const receipt = group(rows);
    expect(receipt.retrospective).toBe(false);
    expect(receipt.evidence.excluded).toBe(2);
    const observed = group(rows, { basis: "observed" });
    expect(observed.retrospective).toBe(true);
    expect(observed.evidence.excluded).toBe(0);
  });

  test("provider, scope and allowance are never collapsed", () => {
    const rows = [
      row(0, 40),
      row(30, 50),
      row(0, 40, { scope: "model", limitId: "codex-model" }),
      row(30, 50, { scope: "model", limitId: "codex-model" }),
      row(0, 40, { durationMinutes: 60 }),
    ];
    const report = evaluateBursts(rows, end);
    const keys = report.groups
      .filter((g) => g.basis === "receipt")
      .map((g) => [g.scope, g.durationMinutes]);
    expect(keys).toEqual(
      expect.arrayContaining([
        ["none", 300],
        ["model", 300],
        ["none", 60],
      ])
    );
  });

  test("keeps the report private and bounded", () => {
    const rows = Array.from({ length: 5000 }, (_, i) =>
      row(i * 30, Math.min(99, 10 + (i % 60)), { accountRef: `oa_${String(i % 7).repeat(32)}` })
    );
    const report = evaluateBursts(rows, end * 10);
    const text = JSON.stringify(report);
    expect(text).not.toContain("oa_");
    expect(text).not.toContain(sessionA);
    expect(text.length).toBeLessThan(40_000);
    expect(report).toMatchObject({
      silent: true,
      retrospectiveDiagnostic: true,
      activation: false,
    });
  });

  test("every episode ends in exactly one outcome per rule and variant", () => {
    const rows: QuotaObservation[] = [];
    for (let day = 0; day < 40; day++) {
      const options = { resetAt: (day * 1000 + 800) * minute };
      const base = day * 1000 * 60;
      rows.push(
        row(base, 30 + (day % 5) * 10, options),
        row(base + 30, 45 + (day % 7) * 8, options)
      );
      if (day % 3 === 0) rows.push(row(base + 1200, 100, options));
      if (day % 4 === 0) rows.push(row(base + 2400, 20, options));
    }
    const g = group(rows, { cutoff: 100_000 * minute });
    for (const variant of ["break", "skip"] as const)
      for (const id of ["static-80", "rise-5pp-60s", "rise-10pp-120s"]) {
        const o = rule(g, id, variant);
        const total =
          o.hits +
          o.late +
          o.early +
          o.misses +
          o.falseAlarms +
          o.trueNegatives +
          o.pending +
          Object.values(o.unscorable).reduce((a, b) => a + b, 0);
        expect(total).toBe(g.episodes);
      }
  });

  test("a large single-series trace stays bounded in output and linear in work", () => {
    // Work is counted, never timed (mt#6012): a clock measures the machine as well.
    const evaluate = (count: number) => {
      let reads = 0;
      const rows = Array.from({ length: count }, (_, i) =>
        counted(
          row(i * 5, 20 + (i % 50), { resetAt: (1_000_000 + Math.floor(i / 500)) * minute }),
          () => reads++
        )
      );
      const cutoff = 10_000_000 * minute;
      const bytes = JSON.stringify(evaluateBursts(rows, cutoff)).length;
      const readsPerRow = reads / count;
      const mostBaselines = receiptCandidates(rows, cutoff, "receipt", "break")
        .flatMap((replay) => replay.candidates)
        .reduce((most, c) => Math.max(most, c.to - c.from), 0);
      return { bytes, readsPerRow, mostBaselines };
    };

    const small = evaluate(2_000);
    const large = evaluate(16_000);

    // Eight times the rows: sorting adds a little per row, a scan of the rows per row eightfold.
    expect(large.readsPerRow).toBeLessThan(small.readsPerRow * 1.5);
    // Each reading is compared with at most the 120 s before it, 24 readings at this cadence.
    expect(large.mostBaselines).toBeLessThanOrEqual(24);
    // Counts gain digits with the input; the report gains no entries.
    expect(large.bytes - small.bytes).toBeLessThan(200);
    expect(large.bytes).toBeLessThan(40_000);
  });

  test("order of input rows does not change the report", () => {
    const rows = [row(0, 40), row(30, 48), row(60, 58), row(1200, 100)];
    expect(evaluateBursts([...rows].reverse(), end)).toEqual(evaluateBursts(rows, end));
  });

  test("latency: receipt lag moves the warning later and shortens the lead", () => {
    const base = [row(0, 40), row(30, 48), row(1200, 100)];
    const lagged = [
      row(0, 40),
      row(30, 48, { receivedAt: 30 * second + 90 * second }),
      row(1200, 100),
    ];
    const fast = rule(group(base), "rise-5pp-60s").leadMinutes.mean ?? 0;
    const slow = rule(group(lagged), "rise-5pp-60s").leadMinutes.mean ?? 0;
    expect(fast - slow).toBeCloseTo(1.5, 5);
  });

  test("break and skip partition the same reset windows", () => {
    const R = 400 * minute;
    const rows = [
      row(0, 80, { resetAt: R }),
      row(20, 70, { resetAt: R + 50 * second }),
      row(40, 75, { resetAt: R + 100 * second }),
    ];
    const g = group(rows);
    expect(g.episodes).toBe(1);
    for (const variant of ["break", "skip"] as const) {
      const o = rule(g, "static-80", variant);
      const total =
        o.hits +
        o.late +
        o.early +
        o.misses +
        o.falseAlarms +
        o.trueNegatives +
        o.pending +
        Object.values(o.unscorable).reduce((a, b) => a + b, 0);
      expect(total).toBe(g.episodes);
    }
  });

  test("a missing receipt on the exhaustion reading still counts the outcome", () => {
    const rows = [row(0, 82), row(600, 100, { receivedAt: null }), row(1800, 85)];
    const o = rule(group(rows), "static-80");
    expect(o.falseAlarms).toBe(0);
    expect(o.late + o.hits).toBe(1);
  });

  test("a rise cannot bridge conflicting copies and the window is censored", () => {
    const rows = [
      row(0, 40),
      row(15, 45),
      row(15, 90, { sessionRef: sessionB }),
      row(30, 46),
      row(2400, 50),
    ];
    const g = group(rows);
    expect(g.evidence.disputed).toBe(1);
    expect(rule(g, "rise-5pp-60s").warned).toBe(0);
    expect(rule(g, "rise-5pp-60s").unscorable.interrupted).toBe(1);
  });

  test("tied duplicate receipts do not make drop attribution depend on row order", () => {
    const a = row(0, 60);
    const b = row(0, 60, { sessionRef: sessionB });
    const low = row(30, 50);
    const x = evaluateBursts([a, b, low], end);
    const y = evaluateBursts([b, a, low], end);
    expect(x).toEqual(y);
    const g = x.groups.find((h) => h.basis === "receipt");
    expect(g?.evidence.drops).toMatchObject({
      unknownSession: 1,
      sessionSwitch: 0,
      sameSession: 0,
    });
  });

  test("high-cardinality durations stay bounded and are counted", () => {
    const rows = Array.from({ length: 500 }, (_, i) => row(i, 40, { durationMinutes: 100 + i }));
    const report = evaluateBursts(rows, end);
    expect(report.groups.length).toBeLessThanOrEqual(64);
    expect(report.excludedStrata.rows).toBeGreaterThan(0);
  });

  test("a rise rule miss needs an eligible pre-exhaustion pair, not proximity to exhaustion", () => {
    const rows = [row(0, 40), row(30, 41), row(120, 100)];
    expect(rule(group(rows), "rise-5pp-60s").misses).toBe(1);
  });

  test("a receipt-less reading never changes receipt replay state", () => {
    // 82% observed at 0 received at 90; a 70% reading at 30 has no receipt.
    const rows = [row(0, 82, { receivedAt: 90 * second }), row(30, 70, { receivedAt: null })];
    const g = group(rows);
    expect(g.evidence.stale).toBe(0);
    expect(rule(g, "static-80").warned).toBe(1);
  });

  test("a late receipt after the reset cannot erase an observed exhaustion", () => {
    const resetAt = 20 * minute;
    const rows = [row(0, 60, { resetAt }), row(1190, 100, { resetAt, receivedAt: 1210 * second })];
    const g = group(rows, { cutoff: 30 * minute });
    expect(rule(g, "static-80").misses + rule(g, "static-80").unscorable.cadence).toBe(1);
    expect(rule(g, "static-80").trueNegatives).toBe(0);
    expect(rule(g, "static-80").pending + rule(g, "static-80").unscorable.sparse).toBe(0);
  });

  test("a disputed window is censored before exhaustion can earn hit credit", () => {
    const rows = [
      row(0, 82),
      row(600, 90),
      row(600, 100, { sessionRef: sessionB }),
      row(1200, 100),
    ];
    for (const variant of ["break", "skip"] as const) {
      const o = rule(group(rows), "static-80", variant);
      expect(o.hits + o.late + o.early).toBe(0);
      expect(o.unscorable.interrupted).toBe(1);
    }
  });

  test("reset drift breaks rise baselines even when the drop is skipped", () => {
    const R = 400 * minute;
    const rows = [
      row(0, 50, { resetAt: R }),
      row(20, 40, { resetAt: R + 50 * second }),
      row(40, 56, { resetAt: R + 50 * second }),
    ];
    // skip must not bridge 50 -> 56 across the drift; break re-anchors on 40 (a rise from 40 is real).
    expect(rule(group(rows), "rise-5pp-60s", "skip").warned).toBe(0);
    expect(rule(group(rows), "rise-5pp-60s", "break").warned).toBe(1);
    // Without the following rise from the new anchor, neither variant warns.
    const flat = [
      rows[0],
      rows[1],
      row(40, 42, { resetAt: R + 50 * second }),
    ] as QuotaObservation[];
    for (const variant of ["break", "skip"] as const)
      expect(rule(group(flat), "rise-5pp-60s", variant).warned).toBe(0);
  });

  test("a quiet window without an eligible pair is not a true negative for rise rules", () => {
    const options = { resetAt: 100 * minute };
    const g = group([row(5700, 40, options)], { cutoff: 7000 * second });
    expect(rule(g, "static-80")).toMatchObject({ trueNegatives: 1, opportunities: 1 });
    for (const id of ["rise-5pp-60s", "rise-10pp-120s"])
      expect(rule(g, id)).toMatchObject({
        trueNegatives: 0,
        opportunities: 0,
        unscorable: { cadence: 1 },
      });
  });

  test("a receipt-less stale-looking reading cannot suppress a later receipt warning", () => {
    const R = 400 * minute;
    const base = [row(0, 40, { resetAt: R }), row(20, 82, { resetAt: R })];
    const invisible = row(10, 50, { resetAt: R + 5 * 60 * minute, receivedAt: null });
    for (const rows of [base, [...base, invisible]]) {
      const g = group(rows);
      for (const variant of ["break", "skip"] as const)
        expect(rule(g, "static-80", variant).warned).toBe(1);
    }
  });

  test("a receipt-less conflicting copy neither erases nor breaks receipt evidence", () => {
    const withoutCopy = [row(0, 40), row(20, 50), row(40, 56)];
    const withCopy = [...withoutCopy, row(20, 90, { receivedAt: null, sessionRef: sessionB })];
    const warned = (rows: QuotaObservation[]) => rule(group(rows), "rise-5pp-60s").warned;
    expect(warned(withoutCopy)).toBe(1);
    expect(warned(withCopy)).toBe(1);
  });

  test("a conflicting receipt copy breaks the chain only from its own arrival", () => {
    const rows = [
      row(0, 82, { receivedAt: 10 * second }),
      row(0, 70, { receivedAt: 30 * second }),
      row(60, 50),
    ];
    expect(rule(group(rows), "static-80").warned).toBe(1);
  });

  test("opportunities use the same pre-exhaustion predicate as misses", () => {
    // Pair observed at 0s/30s but received after the 100% reading was observed at 60s.
    const rows = [
      row(0, 40, { receivedAt: 70 * second }),
      row(30, 41, { receivedAt: 70 * second }),
      row(60, 100, { receivedAt: null }),
    ];
    const g = group(rows);
    for (const id of ["static-80", "rise-5pp-60s", "rise-10pp-120s"])
      expect(rule(g, id)).toMatchObject({
        opportunities: 0,
        misses: 0,
        unscorable: { cadence: 1 },
      });
  });

  test("later exhaustion never suppresses or credits a warning that arrived after it", () => {
    const rows = [row(0, 40), row(30, 100), row(60, 90, { receivedAt: 61 * second })];
    const o = rule(group(rows), "static-80");
    expect(o.warned).toBe(0);
    expect(o.opportunities).toBe(1);
    expect(o.misses).toBe(1);
  });

  test("a receipt warning joins the outcome window its reading belongs to after cumulative drift", () => {
    const R = 400 * minute;
    const one = [
      row(0, 40, { resetAt: R, receivedAt: null }),
      row(10, 50, { resetAt: R + 50 * second, receivedAt: null }),
      row(20, 82, { resetAt: R + 100 * second }),
      row(1200, 100, { resetAt: R + 100 * second }),
    ];
    // A second reset window drifting the other way, again without early receipts.
    const R2 = R + 300 * minute;
    const two = [
      row(3000, 40, { resetAt: R2 + 100 * second, receivedAt: null }),
      row(3010, 50, { resetAt: R2 + 50 * second, receivedAt: null }),
      row(3020, 82, { resetAt: R2 }),
      row(4200, 100, { resetAt: R2 }),
    ];
    for (const [rows, episodes] of [
      [one, 1],
      [[...one, ...two], 2],
    ] as const) {
      const g = group([...rows], { cutoff: 10_000 * minute });
      expect(g.episodes).toBe(episodes);
      for (const variant of ["break", "skip"] as const)
        expect(rule(g, "static-80", variant)).toMatchObject({
          warned: episodes,
          opportunities: episodes,
          hits: episodes,
          unscorable: { cadence: 0 },
        });
    }
  });

  test("static-80 credit matches an arrival-time oracle across resets, drift and missing receipts", () => {
    let seed = 7;
    const rand = () => (seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648) / 2_147_483_648;
    const int = (n: number) => Math.floor(rand() * n);
    for (let trial = 0; trial < 300; trial++) {
      const rows: QuotaObservation[] = [];
      let expected = 0;
      let lastReceiptReset: number | null = null;
      const windows = 1 + int(4);
      for (let k = 0; k < windows; k++) {
        let reset = (2_000 + 300 * k) * minute;
        let sec = k * 6_000;
        let exhausted = false;
        let warned = false;
        const readings = 2 + int(10);
        for (let i = 0; i < readings; i++) {
          sec += 5 + int(400);
          if (i > 0) reset += (int(13) - 6) * 10 * second;
          const used = !exhausted && i > 0 && int(6) === 0 ? 100 : int(100);
          const receipt = int(2) === 0;
          rows.push(row(sec, used, { resetAt: reset, receivedAt: receipt ? sec * second : null }));
          if (receipt) {
            const usable = lastReceiptReset === null || reset >= lastReceiptReset - minute;
            if (usable) {
              lastReceiptReset = reset;
              if (!exhausted && used >= 80 && used < 100) warned = true;
            }
          }
          if (used >= 100) exhausted = true;
        }
        if (warned) expected++;
      }
      const g = group(rows, { cutoff: 100_000 * minute });
      expect(g.episodes).toBe(windows);
      for (const variant of ["break", "skip"] as const) {
        for (const id of ["static-80", "rise-5pp-60s", "rise-10pp-120s"]) {
          const o = rule(g, id, variant);
          const total =
            o.hits +
            o.late +
            o.early +
            o.misses +
            o.falseAlarms +
            o.trueNegatives +
            o.pending +
            Object.values(o.unscorable).reduce((a, b) => a + b, 0);
          expect(total).toBe(g.episodes);
          expect(o.warned).toBeLessThanOrEqual(o.opportunities);
          expect(o.leadMinutes.count).toBe(o.hits + o.late + o.early);
        }
        expect(rule(g, "static-80", variant).warned).toBe(expected);
      }
    }
  });

  test("a delayed dispute from an older reset keeps the current reset's rise baseline", () => {
    const R = 400 * minute;
    const R2 = R + 300 * minute;
    const rows = [
      row(0, 30, { resetAt: R }),
      row(20, 40, { resetAt: R2 }),
      row(0, 35, { resetAt: R, receivedAt: 30 * second, sessionRef: sessionB }),
      row(40, 50, { resetAt: R2 }),
    ];
    const g = group(rows);
    for (const variant of ["break", "skip"] as const)
      for (const id of ["rise-5pp-60s", "rise-10pp-120s"])
        expect(rule(g, id, variant)).toMatchObject({ warned: 1, opportunities: 1 });
  });

  test("disputes about another reset window never change the current window's outcomes", () => {
    const R = 400 * minute;
    const R2 = R + 300 * minute;
    const base = [
      row(0, 30, { resetAt: R }),
      row(30, 30, { resetAt: R }),
      row(60, 30, { resetAt: R }),
      row(100, 40, { resetAt: R2 }),
      row(120, 50, { resetAt: R2 }),
      row(140, 62, { resetAt: R2 }),
      row(1300, 100, { resetAt: R2 }),
    ];
    const old = { resetAt: R, sessionRef: sessionB };
    const variantsOf = (rows: QuotaObservation[]) => {
      const g = group(rows, { cutoff: 10_000 * minute });
      return { episodes: g.episodes, variants: g.variants };
    };
    const expected = variantsOf(base);
    expect(rule(group(base, { cutoff: 10_000 * minute }), "rise-5pp-60s").hits).toBe(1);
    // The 30 s reading stays undisputed, so the older window keeps its episode.
    const copies = [
      // Delayed conflicting copies of older-window measurements, arriving during R2.
      [
        row(0, 31, { ...old, receivedAt: 110 * second }),
        row(60, 31, { ...old, receivedAt: 130 * second }),
      ],
      // The same copies without a receipt (outcome evidence only).
      [row(0, 31, { ...old, receivedAt: null }), row(60, 31, { ...old, receivedAt: null })],
      // Conflicting stale snapshots of the older reset observed while R2 is current.
      [row(130, 31, { resetAt: R }), row(130, 32, old)],
    ];
    for (const extra of copies) {
      const g = group([...base, ...extra], { cutoff: 10_000 * minute });
      expect(g.evidence.disputed).toBeGreaterThan(0);
      expect(variantsOf([...base, ...extra])).toEqual(expected);
    }
  });

  test("receipt-less reset evidence never suppresses a receipt-side rise warning", () => {
    const R = 400 * minute;
    const pair = [row(0, 40, { resetAt: R }), row(30, 50, { resetAt: R })];
    // Outcome evidence only: opens a new window at 10 s, then drifts back to R.
    const hidden = [
      row(10, 45, { resetAt: R + 90 * second, receivedAt: null }),
      row(20, 45, { resetAt: R + 45 * second, receivedAt: null }),
    ];
    const plain = group(pair);
    const split = group([...pair, ...hidden]);
    expect(plain.episodes).toBe(1);
    expect(split.episodes).toBe(2);
    for (const variant of ["break", "skip"] as const)
      for (const id of ["rise-5pp-60s", "rise-10pp-120s"]) {
        expect(rule(plain, id, variant)).toMatchObject({ warned: 1, opportunities: 1 });
        expect(rule(plain, id, variant).crossWindow).toEqual({ warnings: 0, opportunities: 0 });
        // The pair spans two outcome windows: still credited, and reported as such.
        expect(rule(split, id, variant)).toMatchObject({ warned: 1, opportunities: 1 });
        expect(rule(split, id, variant).crossWindow).toEqual({ warnings: 1, opportunities: 1 });
      }
  });

  test("receipt candidates are unchanged by arbitrary receipt-less rows", () => {
    let seed = 11;
    const rand = () => (seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648) / 2_147_483_648;
    const int = (n: number) => Math.floor(rand() * n);
    const cutoff = 100_000 * minute;
    for (let trial = 0; trial < 200; trial++) {
      const R = (2_000 + int(3) * 300) * minute;
      const reset = () => R + (int(2) === 0 ? (int(7) - 3) * 30 * second : int(3) * 300 * minute);
      const base = Array.from({ length: 2 + int(12) }, () =>
        row(int(600), int(101), { resetAt: reset(), sessionRef: int(2) ? sessionA : sessionB })
      );
      const noise = Array.from({ length: 1 + int(12) }, () => {
        const sec = int(600);
        const late = int(2) === 0;
        return row(sec, int(2) ? int(101) : null, {
          resetAt: int(5) === 0 ? null : reset(),
          receivedAt: late ? (sec + 600) * second : null,
          sessionRef: int(3) === 0 ? null : sessionB,
        });
      });
      for (const basis of ["receipt"] as const)
        for (const variant of ["break", "skip"] as const)
          expect(receiptCandidates([...base, ...noise], cutoff, basis, variant)).toEqual(
            receiptCandidates(base, cutoff, basis, variant)
          );
    }
  });

  test("a dispute at the first reading of a new reset censors that reset, not the previous one", () => {
    const R = 400 * minute;
    const R2 = R + 300 * minute;
    const cutoff = 10_000 * minute;
    // The previous reset is a verified false alarm (82% followed by 83% at the horizon).
    const previous = [row(0, 82, { resetAt: R }), row(1800, 83, { resetAt: R })];
    // The next reset is quiet with late coverage: a true negative unless censored.
    const next = [row(1960, 40, { resetAt: R2 }), row(R2 / second - 1200, 41, { resetAt: R2 })];
    const g0 = group([...previous, ...next], { cutoff });
    expect(rule(g0, "static-80")).toMatchObject({
      falseAlarms: 1,
      trueNegatives: 1,
      unscorable: { interrupted: 0 },
    });
    const newer = [
      row(1900, 90, { resetAt: R2 }),
      row(1900, 100, { resetAt: R2, sessionRef: sessionB }),
    ];
    const g = group([...previous, ...newer, ...next], { cutoff });
    expect(g.episodes).toBe(2);
    for (const variant of ["break", "skip"] as const)
      expect(rule(g, "static-80", variant)).toMatchObject({
        falseAlarms: 1,
        trueNegatives: 0,
        unscorable: { interrupted: 1 },
      });
  });

  test("a disputed opening measurement censors the window it opens", () => {
    const rows = [row(0, 90), row(0, 100, { sessionRef: sessionB }), row(60, 82), row(1860, 83)];
    const g = group(rows, { cutoff: 10_000 * minute });
    expect(g.episodes).toBe(1);
    for (const variant of ["break", "skip"] as const)
      expect(rule(g, "static-80", variant)).toMatchObject({
        falseAlarms: 0,
        unscorable: { interrupted: 1 },
      });
  });

  test("mismatched and ambiguous disputes censor every window they could concern", () => {
    const R = 400 * minute;
    const R2 = R + 300 * minute;
    const cutoff = 10_000 * minute;
    const previous = [row(0, 82, { resetAt: R }), row(1800, 83, { resetAt: R })];
    const next = [row(1960, 82, { resetAt: R2 }), row(3760, 83, { resetAt: R2 })];
    const disputes = [
      // Mismatched: one copy per reset.
      [row(1900, 83, { resetAt: R }), row(1900, 90, { resetAt: R2, sessionRef: sessionB })],
      // Ambiguous: a copy without a reset.
      [row(1900, 83, { resetAt: R }), row(1900, 83, { resetAt: null, sessionRef: sessionB })],
      // Ambiguous: a newer reset that never became a window.
      [
        row(1900, 83, { resetAt: R + 120 * minute }),
        row(1900, 84, { resetAt: R + 120 * minute, sessionRef: sessionB }),
      ],
    ];
    for (const extra of disputes) {
      const g = group([...previous, ...extra, ...next], { cutoff });
      expect(g.episodes).toBe(2);
      for (const variant of ["break", "skip"] as const)
        expect(rule(g, "static-80", variant)).toMatchObject({
          falseAlarms: 0,
          unscorable: { interrupted: 2 },
        });
    }
    // Older: every copy claims a reset already superseded at the dispute's time.
    const older = [
      row(2000, 70, { resetAt: R }),
      row(2000, 71, { resetAt: R, sessionRef: sessionB }),
    ];
    const g = group([...previous, ...next, ...older], { cutoff });
    expect(rule(g, "static-80")).toMatchObject({ falseAlarms: 2, unscorable: { interrupted: 0 } });
  });

  test("a dispute in overlapping drift ranges censors every episode it could open or end", () => {
    const R = 400 * minute;
    const cutoff = 10_000 * minute;
    const at = (shift: number) => ({ resetAt: R + shift * second });
    const conflict = (sec: number, shift: number) => [
      row(sec, 83, at(shift)),
      row(sec, 100, { ...at(shift), sessionRef: sessionB }),
    ];
    // Previous: accepted R, then drifts to R − 50 s; a verified false alarm.
    const previous = [row(0, 82, at(0)), row(1800, 83, at(-50))];
    // Next: R + 20 s is 70 s past the drifted bound, so it opens a window and earns a hit.
    const next = [row(1860, 82, at(20)), row(3060, 100, at(20))];
    const g0 = group([...previous, ...next], { cutoff });
    expect(g0.episodes).toBe(2);
    expect(rule(g0, "static-80")).toMatchObject({ falseAlarms: 1, hits: 1 });
    // Measured before the boundary, claiming the reset the next window accepted,
    // which also lies in the previous window's drift range: either could own it.
    const newer = group([...previous, ...conflict(1830, 20), ...next], { cutoff });
    expect(newer.episodes).toBe(2);
    for (const variant of ["break", "skip"] as const)
      expect(rule(newer, "static-80", variant)).toMatchObject({
        falseAlarms: 0,
        hits: 0,
        unscorable: { interrupted: 2 },
      });
    // Claiming only the previous window's reset: the next window keeps its hit.
    const own = group([...previous, ...conflict(1830, -50), ...next], { cutoff });
    for (const variant of ["break", "skip"] as const)
      expect(rule(own, "static-80", variant)).toMatchObject({
        falseAlarms: 0,
        hits: 1,
        unscorable: { interrupted: 1 },
      });

    // Symmetric: the previous window is a false alarm at R, the next opens at
    // R + 70 s and drifts to R + 20 s. A dispute measured after the boundary,
    // claiming R + 10 s (inside both ranges), concerns only the window then in
    // force: the previous one was already superseded, so it would be stale.
    const before = [row(0, 82, at(0)), row(1800, 83, at(0))];
    const after = [row(1860, 82, at(70)), row(1890, 82, at(20)), row(3660, 83, at(20))];
    const h0 = group([...before, ...after], { cutoff });
    expect(rule(h0, "static-80")).toMatchObject({ falseAlarms: 2 });
    const older = group([...before, ...after, ...conflict(1920, 10)], { cutoff });
    expect(older.episodes).toBe(2);
    for (const variant of ["break", "skip"] as const)
      expect(rule(older, "static-80", variant)).toMatchObject({
        falseAlarms: 1,
        unscorable: { interrupted: 1 },
      });
  });

  test("rejects an invalid cutoff", () => {
    expect(() => evaluateBursts([], NaN)).toThrow("cutoff");
  });
});

describe("burst calibration plan evidence eligibility (mt#5623)", () => {
  const burst = [row(0, 40), row(30, 48), row(60, 58), row(90, 60)];

  test("a plan reading after the cutoff does not split the series at the cutoff", () => {
    const rows = [
      ...burst.map((r) => ({ ...r, planType: "plus" as const })),
      row(1200, 100),
      row(2000, 100, { planType: "pro" }),
    ];
    for (const basis of ["receipt", "observed"] as const) {
      // Same expectation as the unlabelled cold-start burst: one episode, one hit.
      const g = group(rows, { basis, cutoff: 1500 * second });
      expect(g.episodes).toBe(1);
      expect(rule(g, "rise-5pp-60s")).toMatchObject({ hits: 1, warned: 1 });
    }
  });

  test("a plan reading with no usable receipt is not evidence on the receipt clock", () => {
    const rows = [
      ...burst.map((r) => ({ ...r, planType: "plus" as const })),
      row(1200, 100),
      row(600, 60, { planType: "pro", receivedAt: null }),
    ];
    expect(rule(group(rows, { basis: "receipt" }), "rise-5pp-60s")).toMatchObject({
      hits: 1,
      warned: 1,
    });
  });

  test("a plan reading in a stratum dropped for size still bounds the subscription's plan", () => {
    const fillers = Array.from({ length: 31 }, (_, i) =>
      [row(0, 10), row(10, 10)].map((r) => ({
        ...r,
        durationMinutes: 1000 + i,
        accountRef: `oa_${"c".repeat(32)}`,
      }))
    ).flat();
    const rows = [
      ...burst.map((r) => ({ ...r, planType: "plus" as const })),
      row(1200, 100),
      row(1210, 100),
      // Smallest stratum (one row): excluded from scoring, but a genuine pro reading.
      row(600, 60, { planType: "pro", durationMinutes: 7 }),
      ...fillers,
    ];
    const report = evaluateBursts(rows, end);
    expect(report.excludedStrata.strata).toBe(1);
    const g = report.groups.find((x) => x.basis === "receipt" && x.durationMinutes === 300);
    if (!g) throw new Error("missing group");
    // The plan changed between the burst (plus) and the exhaustion (pro): not one episode.
    expect(rule(g, "rise-5pp-60s")).toMatchObject({ hits: 0 });
  });
});
