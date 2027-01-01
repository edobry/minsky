import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  compareReset,
  elapsedPercent,
  type Snapshot,
  fableUsable,
  type PlanRow,
  type ResetTiming,
} from "./conductor";
import { basis, chartCounts, parseAssessment } from "./conductor";
import { project, readingIssue, untilReturn } from "./conductor";

const NOW = Date.parse("2026-12-19T18:00:00Z");
// December 19 in the Conductor RFC. Only the balances come from the snapshot.
// The run and review estimates are editable examples. No reset inventory is known.
const example: Snapshot = {
  source: "Claude · Fable",
  rows: [
    {
      label: "All models · 5h",
      scope: "all",
      durationMinutes: 300,
      left: 68,
      review: 12,
      run: 14,
      afterReset: 100,
    },
    {
      label: "All models weekly",
      scope: "all",
      durationMinutes: 10080,
      left: 57,
      review: 6,
      run: 6,
      afterReset: 87,
    },
    {
      label: "Fable weekly",
      scope: "model:fable",
      durationMinutes: 10080,
      share: 0.5,
      left: 40,
      review: 12,
      run: 12,
      afterReset: 100,
    },
  ],
};

const hourMs = 3_600_000;
const scenarioStart = NOW;

// The example's clock and renewals are illustrative, separate from the reported balances.
const exampleWindows: Snapshot = {
  ...example,
  rows: example.rows.map((row) => ({
    ...row,
    observedAt: scenarioStart,
    resetAt: scenarioStart + (row.durationMinutes === 300 ? 1 : 48) * hourMs,
  })),
};

const READING = {
  allowance: { limitId: "codex", scope: "none", durationMinutes: 10080 },
  observedAt: NOW - 1000,
  expiresAt: NOW + 89000,
  resetAt: NOW + 200000,
  freshness: "fresh",
  availability: "answered",
  applicability: "applies",
  reported: true,
  headroomPercent: 30,
  usedPercent: 70,
  demandPercentPoints: 10,
  gaps: [],
};
function snapshot(observations: unknown[] = [READING]) {
  return JSON.stringify({
    kind: "assessment",
    provider: "openai",
    assessedAt: NOW,
    collection: { status: "collected" },
    observations,
    explanation: "private data",
  });
}

function firstRow(rows: typeof example.rows) {
  const [row] = rows;
  if (!row) throw new Error("Expected an allowance");
  return row;
}

describe("Conductor plan", () => {
  test("compares whole runs against every separate limit after review", () => {
    const plan = project(example.rows, 3);
    expect(plan.maximum).toBe(2);
    expect(plan.rows.map((row) => row.balance)).toEqual([14, 33, -8]);
    expect(project(example.rows, 2).rows[2]?.balance).toBe(4);
  });
  test("keeps a simulated redemption separate from the observed balance", () => {
    expect(project(example.rows, 3, true).rows.map((row) => row.balance)).toEqual([46, 63, 52]);
    expect(project(example.rows, 3).maximum).toBe(2);
  });
  test("distinguishes a review that is already too large from zero extra runs", () => {
    const row = firstRow(example.rows);
    expect(project([{ ...row, review: row.left }], 0).maximum).toBe(0);
    expect(project([{ ...row, review: 90 }], 0).maximum).toBe(-1);
  });
  test("missing run estimates only affect plans that include runs", () => {
    const row = { ...firstRow(example.rows), run: null };
    expect(project([row], 2).rows[0]?.balance).toBeNull();
    expect(project([row], 0).rows[0]?.balance).toBe(56);
    expect(project([row], 0).maximum).toBeNull();
  });
  test("does not lose an exact fit to decimal arithmetic", () => {
    const row = { ...firstRow(example.rows), left: 0.3, run: 0.1, review: 0.1 };
    expect(project([row], 2).maximum).toBe(2);
    expect(project([row], 2).rows[0]?.balance).toBe(0);
  });
});

describe("local assessment", () => {
  test("keeps weekly-only evidence and imports the workload as one run, with review unset", () => {
    const data = parseAssessment(snapshot(), NOW);
    expect(data.rows).toMatchObject([{ left: 30, run: 10, review: null }]);
    expect(JSON.stringify(data)).not.toContain("private data");
    expect(project(data.rows, 1, false, NOW).maximum).toBeNull();
  });
  test("refuses duplicate constraints, foreign scopes, invalid readings and unknown results", () => {
    for (const invalid of [
      snapshot([]),
      snapshot([READING, READING]),
      snapshot([{ ...READING, allowance: { ...READING.allowance, scope: "private" } }]),
      snapshot([{ ...READING, headroomPercent: 101 }]),
      '{"kind":"unknown"}',
      "oops",
    ]) {
      expect(() => parseAssessment(invalid, NOW)).toThrow();
    }
  });
  test("keeps stale, future, offline and uncertain evidence out of a fit decision", () => {
    for (const change of [
      { observedAt: NOW + 1 },
      { availability: "offline" },
      { resetAt: NOW },
      { reported: false },
      { gaps: ["conflicting-evidence"] },
      { applicability: "uncertain" },
    ]) {
      const data = parseAssessment(snapshot([{ ...READING, ...change }]), NOW);
      expect(project([{ ...firstRow(data.rows), review: 0 }], 1, false, NOW).maximum).toBeNull();
    }
  });
});

test("works backwards from protected work when per-run cost is unknown", () => {
  const plan = project(
    example.rows.map((row) => ({ ...row, run: null })),
    3
  );
  expect(plan.maximum).toBeNull();
  expect(plan.rows.map((row) => row.ceiling)).toEqual([18.66, 17, 9.33]);
  expect(project(example.rows, 0).rows[0]?.ceiling).toBeNull();
});

test("a budget far below a hundredth of a point is not shown as zero", () => {
  const row = { ...firstRow(example.rows), left: 86, review: 20, run: 1 };
  const ceiling = (count: number) => project([row], count).rows[0]?.ceiling;
  expect(ceiling(10_000)).toBe(0.0066);
  // Never up: 66 / 7,000 is 0.009428571428...
  expect(ceiling(7_000)).toBe(0.00942857);
  expect(ceiling(100)).toBe(0.66);
});

test("only the reading whose renewal passed loses its projection", () => {
  const data = parseAssessment(
    snapshot([
      READING,
      {
        ...READING,
        allowance: { ...READING.allowance, durationMinutes: 300 },
        resetAt: NOW + 1000,
      },
    ]),
    NOW
  );
  const plan = project(
    data.rows.map((row) => ({ ...row, review: 0 })),
    1,
    false,
    NOW + 1000
  );
  expect(plan.rows.map((row) => row.balance)).toEqual([20, null]);
  expect(plan.maximum).toBeNull();
});

describe("stepping away", () => {
  const hour = 3_600_000;
  const row = { ...firstRow(example.rows), left: 9, resetAt: NOW + 2 * hour };
  test("uses the earlier of return and renewal, without predicting replenishment", () => {
    expect(untilReturn(row, 1, NOW)).toEqual({ due: false, pointsPerHour: 9 });
    expect(untilReturn(row, 2, NOW)).toEqual({ due: true, pointsPerHour: 4.5 });
    expect(untilReturn(row, 8, NOW)).toEqual({ due: true, pointsPerHour: 4.5 });
  });
  test("withholds the rate for missing dates, problem readings or a passed renewal", () => {
    for (const change of [
      { resetAt: null },
      { resetAt: NOW },
      { issue: "Unavailable" },
      { left: null },
    ]) {
      expect(untilReturn({ ...row, ...change }, 2, NOW)).toEqual({
        due: null,
        pointsPerHour: null,
      });
    }
  });
  test("zero run cost cannot authorize six free runs", () => {
    const free = { ...row, run: 0, review: 1 };
    expect(project([free], 6, false, NOW).maximum).toBeNull();
    expect(project([free], 6, false, NOW).rows[0]?.balance).toBeNull();
    expect(project([free], 0, false, NOW).rows[0]?.balance).toBe(8);
  });
});

describe("Fable reset timing", () => {
  const compare = (demand: number, eligibility: ResetTiming = "unknown") =>
    compareReset(exampleWindows.rows, demand, eligibility, scenarioStart);

  test("compares the same work in all three orders without double counting its weekly share", () => {
    expect(compare(20)).toMatchObject({
      before: { shared: 57, fable: 40 },
      keep: { shared: 47, fable: 20 },
      first: { shared: 77, fable: 80 },
      last: { shared: 87, fable: 100 },
      recovered: 30,
      extra: 10,
      maxBefore: 40,
      timing: "unknown",
    });
  });

  test("loses the later option at expiry and both options when no reset exists", () => {
    expect(compare(20, "expires")).toMatchObject({ first: { shared: 77 }, last: null });
    expect(compare(20, "none")).toMatchObject({ first: null, last: null, keep: { shared: 47 } });
  });

  test("a future reset cannot pay for work that exceeds the balance now", () => {
    expect(compare(40, "later")?.keep?.fable).toBe(0);
    expect(compare(41, "later")).toMatchObject({
      keep: null,
      last: null,
      first: { shared: 66.5, fable: 59 },
    });
    const tight = exampleWindows.rows.map((row) =>
      row.scope === "all" && row.durationMinutes === 10080 ? { ...row, left: 5 } : row
    );
    expect(compareReset(tight, 11, "later", scenarioStart)).toMatchObject({
      maxBefore: 10,
      keep: null,
      last: null,
    });
    expect(compareReset(tight, 80, "later", scenarioStart)?.first).toBeNull();
  });

  test("requires consistent, attributed readings from one weekly window", () => {
    for (const change of [
      { share: null },
      { share: 0 },
      { share: 1 },
      { observedAt: scenarioStart - 1 },
      { resetAt: null },
      { resetAt: scenarioStart + 1 },
      { issue: "Unavailable" },
    ]) {
      const rows = exampleWindows.rows.map((row) =>
        row.scope === "model:fable" ? { ...row, ...change } : row
      );
      expect(compareReset(rows, 20, "unknown", scenarioStart)).toBeNull();
    }
  });

  test("the elapsed time marker is absent for unverified or expired windows", () => {
    expect(elapsedPercent({ durationMinutes: 300, resetAt: NOW + 3600000 }, NOW)).toBe(80);
    for (const resetAt of [null, NOW, NOW + 86400000]) {
      expect(elapsedPercent({ durationMinutes: 300, resetAt }, NOW)).toBeNull();
    }
  });
});

test("limits the reset scenario to the stated Fable share and rejects a missing share", () => {
  const source = exampleWindows.rows.map((row) =>
    row.scope === "model:fable" ? { ...row, share: 0.25 } : row
  );
  expect(compareReset(source, 20, "later", scenarioStart)).toMatchObject({
    recovered: 15,
    extra: 5,
    first: { shared: 67 },
    last: { shared: 72 },
  });
  expect(
    compareReset(
      source.map((row) => ({ ...row, share: undefined })),
      20,
      "later",
      scenarioStart
    )
  ).toBeNull();
});

describe("aging readings", () => {
  const SECOND = 1000;
  const HOUR = 3_600_000;
  const rowsAt = (at: number, extra: Record<string, unknown> = {}) =>
    parseAssessment(snapshot([{ ...READING, ...extra }]), at).rows;

  test("parsing the same response later yields identical rows across the 90 second line", () => {
    // Same observations, received at 89s and 141s after they were taken: the rows
    // must not change, or a re-read would remount the planner and drop its edits.
    const early = rowsAt(NOW + 89 * SECOND - 1000, { resetAt: NOW + 5 * HOUR });
    const late = rowsAt(NOW + 141 * SECOND, { resetAt: NOW + 5 * HOUR });
    expect(late).toEqual(early);
    expect(late.every((row) => row.issue === undefined)).toBe(true);
  });

  test("age alone is never a problem with the reading", () => {
    const [row] = rowsAt(NOW, { resetAt: NOW + 9 * HOUR });
    for (const age of [89 * SECOND, 91 * SECOND, HOUR / 2, 2 * HOUR]) {
      expect(readingIssue(row as never, NOW - 1000 + age)).toBeUndefined();
    }
  });

  test("a passed reset is its own issue and outranks aging", () => {
    const [row] = rowsAt(NOW, { resetAt: NOW + 5 * SECOND });
    expect(readingIssue(row as never, NOW + 141 * SECOND)).toBe("Check renewal");
  });

  test("genuine issues keep their own labels", () => {
    const [unavailable] = rowsAt(NOW, { availability: "offline", resetAt: NOW + 5 * HOUR });
    expect(readingIssue(unavailable as never, NOW)).toBe("Unavailable");
  });
});

describe("the real stale shape from an old observation", () => {
  const MIN_90 = 90_000;
  const observedAt = NOW - 141_000;
  const base = {
    ...READING,
    observedAt,
    expiresAt: observedAt + MIN_90,
    resetAt: NOW + 5 * 3_600_000,
  };
  const stale = { ...base, freshness: "stale", gaps: ["stale-evidence", "missing-demand"] };
  const fresh = { ...base, freshness: "fresh", gaps: ["missing-demand"] };
  const parse = (obs: unknown, assessedAt: number, nowMs: number = NOW) =>
    parseAssessment(
      JSON.stringify({
        kind: "assessment",
        provider: "openai",
        assessedAt,
        collection: { status: "collected" },
        observations: [obs],
      }),
      nowMs
    );

  test("ordinary aging is not Incomplete and stays usable", () => {
    const [row] = parse(stale, NOW).rows;
    expect(row?.issue).toBeUndefined();
    expect(row?.left).toBe(30);
    expect(readingIssue(row as never, NOW)).toBeUndefined();
  });

  test("the same observation parses identically as it goes from fresh to stale", () => {
    // assessedAt advances between the two responses; only freshness and gaps change.
    const first = parse(fresh, observedAt + 1000, observedAt + 1000).rows;
    const later = parse(stale, NOW).rows;
    expect(later).toEqual(first);
  });

  test("a source that says stale while its lifetime has not ended is contradictory", () => {
    const [row] = parse({ ...stale, expiresAt: NOW + 60_000 }, NOW).rows;
    expect(row?.issue).toBe("Unverified time");
    expect(readingIssue(row as never, NOW)).toBe("Unverified time");
  });

  test("a fresh reading carrying stale evidence is still incomplete", () => {
    const [row] = parse({ ...fresh, gaps: ["stale-evidence", "missing-demand"] }, NOW).rows;
    expect(row?.issue).toBe("Incomplete");
  });

  test("stale with another gap stays incomplete", () => {
    const [row] = parse({ ...stale, gaps: ["stale-evidence", "unknown-usage"] }, NOW).rows;
    expect(row?.issue).toBe("Incomplete");
  });

  test("unknown freshness is never treated as ordinary aging", () => {
    const [row] = parse({ ...stale, freshness: "unknown", gaps: ["unknown-freshness"] }, NOW).rows;
    expect(row?.issue).toBeDefined();
  });
});

describe("planning on the last known balances", () => {
  const SECOND = 1000;
  const HOUR = 3_600_000;
  const AGES = [89 * SECOND, 91 * SECOND, HOUR / 2, 2 * HOUR];
  const observation = (scope: string, patch: Record<string, unknown> = {}) => ({
    ...READING,
    allowance: { limitId: "claude", scope, durationMinutes: 10080 },
    share: scope === "all" ? null : 0.5,
    observedAt: NOW,
    expiresAt: NOW + 90 * SECOND,
    resetAt: NOW + 48 * HOUR,
    ...patch,
  });
  const rowsOf = (observations: unknown[], at = NOW) =>
    parseAssessment(
      JSON.stringify({
        kind: "assessment",
        provider: "anthropic",
        assessedAt: NOW,
        collection: { status: "collected" },
        observations,
      }),
      at
    ).rows.map((row) => ({ ...row, review: 2 }));
  const pair = () => rowsOf([observation("all"), observation("model:fable")]);
  const numbers = (at: number) => {
    const plan = project(pair(), 2, false, at);
    return {
      maximum: plan.maximum,
      balances: plan.rows.map((row) => row.balance),
      reset: compareReset(pair(), 20, "unknown", at),
    };
  };

  test("gives identical numbers at 89 s, 91 s, 30 min and 2 h", () => {
    const fresh = numbers(NOW + SECOND);
    expect(fresh.maximum).toBe(2);
    expect(fresh.reset).not.toBeNull();
    for (const age of AGES) expect(numbers(NOW + age)).toEqual(fresh);
  });

  test("computes a renewal from the current clock on an aged reading", () => {
    const [row] = rowsOf([observation("all", { resetAt: NOW + 3 * HOUR })]);
    if (!row) throw new Error("no window");
    expect(untilReturn(row, 2, NOW + 0.5 * HOUR)).toEqual({ due: false, pointsPerHour: 15 });
    expect(untilReturn(row, 2, NOW + 2 * HOUR)).toEqual({ due: true, pointsPerHour: 30 });
  });

  test("withholds only the row whose renewal has passed", () => {
    const rows = rowsOf([
      observation("all", { resetAt: NOW + 141 * SECOND - 1000 }),
      observation("model:fable"),
    ]);
    const at = NOW + 141 * SECOND;
    const plan = project(rows, 1, false, at);
    expect(plan.rows.map((row) => row.issue)).toEqual(["Check renewal", undefined]);
    expect(plan.rows.map((row) => row.balance)).toEqual([null, 18]);
    expect(plan.maximum).toBeNull();
    expect(compareReset(rows, 20, "unknown", at)).toBeNull();
    expect(untilReturn(rows[0] as never, 2, at).due).toBeNull();
    expect(untilReturn(rows[1] as never, 2, at).due).toBe(false);
  });

  test.each([
    ["Unavailable", { availability: "offline" }],
    ["Specify model", { applicability: "uncertain" }],
    ["Unverified time", { observedAt: null }],
    ["Incomplete", { headroomPercent: null, usedPercent: null }],
  ] as const)("withholds a %s row whether fresh or aged", (issue, patch) => {
    const rows = rowsOf([observation("all", patch), observation("model:fable")]);
    for (const age of [SECOND, ...AGES]) {
      const plan = project(rows, 1, false, NOW + age);
      expect(plan.rows[0]?.issue).toBe(issue);
      expect(plan.maximum).toBeNull();
      expect(compareReset(rows, 20, "unknown", NOW + age)).toBeNull();
      expect(untilReturn(rows[0] as never, 2, NOW + age).due).toBeNull();
    }
  });
});

describe("dating an answer that uses several balances", () => {
  const zone = process.env.TZ;
  beforeAll(() => {
    process.env.TZ = "America/New_York";
  });
  afterAll(() => {
    process.env.TZ = zone ?? "Etc/UTC";
  });

  const at = (time: string) => Date.parse(`2026-12-${time}:00-05:00`);
  const seen = (observedAt: number) => ({
    label: String(observedAt),
    left: 50,
    run: 1,
    review: 1,
    observedAt,
    expiresAt: observedAt + 90_000,
  });

  test("keeps one time for balances observed within the same minute", () => {
    const rows = [seen(at("22T00:07")), seen(at("22T00:07") + 30_000)];
    expect(basis(rows, at("22T00:11"))).toMatch(/^Based on your balance at 12:07\sAM, 4 min ago$/);
  });

  test("names the range when observation times differ", () => {
    const rows = [seen(at("22T09:07")), seen(at("22T07:05"))];
    expect(basis(rows, at("22T09:11"))).toMatch(
      /^Based on balances last seen between 7:05\sAM and 9:07\sAM, the oldest 2 h 6 min ago$/
    );
  });

  test("includes the dates when the range crosses midnight", () => {
    const rows = [seen(at("21T22:05")), seen(at("22T00:07"))];
    expect(basis(rows, at("22T00:11"))).toMatch(
      /^Based on balances last seen between Dec 21(,| at) 10:05\sPM and Dec 22(,| at) 12:07\sAM, the oldest 2 h 6 min ago$/
    );
  });

  test("covers only the last-seen balances beside a current one", () => {
    const now = at("22T00:11");
    expect(basis([seen(at("22T00:07")), seen(now - 1000)], now)).toMatch(
      /^Last-seen balances are from 12:07\sAM, 4 min ago$/
    );
    expect(basis([seen(at("22T00:07")), seen(at("22T00:05")), seen(now - 1000)], now)).toMatch(
      /^Last-seen balances are from between 12:05\sAM and 12:07\sAM, the oldest 6 min ago$/
    );
  });
});

describe("chart columns", () => {
  test("draws every count while each still has its own column", () => {
    expect(chartCounts(0, 2)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(chartCounts(12, 66)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  });
  test("shows the crossing point and the entered count of a large workload", () => {
    expect(chartCounts(68, 66)).toEqual([0, 66, 67, 68]);
    expect(chartCounts(67, 66)).toEqual([0, 66, 67]);
    expect(chartCounts(20, 66)).toEqual([0, 20, 66, 67]);
    expect(chartCounts(1000, null)).toEqual([0, 1, 1000]);
    expect(chartCounts(1000, -1)).toEqual([0, 1, 1000]);
  });
});

describe("one crossing rule", () => {
  const plan = (run: number, count: number) =>
    project([{ ...firstRow(example.rows), left: 0.3, review: 0, run }], count, false, NOW);

  test("gives the maximum and the balance sign the same answer at a near miss", () => {
    const { maximum, rows } = plan(0.100000001, 3);
    expect(maximum).toBe(2);
    expect(rows[0]?.balance).toBeLessThan(0);
    expect(rows[0]?.balanceAt(2)).toBeGreaterThan(0);
  });

  test("counts an exact decimal fit despite floating point", () => {
    const { maximum, rows } = plan(0.1, 3);
    expect(maximum).toBe(3);
    expect(rows[0]?.balance).toBe(0);
    expect(rows[0]?.balanceAt(4)).toBeLessThan(0);
  });
});

test("never offers a column past the run limit", () => {
  expect(chartCounts(13, 66_000)).toEqual([0, 13]);
  expect(chartCounts(13, 10_000)).toEqual([0, 13, 10_000]);
});

test("finds the crossing from what is really left, not from the rounded balance", () => {
  const row = { ...firstRow(example.rows), left: 0.000001004, review: 0, run: 0.000000001 };
  const { maximum, rows } = project([row], 1004, false, NOW);
  expect(maximum).toBe(1004);
  expect(rows[0]?.balanceAt(1004)).toBeGreaterThanOrEqual(0);
  expect(rows[0]?.balanceAt(1005)).toBeLessThan(0);
});

describe("usable Fable under the shared week", () => {
  const pair = (
    fableLeft: number,
    sharedLeft: number,
    fable: Partial<PlanRow> = {},
    shared: Partial<PlanRow> = {}
  ) =>
    exampleWindows.rows.map((row) => {
      if (row.durationMinutes !== 10080) return row;
      return row.scope === "all"
        ? { ...row, left: sharedLeft, ...shared }
        : { ...row, left: fableLeft, ...fable };
    });
  const answer = (rows: PlanRow[]) => fableUsable(rows, scenarioStart);

  test("says how much is usable and which limit binds", () => {
    expect(answer(pair(90, 10))).toEqual({ usable: 20, binds: "shared" });
    expect(answer(pair(20, 40))).toEqual({ usable: 20, binds: "fable" });
    expect(answer(pair(20, 10))).toEqual({ usable: 20, binds: "both" });
  });

  test("rounds the usable amount down, never up, without losing an exact value", () => {
    expect(answer(pair(90, 0.503))).toEqual({ usable: 1, binds: "shared" });
    expect(answer(pair(90, 0.575))).toEqual({ usable: 1.15, binds: "shared" });
    expect(answer(pair(90, 10))).toEqual({ usable: 20, binds: "shared" });
  });

  test("tells the reasons it is unknown apart", () => {
    expect(answer(pair(20, 40, { share: null }))).toEqual({ unknown: "no-share" });
    expect(answer(pair(20, 40, { observedAt: scenarioStart - 60_000 }))).toEqual({
      unknown: "times-differ",
    });
    expect(answer(pair(20, 40, { resetAt: scenarioStart + 3_600_000 }))).toEqual({
      unknown: "renewals-differ",
    });
    expect(answer(pair(20, 40, { resetAt: scenarioStart - 1 }))).toEqual({
      unknown: "renewal-passed",
    });
    expect(answer(pair(20, 40, { issue: "Unavailable" }))).toEqual({ unknown: "unusable" });
    expect(answer(pair(20, 40).filter((row) => row.scope !== "all"))).toEqual({
      unknown: "unusable",
    });
    expect(answer(pair(20, 80))).toEqual({ unknown: "contradict" });
  });

  test("is unknown exactly when the reset comparison is withheld", () => {
    for (const rows of [
      pair(20, 80),
      pair(20, 40, { share: 0 }),
      pair(20, 40, { resetAt: null }),
      pair(20, 40, { observedAt: null }),
    ]) {
      expect(answer(rows)).toHaveProperty("unknown");
      expect(compareReset(rows, 0, "none", scenarioStart)).toBeNull();
    }
  });
});
