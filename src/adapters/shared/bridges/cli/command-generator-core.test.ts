import { describe, expect, test } from "bun:test";
import { shouldSetFailureExitCode } from "./command-generator-core";

const START = "session.start";
const LINT = "validate.lint";
const FINDING = {
  success: false,
  status: "fail",
  errorCount: 1,
  warningCount: 0,
  ruleBreakdown: { "no-alert": 1 },
};

describe("CLI exit status from a returned command result", () => {
  test.each(["tasks.dispatch", "session.update", "session.generate_prompt"])(
    "%s reports a returned workspace failure to the shell",
    (id) => {
      const result = { success: false, reason: "verification" };
      expect(shouldSetFailureExitCode(id, result, undefined)).toBe(true);
      expect(shouldSetFailureExitCode(id, result, "0")).toBe(true);
      expect(shouldSetFailureExitCode(id, result, 4)).toBe(false);
      expect(shouldSetFailureExitCode(id, { success: true }, 0)).toBe(false);
      expect(shouldSetFailureExitCode(id, { reason: "verification" }, 0)).toBe(false);
    }
  );

  test("prepare-claude-handoff reports a blocked Clove setup to the shell", () => {
    const blocked = { status: "blocked", reason: "workspace-not-ready" };
    expect(shouldSetFailureExitCode("tasks.prepare-claude-handoff", blocked, 0)).toBe(true);
    expect(
      shouldSetFailureExitCode("tasks.prepare-claude-handoff", { status: "prepared" }, 0)
    ).toBe(false);
  });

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
import { getSessionCustomizations } from "../../../cli/customizations/session-customizations";
const result = JSON.parse(process.argv[1]);
const start = process.argv[2] === "${START}";
const id = start ? "${START}" : "${LINT}";
sharedCommandRegistry.registerCommand({
  id, name: start ? "start" : "lint", category: start ? CommandCategory.SESSION : CommandCategory.TOOLS,
  description: "Return a controlled command result", parameters: {},
  requiresSetup: false, execute: async () => result
});
const customizationManager = new CommandCustomizationManager();
if (start) customizationManager.registerCommandCustomization(id, getSessionCustomizations().options.commandOptions[id]);
const bridge = new CommandGeneratorCore({
  customizationManager,
  parameterProcessor: new ParameterProcessor(),
  resultFormatter: new DefaultCommandResultFormatter()
});
const command = bridge.generateCommand(id, { viaFactory: true });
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

describe("workspace start result through the generated CLI", () => {
  const sessionId = "b513b6f9-6cb9-4b84-9fa9-d8fd92dbc197";
  const result = {
    success: false,
    session: { sessionId, setup: { source: "clove", ready: false, reason: "compile" } },
  };
  async function run(value: unknown) {
    const child = Bun.spawn([process.execPath, "-e", action, JSON.stringify(value), START], {
      cwd: import.meta.dir,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 10000,
    });
    const [exit, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { exit, stdout, stderr };
  }

  test.each([false, true])(
    "a failed setup reports its reason and no path (quiet %s)",
    async (quiet) => {
      const { exit, stdout, stderr } = await run({ ...result, quiet });
      expect(stdout).not.toContain(sessionId);
      expect(stderr).toContain("compile");
      expect(exit).toBe(1);
    }
  );
  test("an early refusal also exits nonzero", async () => {
    const { exit, stdout, stderr } = await run({
      success: false,
      status: "stopped",
      reason: "target",
      sessionId,
    });
    expect(stdout).not.toContain(sessionId);
    expect(stderr).toContain("target");
    expect(exit).toBe(1);
  });
  test("JSON retains the failed result while signaling failure", async () => {
    const value = { ...result, quiet: true, json: true };
    const { exit, stdout } = await run(value);
    expect(JSON.parse(stdout)).toEqual(value);
    expect(exit).toBe(1);
    expect(shouldSetFailureExitCode(START, value, 3)).toBe(false);
  });
  test("a ready quiet start still prints only the path", async () => {
    const { exit, stdout, stderr } = await run({
      success: true,
      session: { sessionId },
      quiet: true,
    });
    expect(exit, stderr).toBe(0);
    expect(stdout.trim().split("\n")).toHaveLength(1);
    expect(stdout.trim()).toEndWith(`/sessions/${sessionId}`);
  });
});
