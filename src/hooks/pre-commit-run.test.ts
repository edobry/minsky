/**
 * What `PreCommitHook.run()` does with a step's verdict, and what the lint step's
 * verdict is.
 *
 * Steps are chosen by name through the constructor's `runStep` seam, so no test
 * here runs the real formatter, type check or test gate.
 */

/* eslint-disable custom/no-real-fs-in-tests -- the lint step reads the staged set with git, which does not go through the injected exec seam. A per-run mkdtemp keeps the rule's fixed-path race from applying. */
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PreCommitHook, type HookResult, type runInstrumentedStep } from "./pre-commit";
import { evaluateLintSummary } from "./pre-commit-lint-scope";

type Exec = ConstructorParameters<typeof PreCommitHook>[1];
type RunStep = typeof runInstrumentedStep;

/** The one step these tests let run for real. */
const LINT_STEP = "eslint-validation";
const PASS: HookResult = { success: true, message: "stubbed step passed", exitCode: 0 };

/** Run the hook with `verdict` deciding each step; report which steps were asked for. */
async function runWith(verdict: RunStep, root = "/nonexistent", exec?: Exec) {
  const asked: string[] = [];
  const runStep: RunStep = (name, fn, overrideEnvVar) => {
    asked.push(name);
    return verdict(name, fn, overrideEnvVar);
  };
  const hook = new PreCommitHook(root, exec, undefined, undefined, runStep);
  return { result: await hook.run(), asked };
}

describe("evaluateLintSummary", () => {
  test("one error blocks", () => {
    expect(evaluateLintSummary({ errorCount: 1, warningCount: 0 })).toEqual({
      success: false,
      message: "ESLint found 1 error(s)",
      exitCode: 1,
    });
  });

  test("one warning blocks", () => {
    expect(evaluateLintSummary({ errorCount: 0, warningCount: 1 })).toEqual({
      success: false,
      message: "ESLint found 1 warnings (over 0 threshold)",
      exitCode: 1,
    });
  });

  test("a clean run passes", () => {
    expect(evaluateLintSummary({ errorCount: 0, warningCount: 0 })).toMatchObject({
      success: true,
      exitCode: 0,
    });
  });
});

describe("PreCommitHook.run()", () => {
  test("a failed step ends the run with that step's result, whichever step it is", async () => {
    const all = await runWith(async () => PASS);
    expect(all.result.success).toBe(true);
    expect(all.asked).toEqual(expect.arrayContaining(["type-check", LINT_STEP, "secret-scanning"]));

    for (const [index, failing] of all.asked.entries()) {
      const failure = { success: false, message: `${failing} failed`, exitCode: 1 };
      const run = await runWith(async (name) => (name === failing ? failure : PASS));

      expect(run.result).toEqual(failure);
      expect(run.asked).toEqual(all.asked.slice(0, index + 1));
    }
  });

  describe("with the real lint step", () => {
    let repoRoot: string;

    beforeAll(() => {
      repoRoot = mkdtempSync(join(tmpdir(), "precommit-run-"));
      const git = (...args: string[]) => {
        const run = Bun.spawnSync(["git", ...args], { cwd: repoRoot });
        expect(run.exitCode).toBe(0);
      };
      git("init", "--quiet");
      writeFileSync(join(repoRoot, "staged.ts"), "export const x = 1;\n");
      git("add", "staged.ts");
    });

    afterAll(() => {
      rmSync(repoRoot, { recursive: true, force: true });
    });

    /** Every step stubbed to pass except ESLint, which runs against a fake report. */
    function lintReporting(errorCount: number, warningCount: number) {
      const report = JSON.stringify([{ errorCount, warningCount }]);
      // ESLint exits non-zero when it finds errors, so the report arrives on a rejection.
      const exec = (async () => {
        const output = { stdout: report, stderr: "" };
        if (errorCount > 0) throw Object.assign(new Error("eslint exited 1"), output);
        return output;
      }) as unknown as Exec;
      return runWith(async (name, fn) => (name === LINT_STEP ? fn() : PASS), repoRoot, exec);
    }

    test.each([
      [2, 0, "ESLint found 2 error(s)"],
      [0, 3, "ESLint found 3 warnings (over 0 threshold)"],
    ])("%i errors and %i warnings block the commit", async (errors, warnings, message) => {
      const run = await lintReporting(errors, warnings);

      expect(run.result).toEqual({ success: false, message, exitCode: 1 });
      expect(run.asked.at(-1)).toBe(LINT_STEP);
    });

    test("a clean report lets the run go on to the later steps", async () => {
      const run = await lintReporting(0, 0);

      expect(run.result.success).toBe(true);
      expect(run.asked).toContain("secret-scanning");
    });
  });
});
