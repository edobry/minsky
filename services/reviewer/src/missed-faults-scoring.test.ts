import { describe, expect, test } from "bun:test";
import type { MissedFaultRow, MissedFaultVerdict } from "./missed-faults-corpus";
import {
  compareReplays,
  formatComparison,
  formatScore,
  foundByOneOnly,
  matchWidth,
  readReviewResults,
  reviewFileName,
  runDifferences,
  scoreReplay,
  tallyRows,
  type ReplayRunInfo,
  type ReviewResult,
} from "./missed-faults-scoring";
import type { SubmitFindingArgs } from "./output-tools";
import { memoryStore } from "./test-helpers/memory-replay-store";

const AT = "2026-01-02T03:04:05.000Z";
const SERIOUS = "REAL-SERIOUS";
const FILE = "src/a.ts";
const SERIOUS_MATCHES = "Location matches for serious faults";
const MATCH_LIMIT = "Neither width sets a lower or upper bound on actual detection.";

function rowOf(
  prNumber: number,
  over: { line?: number; lineEnd?: number; verdict?: MissedFaultVerdict; model?: string } = {}
): MissedFaultRow {
  return {
    id: `pr-${prNumber}-mf${prNumber}-${over.line ?? 100}`,
    corpusVersion: "v1",
    source: "fresh-review-checked",
    prNumber,
    mergeCommit: "a".repeat(40),
    firstReviewModel: over.model ?? "model-a",
    finding: {
      file: FILE,
      line: over.line ?? 100,
      lineEnd: over.lineEnd ?? null,
      summary: "s",
      details: "d",
    },
    check: {
      verdict: over.verdict ?? SERIOUS,
      kind: "logic",
      checkedAt: AT,
      claimOnlyVerdict: null,
    },
    codeContextWindow: "x",
  };
}

function findingAt(line: number, over: Partial<SubmitFindingArgs> = {}): SubmitFindingArgs {
  return { severity: "BLOCKING", file: FILE, line, summary: "s", details: "d", ...over };
}

function reviewed(
  prNumber: number,
  findings: SubmitFindingArgs[],
  inputHash = "input"
): ReviewResult {
  return {
    version: 1,
    prNumber,
    mergeCommit: "a".repeat(40),
    at: AT,
    status: "reviewed",
    inputHash,
    parts: 1,
    durationMs: 1,
    promptTokens: 1,
    completionTokens: 1,
    findings,
    conclusions: [],
  };
}

function notReviewed(
  prNumber: number,
  status: "failed" | "left-out",
  reason: string
): ReviewResult {
  return { version: 1, prNumber, mergeCommit: "a".repeat(40), at: AT, status, reason };
}

describe("matchWidth", () => {
  const fault = { file: FILE, line: 100, lineEnd: 110 };

  test("is narrow up to 5 lines from the nearest end of the row's range", () => {
    expect(matchWidth({ file: FILE, line: 95 }, fault)).toBe("narrow");
    expect(matchWidth({ file: FILE, line: 94 }, fault)).toBe("wide");
    expect(matchWidth({ file: FILE, line: 115 }, fault)).toBe("narrow");
    expect(matchWidth({ file: FILE, line: 116 }, fault)).toBe("wide");
  });

  test("measures a reported range from its nearest end, also when it is written backwards", () => {
    expect(matchWidth({ file: FILE, line: 80, lineEnd: 95 }, fault)).toBe("narrow");
    expect(matchWidth({ file: FILE, line: 95, lineEnd: 80 }, fault)).toBe("narrow");
    expect(matchWidth({ file: FILE, line: 80, lineEnd: 94 }, fault)).toBe("wide");
    expect(matchWidth({ file: FILE, line: 1, lineEnd: 500 }, fault)).toBe("narrow");
  });

  test("is only wide without a line, or with a line of the old file", () => {
    expect(matchWidth({ file: FILE }, fault)).toBe("wide");
    expect(matchWidth({ file: FILE, line: 100, side: "LEFT" }, fault)).toBe("wide");
  });

  test("needs the same file, however its path is written", () => {
    expect(matchWidth({ file: `./${FILE}`, line: 100 }, fault)).toBe("narrow");
    expect(matchWidth({ file: "src/b.ts", line: 100 }, fault)).toBeNull();
  });
});

describe("scoreReplay", () => {
  test("distinguishes narrow, wide-only and absent location matches", () => {
    const rows = [rowOf(1), rowOf(2), rowOf(3)];
    const score = scoreReplay(rows, [
      reviewed(1, [findingAt(103)]),
      reviewed(2, [findingAt(300)]),
      reviewed(3, [findingAt(100, { file: "src/b.ts" })]),
    ]);

    expect(tallyRows(score.rows, "narrow", SERIOUS)).toMatchObject({ found: 1, scored: 3 });
    expect(tallyRows(score.rows, "wide", SERIOUS)).toMatchObject({ found: 2, scored: 3 });
    expect(score.blockingFindings).toBe(3);
    expect(score.blockingWithoutRow).toEqual({ narrow: 2, wide: 1 });
  });

  test("counts a remark as a location match, but not as blocking", () => {
    const score = scoreReplay(
      [rowOf(1)],
      [reviewed(1, [findingAt(100, { severity: "NON-BLOCKING" })])]
    );
    expect(tallyRows(score.rows, "narrow", SERIOUS)).toMatchObject({
      found: 1,
      foundAsBlocking: 0,
    });
    expect(score.blockingFindings).toBe(0);
  });

  test("counts an unrelated finding near a false claim only as a location match", () => {
    const row = rowOf(1, { verdict: "FALSE" });
    const claim = { ...row, finding: { ...row.finding, summary: "The sort loses duplicates" } };
    const rows = [claim, rowOf(2, { verdict: "FALSE" })];
    const unrelated = findingAt(103, { summary: "This loop opens a connection per row" });

    const score = scoreReplay(rows, [reviewed(1, [unrelated]), reviewed(2, [])]);
    const empty = scoreReplay(rows, [reviewed(1, []), reviewed(2, [])]);
    const single = formatScore(score);
    const paired = formatComparison(compareReplays(score, empty), { first: "old", second: "new" });

    // Proximity alone cannot establish that the reviewer repeated the claim.
    expect(tallyRows(score.rows, "narrow", "FALSE")).toMatchObject({ found: 1, scored: 2 });
    expect(tallyRows(score.rows, "narrow", SERIOUS)).toMatchObject({ found: 0, scored: 0 });
    expect(single).toContain("Location matches for false claims: 1 of 2");
    expect(paired).toContain("Location matches for false claims: old 1, new 0, of 2");
    for (const report of [single, paired]) {
      expect(report).toContain(MATCH_LIMIT);
      expect(report).not.toContain("claims repeated");
    }
  });

  test("keeps failed, left-out and unstarted reviews out of every denominator, and lists them", () => {
    const rows = [rowOf(1), rowOf(2), rowOf(3), rowOf(4)];
    const score = scoreReplay(rows, [
      reviewed(1, []),
      notReviewed(2, "failed", "the call timed out"),
      notReviewed(3, "left-out", "not reviewed: too large"),
    ]);

    expect(score.rows.map((o) => o.state)).toEqual(["scored", "failed", "left-out", "not-run"]);
    for (const width of ["narrow", "wide"] as const) {
      expect(tallyRows(score.rows, width, SERIOUS)).toEqual({
        found: 0,
        foundAsBlocking: 0,
        scored: 1,
        inCorpus: 4,
      });
    }
    const text = formatScore(score);
    expect(text).toContain(`${SERIOUS_MATCHES}: 0 of 1 (0 as blocking, 3 of 4 not scored)`);
    expect(text).toContain("#2 pr-2-mf2-100 (REAL-SERIOUS): failed, the call timed out");
    expect(text).toContain("#3 pr-3-mf3-100 (REAL-SERIOUS): left-out, not reviewed: too large");
  });

  test("does not score a row whose file no review sees", () => {
    const row = rowOf(1);
    const locked = { ...row, finding: { ...row.finding, file: "deploy/bun.lock" } };
    const score = scoreReplay([locked], [reviewed(1, [])]);
    expect(score.rows[0]?.state).toBe("not-reviewable");
    expect(tallyRows(score.rows, "wide", SERIOUS)).toMatchObject({ scored: 0, inCorpus: 1 });
  });

  test("splits the figures by the model of the first review", () => {
    const rows = [rowOf(1, { model: "model-a" }), rowOf(2, { model: "model-b" })];
    const text = formatScore(scoreReplay(rows, [reviewed(1, [findingAt(100)]), reviewed(2, [])]));
    expect(text).toContain(`first review by model-a:\n    ${SERIOUS_MATCHES}: 1 of 1`);
    expect(text).toContain(`first review by model-b:\n    ${SERIOUS_MATCHES}: 0 of 1`);
  });
});

describe("compareReplays", () => {
  const rows = [rowOf(1), rowOf(2), rowOf(3), rowOf(4)];
  const first = scoreReplay(rows, [
    reviewed(1, [findingAt(100)]),
    reviewed(2, []),
    reviewed(3, [findingAt(100)]),
    notReviewed(4, "failed", "x"),
  ]);
  const second = scoreReplay(rows, [
    reviewed(1, [findingAt(300)]),
    reviewed(2, [findingAt(100)]),
    reviewed(3, [findingAt(100)]),
    reviewed(4, [findingAt(100)]),
  ]);
  const comparison = compareReplays(first, second);
  const ids = (found: MissedFaultRow[]) => found.map((row) => row.prNumber);

  test("names rows with location matches in only one run at each width", () => {
    const narrow = foundByOneOnly(comparison, "narrow");
    expect(ids(narrow.onlyFirst)).toEqual([1]);
    expect(ids(narrow.onlySecond)).toEqual([2]);
    const wide = foundByOneOnly(comparison, "wide");
    expect(ids(wide.onlyFirst)).toEqual([]);
    expect(ids(wide.onlySecond)).toEqual([2]);
  });

  test("compares only what both runs scored, and lists the rest", () => {
    const text = formatComparison(comparison, { first: "old", second: "new" });
    expect(text).toContain("Rows scored in both runs: 3");
    expect(text).toContain(`${SERIOUS_MATCHES}: old 2, new 2, of 3`);
    expect(text).toContain("pr-4-mf4-100: old failed, new scored");
  });
});

describe("runDifferences", () => {
  const info: ReplayRunInfo = {
    version: 1,
    label: "x",
    provider: "anthropic",
    model: "m",
    effort: "medium",
    corpusHash: "c",
    settingsHash: "s",
    startedAt: AT,
  };

  test("counts the reviews that got other prompts, among those both runs finished", () => {
    const first = { info, results: [reviewed(1, []), reviewed(2, []), reviewed(3, [])] };
    const second = {
      info,
      results: [reviewed(1, []), reviewed(2, [], "other"), notReviewed(3, "failed", "x")],
    };
    expect(runDifferences(first, first)).toEqual([]);
    expect(runDifferences(first, second)).toEqual(["prompts of 1 of 2 reviews"]);
  });
});

describe("readReviewResults", () => {
  test("refuses a file of another version and names it", () => {
    const result = reviewed(1, []);
    const name = reviewFileName(result);
    const store = memoryStore({ [name]: JSON.stringify({ ...result, version: 2 }) });
    expect(() => readReviewResults(store)).toThrow(name);
  });
});
