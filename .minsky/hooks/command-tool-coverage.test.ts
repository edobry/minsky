/**
 * Every command guard runs for every tool that can run a shell command (mt#6357).
 *
 * Two places decide what runs: the matchers of `GUARD_REGISTRY` (which guards the dispatcher
 * picks) and the matchers in `.claude/settings.json` (which hook files start at all).
 */

import { describe, expect, test } from "bun:test";
import { GUARD_REGISTRY } from "./registry";
import { matcherFits, REGISTRATIONS } from "./test-support/registered-hooks";
import { COMMAND_TOOL_NAMES, SHELL_COMMAND_TOOL_NAMES } from "./types";

/** Registry guards that leave a command tool out, each with the reason. */
const REGISTRY_EXCEPTIONS: Readonly<Record<string, string>> = {};

/** Hook files in the settings that leave a command tool out, each with the reason. */
const SETTINGS_EXCEPTIONS: Readonly<Record<string, string>> = {
  "ask-permission-bridge.ts":
    "It answers a permission prompt with allow and refuses nothing, so more tools would widen it.",
  "warn-main-workspace-mutation.ts":
    "It reads no command: it records the main checkout around a `Bash` call.",
};

/** The command tools a guard misses, or none when it names no command tool at all. */
function missingCommandTools(runsFor: (tool: string) => boolean): string[] {
  const missing = SHELL_COMMAND_TOOL_NAMES.filter((tool) => !runsFor(tool));
  return missing.length === SHELL_COMMAND_TOOL_NAMES.length ? [] : missing;
}

describe("the list of tools that run a shell command", () => {
  test("holds the two that print their output, the app's terminal and Monitor", () => {
    expect([...SHELL_COMMAND_TOOL_NAMES]).toEqual([
      ...COMMAND_TOOL_NAMES,
      "mcp__terminal__run_in_terminal",
      "Monitor",
    ]);
  });
});

describe("a command guard is registered for all of them", () => {
  test("the check names what a matcher without the two new tools misses", () => {
    const before = "Bash|mcp__minsky__session_exec";
    expect(missingCommandTools((tool) => matcherFits(before, tool))).toEqual([
      "mcp__terminal__run_in_terminal",
      "Monitor",
    ]);
  });

  test("in the registry", () => {
    const gaps = GUARD_REGISTRY.filter(
      (guard) => guard.event === "PreToolUse" && guard.matcher !== undefined
    )
      .filter((guard) => REGISTRY_EXCEPTIONS[guard.name] === undefined)
      .flatMap((guard) =>
        missingCommandTools((tool) => new RegExp(guard.matcher as string).test(tool)).map(
          (tool) => `${guard.name}: ${tool}`
        )
      );

    expect(gaps).toEqual([]);
  });

  test("in .claude/settings.json", () => {
    const before = REGISTRATIONS.filter((r) => r.event === "PreToolUse");
    const hooks = [...new Set(before.map((r) => r.hook))];
    const gaps = hooks
      .filter((hook) => SETTINGS_EXCEPTIONS[hook] === undefined)
      .flatMap((hook) =>
        missingCommandTools((tool) =>
          before.some((r) => r.hook === hook && matcherFits(r.matcher, tool))
        ).map((tool) => `${hook}: ${tool}`)
      );

    expect(gaps).toEqual([]);
  });

  test("no command tool starts the same hook twice", () => {
    const before = REGISTRATIONS.filter((r) => r.event === "PreToolUse");
    const twice = SHELL_COMMAND_TOOL_NAMES.flatMap((tool) => {
      const started = before.filter((r) => matcherFits(r.matcher, tool)).map((r) => r.hook);
      return started.filter((hook, i) => started.indexOf(hook) !== i).map((h) => `${tool}: ${h}`);
    });

    expect(twice).toEqual([]);
  });
});
