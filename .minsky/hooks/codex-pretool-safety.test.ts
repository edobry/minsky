import { describe, expect, test } from "bun:test";
import { run as checkBulkMutation } from "./block-concurrent-bulk-mutation";
import { preToolRegistrations } from "./dispatch-pretooluse";
import { runDispatcher } from "./dispatcher";
import { GUARD_REGISTRY } from "./registry";
import { DISPATCH_HOOK_FILENAME, baseInput, stubContext } from "./test-support/dispatcher-harness";
import type { HookOutput, ToolHookInput } from "./types";

const CODEX_DIR = "/work/tree/.codex/hooks";
const BULK_CHECK = "block-concurrent-bulk-mutation";
const SECRET_CHECK = "block-secret-file-read";
const TASK_CHECK = "require-duplicate-check-record";
const SHELL_CHECKS = [
  "check-guessed-session-path",
  SECRET_CHECK,
  BULK_CHECK,
  "block-bulk-process-kill",
  "block-live-cluster-deletion",
  "block-codex-app-open",
];

// Use the real guards and dispatcher. Only the process listing is synthetic.
// The command strings in the canaries are data and are never executed.
async function inspect(tool: string, args: Record<string, unknown>) {
  const denied: string[] = [];
  const errors: unknown[] = [];
  const output: HookOutput[] = [];
  const registrations = preToolRegistrations(CODEX_DIR).map((registration) =>
    registration.name === BULK_CHECK
      ? {
          ...registration,
          module: async () => ({
            run: (input: ToolHookInput) =>
              checkBulkMutation(input, stubContext(), () => [{ pid: 101, elapsed: "00:09" }]),
          }),
        }
      : registration
  );
  await runDispatcher("PreToolUse", {
    hookFilename: DISPATCH_HOOK_FILENAME,
    registrations,
    readInputFn: async () => ({
      ...baseInput({ tool_name: tool, tool_input: args }),
      turn_id: "example-turn",
    }),
    resolveDispatchContextFn: stubContext,
    writeOutputFn: (result) => output.push(result),
    recordGuardDenialFn: ({ guardName }) => denied.push(guardName),
    recordGuardErrorFn: (error) => errors.push(error),
    recordFireLogFn: () => {},
    logCalibrationRecordFn: () => {},
    stderrWrite: (message) => errors.push(message),
  });
  expect(errors).toEqual([]);
  const decisions = output.map((result) => result.hookSpecificOutput?.permissionDecision);
  expect(decisions.filter((decision) => decision === "deny")).toHaveLength(denied.length);
  return denied;
}

function example(guard: string): Record<string, unknown> {
  const input = GUARD_REGISTRY.find((entry) => entry.name === guard)?.canary?.input.tool_input;
  if (!input || typeof input !== "object") throw new Error(`No test input for ${guard}`);
  return { ...input };
}

describe("the Codex pre-tool dispatcher", () => {
  test("runs just reviewed denials, leaving the Claude registry intact", () => {
    expect(preToolRegistrations("/work/.codex/project/.claude/hooks")).toBe(GUARD_REGISTRY);
    const selected = preToolRegistrations(CODEX_DIR);
    expect(selected.map((entry) => entry.name).sort()).toEqual(
      [...SHELL_CHECKS, TASK_CHECK].sort()
    );
    expect(selected.every((entry) => entry.event === "PreToolUse" && entry.denyCapable)).toBe(true);
  });

  for (const tool of ["Bash", "mcp__minsky__session_exec"]) {
    for (const guard of SHELL_CHECKS) {
      test(`${tool} returns a denial from ${guard}`, async () => {
        expect(await inspect(tool, example(guard))).toEqual([guard]);
      });
    }
    test(`${tool} leaves an ordinary call alone`, async () => {
      expect(await inspect(tool, { command: "pwd" })).toEqual([]);
    });
  }

  for (const name of [
    "session_read_file",
    "session_grep_search",
    "repo_read_file",
    "repo_search",
  ]) {
    test(`${name} protects named key files and allows ordinary paths`, async () => {
      const tool = `mcp__minsky__${name}`;
      const field = name === "session_grep_search" ? "include_pattern" : "path";
      expect(await inspect(tool, { [field]: ".env", query: "value" })).toEqual([SECRET_CHECK]);
      expect(await inspect(tool, { [field]: "README.md", query: "value" })).toEqual([]);
    });
  }

  test("task creation requires a duplicate check record", async () => {
    const tool = "mcp__minsky__tasks_create";
    expect(await inspect(tool, example(TASK_CHECK))).toEqual([TASK_CHECK]);
    expect(
      await inspect(tool, { spec: "## Context\n\nDuplicate check: searched tasks, no candidates." })
    ).toEqual([]);
  });
});
