/* eslint-disable custom/no-real-fs-in-tests -- these tests ask whether the list of turned-on entries still agrees with the real `.claude/settings.json` and the real hook scripts; an injected file system would only check the mock. */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CODEX_LEFT_OUT, CODEX_TURNED_ON, type ClaudeEntryKey } from "./codex-hook-policy";
import { claudeHookEntries, type ClaudeHooksBlock } from "./codex-hook-manifest";
import { classifyClaudeMatcher, toCodexMatcher } from "./codex-hook-contract";

const REPO_ROOT = join(import.meta.dir, "..", "..", "..", "..", "..");
const HOOKS_DIR = join(REPO_ROOT, ".minsky", "hooks");

const settings = JSON.parse(readFileSync(join(REPO_ROOT, "./.claude/settings.json"), "utf-8")) as {
  hooks: ClaudeHooksBlock;
};
const claude = claudeHookEntries(settings.hooks);

function find(key: ClaudeEntryKey) {
  return claude.filter(
    (e) => e.event === key.event && e.script === key.script && e.claudeMatcher === key.claudeMatcher
  );
}
const label = (e: ClaudeEntryKey) => `${e.event} ${e.claudeMatcher ?? "-"} ${e.script}`;

const SPEC_READ = "check-task-spec-read";

describe("the entries turned on for Codex, against Claude's real list", () => {
  test("each is found exactly once", () => {
    const wrong = CODEX_TURNED_ON.filter((e) => find(e).length !== 1).map(label);
    expect(wrong).toEqual([]);
    expect(CODEX_TURNED_ON.length).toBeGreaterThan(0);
  });

  test("each keeps Claude's timeout; a new one is taken over on purpose", () => {
    // Codex's trust covers the timeout: taking it over switches the entry off until the person
    // reviews it. When this fails, decide, then edit codex-hook-policy.ts.
    const differs = CODEX_TURNED_ON.filter((e) => find(e)[0]?.timeout !== e.timeout).map(label);
    expect(differs).toEqual([]);
  });

  test("no entry is both turned on and left out, and none is listed twice", () => {
    // One Claude entry may be turned on in two steps, for different tools.
    const turnedOnTools = CODEX_TURNED_ON.flatMap((e) => {
      const matcher = toCodexMatcher(e.claudeMatcher, e.leaveOut).matcher ?? "";
      return matcher.split("|").map((tool) => `${e.event} ${e.script} ${tool}`);
    });
    expect(new Set(turnedOnTools).size).toBe(turnedOnTools.length);
    expect(new Set(CODEX_LEFT_OUT.map(label)).size).toBe(CODEX_LEFT_OUT.length);
    const leftOut = new Set(CODEX_LEFT_OUT.map(label));
    expect(CODEX_TURNED_ON.filter((e) => leftOut.has(label(e))).map(label)).toEqual([]);
  });

  test("the spec-read check covers the ask tools, without touching the entry trusted before", () => {
    // Codex stores trust per entry: a changed matcher would switch the refusals off until
    // the person reviews the entry again.
    const matchers = CODEX_TURNED_ON.filter((e) => e.script === SPEC_READ).map(
      (e) => toCodexMatcher(e.claudeMatcher, e.leaveOut).matcher
    );
    expect(matchers).toEqual([
      "mcp__minsky__tasks_status_set|mcp__minsky__session_start|mcp__minsky__tasks_dispatch",
      "mcp__minsky__asks_create|mcp__minsky__asks_edit",
    ]);
  });

  test("the PreToolUse entries already on keep their places, and a new one goes after them", () => {
    // Trust covers an entry's position, so this list only grows at its end. An entry added
    // there leaves these places as they are.
    const places = CODEX_TURNED_ON.filter((e) => e.event === "PreToolUse").map((e) => e.script);
    expect(places.slice(0, 20)).toEqual([
      "block-subagent-merge-without-grant",
      "require-review-before-merge",
      "require-execution-evidence-before-merge",
      "require-deploy-verification-before-merge",
      "require-growth-justification-before-merge",
      "block-out-of-band-merge",
      "block-subagent-bypass-merge",
      "require-checks-on-bypass-merge",
      "block-git-gh-cli",
      "block-out-of-band-merge",
      "block-github-mcp-pr-writes",
      "require-session-for-main-workspace-edits",
      "parallel-work-guard",
      "parallel-work-guard",
      "validate-task-spec",
      "tasks-status-set-guard",
      SPEC_READ,
      "check-branch-fresh",
      "check-generated-file-edit",
      // The ask tools, added after all of the above (mt#6254).
      SPEC_READ,
    ]);
  });

  test("each has a script", () => {
    const missing = CODEX_TURNED_ON.filter((e) => !existsSync(join(HOOKS_DIR, `${e.script}.ts`)));
    expect(missing).toEqual([]);
  });

  test("an entry on file edits says whether it reads paths, and reads them from the patch", () => {
    const onEdits = CODEX_TURNED_ON.filter((e) => /\b(Edit|Write)\b/.test(e.claudeMatcher ?? ""));
    expect(onEdits.length).toBeGreaterThan(0);
    expect(onEdits.filter((e) => e.edits === undefined).map(label)).toEqual([]);
    for (const entry of onEdits.filter((e) => e.edits === "reads-path")) {
      const source = readFileSync(join(HOOKS_DIR, `${entry.script}.ts`), "utf-8");
      expect([entry.script, /from "\.\/edited-file-paths"/.test(source)]).toEqual([
        entry.script,
        true,
      ]);
    }
  });

  test("a goal check catches known starts and observes the next MCP result", () => {
    const hooks = CODEX_TURNED_ON.filter((entry) => entry.script === "standing-goal");
    expect(
      hooks.map((entry) => [
        entry.event,
        toCodexMatcher(entry.claudeMatcher, entry.leaveOut).matcher,
      ])
    ).toEqual([
      ["PreToolUse", "mcp__minsky__session_start|mcp__minsky__tasks_dispatch"],
      ["PostToolUse", "mcp__.*"],
    ]);
  });

  test("each matcher compares whole tool names, except those that name every MCP tool", () => {
    // Any character outside this set makes Codex treat the whole matcher as a regular
    // expression that may match part of a name.
    const regexes = CODEX_TURNED_ON.filter((e) => {
      const matcher = toCodexMatcher(e.claudeMatcher, e.leaveOut).matcher;
      return matcher !== undefined && !/^[A-Za-z0-9_|]+$/.test(matcher);
    });
    // The post-tool goal notice has to arrive on the next Minsky call as well.
    expect(regexes.map((e) => e.script)).toEqual(["two-strikes-record", "standing-goal"]);
  });

  test("each names a tool Codex has", () => {
    const silent = CODEX_TURNED_ON.filter(
      (e) => classifyClaudeMatcher(e.claudeMatcher) !== "fires"
    );
    expect(silent.map(label)).toEqual([]);
  });
});
