import { describe, expect, test } from "bun:test";
import {
  evaluateRaisedLimits,
  findRaisedLimits,
  formatRaisedLimits,
} from "./raised-limit-detector";

const TITLE = "fix(mt#5732): Allow slow completion generation";

function diffOf(path: string, removed: string[], added: string[]): string {
  return [
    `diff --git a/${path} b/${path}`,
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -10,${removed.length} +10,${added.length} @@ context`,
    ...removed.map((line) => `-${line}`),
    ...added.map((line) => `+${line}`),
  ].join("\n");
}

/** The change of mt#5732: the literal became a new constant in another part of the file. */
const MT_5732 = [
  "diff --git a/src/hooks/pre-commit.ts b/src/hooks/pre-commit.ts",
  "--- a/src/hooks/pre-commit.ts",
  "+++ b/src/hooks/pre-commit.ts",
  "@@ -228,0 +229,4 @@ export function runInstrumentedStep(",
  "+// mt#5732: macOS background scheduling stretched a successful 1.55s generation to",
  "+const MANIFEST_TIMEOUT_MS = 60_000;",
  "@@ -2119 +2117 @@ export class PreCommitHook {",
  "-        timeout: 15000,",
  "+        timeout: MANIFEST_TIMEOUT_MS,",
].join("\n");

const FOUND_5732 = { path: "src/hooks/pre-commit.ts", name: "timeout", from: 15_000, to: 60_000 };
const CALL_X_5 = "x({ timeout: 5 })";
const CALL_Y_10 = "y({ timeout: 10 })";

describe("findRaisedLimits", () => {
  test("finds the change of mt#5732, where the literal became a constant", () => {
    expect(findRaisedLimits(MT_5732)).toEqual([FOUND_5732]);
  });

  test.each([
    [
      "a constant",
      "src/a.ts",
      "const LINT_TIMEOUT_MS = 60_000;",
      "const LINT_TIMEOUT_MS = 180_000;",
    ],
    [
      "a product",
      "src/a.ts",
      "const deadlineMs = 5 * 60 * 1000;",
      "const deadlineMs = 10 * 60_000;",
    ],
    ["a default", "src/a.ts", "timeoutMs: number = 500,", "timeoutMs: number = 900,"],
    ["a call", "src/a.ts", "AbortSignal.timeout(5_000)", "AbortSignal.timeout(9_000)"],
    ["a shell flag with =", "scripts/a.sh", "bun test --timeout=15000", "bun test --timeout=30000"],
    [
      "a shell flag with space",
      "scripts/a.sh",
      "bun test --timeout 15000",
      "bun test --timeout 30000",
    ],
    ["a decimal value", "evals/agent/run.py", "timeout=1.5,", "timeout=1.9,"],
    ["a JS/TS private field", "src/a.ts", "  #timeoutMs = 5_000;", "  #timeoutMs = 9_000;"],
    ["a CI job", ".github/workflows/ci.yml", "timeout-minutes: 15", "timeout-minutes: 25"],
  ])("finds %s that went up", (_name, path, before, after) => {
    expect(findRaisedLimits(diffOf(path, [before], [after]))).toHaveLength(1);
  });

  test("finds a raised limit in a renamed file", () => {
    const diff = [
      "diff --git a/src/a.ts b/src/b.ts",
      "similarity index 90%",
      "rename from src/a.ts",
      "rename to src/b.ts",
      "--- a/src/a.ts",
      "+++ b/src/b.ts",
      "@@ -10 +10 @@",
      "-timeout: 15000,",
      "+timeout: 60000,",
    ].join("\n");
    expect(findRaisedLimits(diff)).toEqual([
      { path: "src/b.ts", name: "timeout", from: 15_000, to: 60_000 },
    ]);
  });

  test("finds a raised limit when two callsites swap timeout values in one hunk", () => {
    const diff = diffOf(
      "src/a.ts",
      [CALL_X_5, CALL_Y_10],
      ["x({ timeout: 10 })", "y({ timeout: 5 })"]
    );
    expect(findRaisedLimits(diff)).toEqual([
      { path: "src/a.ts", name: "timeout", from: 5, to: 10 },
    ]);
  });

  test("finds both raised limits when two generic limits increase on the same line", () => {
    const diff = diffOf(
      "src/a.ts",
      ["run({ timeout: 5000, deadline: 10000 })"],
      ["run({ timeout: 6000, deadline: 12000 })"]
    );
    expect(findRaisedLimits(diff)).toEqual([
      { path: "src/a.ts", name: "timeout", from: 5_000, to: 6_000 },
      { path: "src/a.ts", name: "deadline", from: 10_000, to: 12_000 },
    ]);
  });

  test("finds a raised specific constant even when its declaration shape changes", () => {
    const diff = diffOf(
      "src/a.ts",
      ["const LINT_TIMEOUT_MS = 15_000;"],
      ["export const LINT_TIMEOUT_MS: number = 60_000;"]
    );
    expect(findRaisedLimits(diff)).toEqual([
      { path: "src/a.ts", name: "LINT_TIMEOUT_MS", from: 15_000, to: 60_000 },
    ]);
  });

  test.each([
    ["a lowered limit", "src/a.ts", ["timeout: 9000,"], ["timeout: 5000,"]],
    [
      "an unchanged limit on a changed line",
      "src/a.ts",
      ["run(a, { timeout: 5 })"],
      ["run(b, { timeout: 5 })"],
    ],
    ["a new limit", "src/a.ts", [], ["timeout: 5000,"]],
    [
      "an unrelated callsite replacing another with a higher generic timeout",
      "src/a.ts",
      [CALL_X_5],
      ["z({ timeout: 10 })"],
    ],
    [
      "a new limit inserted before an existing same-named limit in one hunk",
      "src/a.ts",
      ["run(b, { timeout: 10 })"],
      ["run(a, { timeout: 20 })", "run(c, { timeout: 10 })"],
    ],
    [
      "a deleted limit beside an existing same-named limit in one hunk",
      "src/a.ts",
      [CALL_X_5, CALL_Y_10],
      ["z({ timeout: 10 })"],
    ],
    [
      "reordered same-named limits in one rewritten hunk",
      "src/a.ts",
      [CALL_X_5, CALL_Y_10],
      [CALL_Y_10, CALL_X_5],
    ],
    [
      "reordered and lowered same-named limits in one hunk",
      "src/a.ts",
      [CALL_X_5, CALL_Y_10],
      ["y({ timeout: 8 })", "x({ timeout: 3 })"],
    ],
    ["a comment", "src/a.ts", ["// timeout: 5"], ["// timeout: 9"]],
    ["a Python hash comment", "evals/agent/run.py", ["# timeout=5"], ["# timeout=9"]],
    ["another number", "src/a.ts", ["retries: 2,"], ["retries: 5,"]],
    [
      "a limit whose new value is not in the diff",
      "src/a.ts",
      ["timeout: 5,"],
      ["timeout: LIMIT_MS,"],
    ],
    ["a JS/TS test file", "src/a.test.ts", ["timeout: 5,"], ["timeout: 9,"]],
    [
      "a Python test_*.py file",
      "evals/agent/test_cancellation.py",
      ["h.wait(timeout=20)"],
      ["h.wait(timeout=40)"],
    ],
    ["a Python *_test.py file", "evals/agent/capacity_test.py", ["timeout=20"], ["timeout=40"]],
    ["a Python conftest.py file", "evals/agent/conftest.py", ["timeout=20"], ["timeout=40"]],
    ["test support", "tests/setup.ts", ["timeout: 5,"], ["timeout: 9,"]],
    ["a generated copy", ".claude/hooks/a.ts", ["timeout: 5,"], ["timeout: 9,"]],
    ["documentation", "docs/a.md", ["timeout: 5"], ["timeout: 9"]],
  ])("ignores %s", (_name, path, removed, added) => {
    expect(findRaisedLimits(diffOf(path, removed, added))).toEqual([]);
  });

  test("ignores a limit moved between hunks", () => {
    const diff = [
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -10 +9,0 @@",
      "-run(a, { timeout: 10 })",
      "@@ -40,0 +40 @@",
      "+run(a, { timeout: 10 })",
    ].join("\n");
    expect(findRaisedLimits(diff)).toEqual([]);
  });

  test("a line that starts with ++ or -- in the file is not taken for a file header", () => {
    const diff = `${diffOf("src/a.ts", ["-- x"], ["++ y"])}\n@@ -20 +20 @@\n-timeout: 5,\n+timeout: 9,`;
    expect(findRaisedLimits(diff)).toEqual([{ path: "src/a.ts", name: "timeout", from: 5, to: 9 }]);
  });
});

describe("evaluateRaisedLimits", () => {
  const withReason = (reason: string) => `${TITLE}\n\nWhy.\n\nLimit raised: ${reason}`;

  test("refuses mt#5732 as it was committed", () => {
    expect(evaluateRaisedLimits(TITLE, MT_5732)).toEqual([FOUND_5732]);
  });

  test.each([
    ["a cause", "the check now covers three projects instead of one"],
    [
      "the concrete macOS background-priority cause from mt#5946",
      "macOS background scheduling ran the completion generator at lower priority",
    ],
    ["a concise concrete scheduling mechanism", "macOS scheduler priority inversion"],
    [
      "a timeout symptom paired with the mt#5946 concrete scheduling cause",
      "the step timed out because macOS background scheduling ran the generator at lower priority",
    ],
    [
      "a concrete cause paired with a statement about the old budget",
      "generation now checks three projects, so 15 s was not enough",
    ],
    [
      "a timeout symptom paired with a concrete cause",
      "the step timed out because generation now checks three projects",
    ],
    [
      "a concrete cause before so even when the consequence has a nested because-timeout",
      "the check now covers three projects, so we raised the limit because the step timed out",
    ],
    [
      "a concrete cause after because followed by a consequence after so",
      "the step timed out because generation now checks three projects, so 15 s was not enough",
    ],
    ["a follow-up", "slow when many workers run, cause unknown, mt#5999 finds it"],
    [
      "a follow-up alongside a timeout restatement",
      "the step timed out in CI, mt#5999 investigates",
    ],
  ])("accepts %s", (_name, reason) => {
    expect(evaluateRaisedLimits(withReason(reason), MT_5732)).toEqual([]);
  });

  test.each([
    ["only that the machine was busy", "the Mac is busy"],
    ["only that it was slow", "generation can be slow under load"],
    ["only that it took longer", "it took longer than 15 s"],
    ["only that it timed out", "the step timed out"],
    ["only that it needs more time", "needs more time"],
    ["only that the old limit was not enough", "15 s was not enough"],
    ["only that the old limit was too short", "15 s was too short"],
    ["two chained non-cause restatements", "it was slow, so 15 s was not enough"],
    [
      "a busy-machine excuse paired with a budget-exceeded consequence",
      "the machine was busy, so the operation exceeded its budget",
    ],
    [
      "a busy-machine excuse before so even when the consequence has a nested because",
      "the machine was busy, so we raised the limit because the step failed to finish",
    ],
    [
      "a bare limit-change statement before a purpose clause ending in a busy-machine excuse",
      "We raised the limit so the step could finish because the machine was busy",
    ],
    [
      "a bare limit-change statement paired only with a purpose clause",
      "We raised the limit so the step could finish",
    ],
    [
      "a budget-exceeded symptom caused by a busy machine",
      "the operation exceeded its budget because the machine was busy",
    ],
    ["only that the operation exceeded its budget", "the operation exceeded its budget"],
    ["vague scheduling jitter without a cause", "macOS scheduling jitter"],
    ["a bare scheduling sluggishness restatement", "macOS scheduler was very sluggish"],
    ["a bare scheduling subsystem label", "macOS scheduling"],
    ["a bare background scheduling label", "macOS background scheduling"],
    ["an unknown cause", "the exact cause stays unconfirmed"],
    ["the task of the commit itself as follow-up", "slow scheduling, see mt#5732"],
    ["nothing", ""],
  ])("does not accept %s", (_name, reason) => {
    expect(evaluateRaisedLimits(withReason(reason), MT_5732)).toHaveLength(1);
  });

  test("asks for nothing when no limit went up", () => {
    expect(evaluateRaisedLimits(TITLE, diffOf("src/a.ts", ["a"], ["b"]))).toEqual([]);
  });
});

describe("formatRaisedLimits", () => {
  test("names the file, both values and the line to add", () => {
    const text = formatRaisedLimits([FOUND_5732]);
    expect(text).toContain("src/hooks/pre-commit.ts: timeout 15000 -> 60000");
    expect(text).toContain("Limit raised:");
  });
});
