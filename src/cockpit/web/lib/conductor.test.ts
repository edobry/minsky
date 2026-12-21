import { describe, expect, test } from "bun:test";
import {
  compareReset,
  elapsedPercent,
  exampleWindows,
  scenarioStart,
  type ResetTiming,
} from "./conductor";
import { example, parseAssessment, project, readingIssue, untilReturn } from "./conductor";

const NOW = Date.parse("2026-12-19T18:00:00Z");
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
      { expiresAt: NOW },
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

test("only the expiring reading loses its projection", () => {
  const data = parseAssessment(
    snapshot([
      READING,
      {
        ...READING,
        allowance: { ...READING.allowance, durationMinutes: 300 },
        expiresAt: NOW + 1000,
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
  test("withholds the rate for missing dates, expired readings or a passed renewal", () => {
    for (const change of [
      { resetAt: null },
      { resetAt: NOW },
      { expiresAt: NOW },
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

  test("requires consistent, fresh, attributed readings from one weekly window", () => {
    for (const change of [
      { share: null },
      { share: 0 },
      { share: 1 },
      { observedAt: scenarioStart - 1 },
      { resetAt: null },
      { resetAt: scenarioStart + 1 },
      { issue: "Unavailable" },
      { expiresAt: scenarioStart },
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

  test("an aged reading is neutral last-observed, still withheld from planning", () => {
    const [row] = rowsAt(NOW + 141 * SECOND, { resetAt: NOW + 5 * HOUR });
    expect(readingIssue(row as never, NOW + 141 * SECOND)).toBe("Last observed");
    expect(readingIssue(row as never, NOW + 88 * SECOND)).toBeUndefined();
    expect(readingIssue(row as never, NOW + 90 * SECOND - 1000 + 1000)).toBe("Last observed");
  });

  test("past the hourly idle bound it is overdue", () => {
    const [row] = rowsAt(NOW, { resetAt: NOW + 9 * HOUR });
    expect(readingIssue(row as never, NOW - 1000 + HOUR)).toBe("Last observed");
    expect(readingIssue(row as never, NOW - 1000 + HOUR + 1)).toBe("Overdue");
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

  test("ordinary aging is not Incomplete and stays a withheld, neutral last-observed value", () => {
    const [row] = parse(stale, NOW).rows;
    expect(row?.issue).toBeUndefined();
    expect(row?.left).toBe(30);
    expect(readingIssue(row as never, NOW)).toBe("Last observed");
    expect(readingIssue(row as never, observedAt + MIN_90 - 1)).toBeUndefined();
  });

  test("the same observation parses identically as it goes from fresh to stale", () => {
    // assessedAt advances between the two responses; only freshness and gaps change.
    const first = parse(fresh, observedAt + 1000, observedAt + 1000).rows;
    const later = parse(stale, NOW).rows;
    expect(later).toEqual(first);
  });

  test("a source that says stale while its lifetime has not ended is contradictory", () => {
    const [row] = parse({ ...stale, expiresAt: NOW + 60_000 }, NOW).rows;
    expect(row?.issue).toBeDefined();
    expect(readingIssue(row as never, NOW)).not.toBe("Last observed");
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
