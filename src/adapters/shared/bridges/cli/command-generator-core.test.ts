import { describe, expect, test } from "bun:test";
import { shouldSetFailureExitCode } from "./command-generator-core";

const LINT = "validate.lint";
const FINDING = {
  success: false,
  status: "fail",
  errorCount: 1,
  warningCount: 0,
  ruleBreakdown: { "no-alert": 1 },
};

describe("CLI exit status from a returned command result", () => {
  test("signals failure when lint returns findings without throwing", () => {
    expect(shouldSetFailureExitCode(LINT, FINDING, undefined)).toBe(true);
  });

  test("signals a failed runner even when it reported no rule violations", () => {
    const runner = {
      ...FINDING,
      diagnostic: "ESLINT_RUNNER: eslint exited with code 2",
      ruleBreakdown: {},
    };
    expect(shouldSetFailureExitCode(LINT, runner, 0)).toBe(true);
  });

  test.each([0, 2])("keeps a passing verdict with %i warnings", (warningCount) => {
    const result = { success: true, status: "pass", errorCount: 0, warningCount };
    expect(shouldSetFailureExitCode(LINT, result, 0)).toBe(false);
  });

  test("treats a string zero as success before receiving a failed verdict", () => {
    expect(shouldSetFailureExitCode(LINT, FINDING, "0")).toBe(true);
  });

  test.each([7, "7"])("preserves a previously selected nonzero code %p", (code) => {
    expect(shouldSetFailureExitCode(LINT, FINDING, code)).toBe(false);
  });

  test("leaves other commands with similar result shapes alone", () => {
    expect(shouldSetFailureExitCode("validate.typecheck", FINDING, 0)).toBe(false);
  });

  test("does not infer a verdict from unrelated fields or output text", () => {
    for (const value of [undefined, null, "fail", { errorCount: 1 }, { success: false }]) {
      expect(shouldSetFailureExitCode(LINT, value, 0)).toBe(false);
    }
  });
});
