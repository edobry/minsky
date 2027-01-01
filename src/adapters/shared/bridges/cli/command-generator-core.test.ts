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

// Exercise the generated action in a child so its exit code and registry stay isolated.
// Only the command's result is synthetic. Commander and the text formatter run normally.
const action = `
import { sharedCommandRegistry, CommandCategory } from "../../command-registry";
import { CommandGeneratorCore } from "./command-generator-core";
import { CommandCustomizationManager } from "./command-customization-manager";
import { ParameterProcessor } from "./parameter-processor";
import { DefaultCommandResultFormatter } from "./result-formatter";
const result = JSON.parse(process.argv[1]);
sharedCommandRegistry.registerCommand({
  id: "${LINT}", name: "lint", category: CommandCategory.TOOLS,
  description: "Return a controlled lint result", parameters: {},
  requiresSetup: false, execute: async () => result
});
const bridge = new CommandGeneratorCore({
  customizationManager: new CommandCustomizationManager(),
  parameterProcessor: new ParameterProcessor(),
  resultFormatter: new DefaultCommandResultFormatter()
});
const command = bridge.generateCommand("${LINT}", { viaFactory: true });
await command.parseAsync([], { from: "user" });
`;

describe("generated lint command", () => {
  test.each([
    { status: "pass", errorCount: 0, expectedExit: 0 },
    { status: "fail", errorCount: 1, expectedExit: 1 },
  ])(
    "prints the $status verdict and signals it to the shell",
    async ({ status, errorCount, expectedExit }) => {
      const result = { success: expectedExit === 0, status, errorCount, warningCount: 0 };
      const child = Bun.spawn([process.execPath, "-e", action, JSON.stringify(result)], {
        cwd: import.meta.dir,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [exit, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      expect(exit, stderr).toBe(expectedExit);
      expect(stdout).toContain(`status: ${status}`);
      expect(stdout).toContain(`errorCount: ${errorCount}`);
    }
  );
});
