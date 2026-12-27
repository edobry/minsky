/* eslint-disable custom/no-real-fs-in-tests -- one test compares the contract with the tool names and events in the real `.claude/settings.json`; an injected file system would only check the mock. */
/**
 * What Codex does with a hook entry written for Claude Code.
 *
 * `EXPECTED_TOOLS` and `EXPECTED_EVENTS` are written by hand from the measurements in
 * `docs/architecture/codex-hook-runtime.md`, NOT derived from the contract table. A test that
 * reads its expectations out of the table under test agrees with it by construction.
 *
 * No test here can notice that a newer Codex behaves differently. The trust check
 * (`scripts/codex-hook-trust-status.ts`) reports when the installed version is not the one the
 * table was checked against.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  classifyClaudeMatcher,
  classifyCodexEvent,
  classifyToolName,
  CODEX_SCHEMA_VERSION,
  contractVersionNotice,
  parseClaudeMatcher,
  toCodexMatcher,
} from "./codex-hook-contract";

const REPO_ROOT = join(import.meta.dir, "..", "..", "..", "..", "..");

const EXPECTED_TOOLS: Record<string, "fires" | "not-known" | "no-codex-tool"> = {
  Bash: "fires",
  Edit: "fires",
  Write: "fires",
  NotebookEdit: "no-codex-tool",
  Read: "no-codex-tool",
  Grep: "no-codex-tool",
  Glob: "no-codex-tool",
  Skill: "no-codex-tool",
  AskUserQuestion: "no-codex-tool",
  // The vendor page says a subagent start matches `Agent`; the one captured start arrived under
  // another name, and no run had an `Agent` matcher.
  Agent: "not-known",
  Task: "no-codex-tool",
};

/** The `HookEventName` list in the schema Codex 0.179.0 generates, copied by hand. */
const EVENTS_IN_0_179_0 =
  "PreModelRequest PostModelRequest PreToolUse PermissionRequest PostToolUse PreCompact PostCompact SessionStart SessionEnd UserPromptSubmit SubagentStart SubagentStop Stop Interrupt".split(
    " "
  );

const EXPECTED_EVENTS: Record<string, "measured" | "documented" | "rejected"> = {
  PreToolUse: "measured",
  PostToolUse: "measured",
  UserPromptSubmit: "measured",
  Stop: "measured",
  SubagentStop: "measured",
  SessionStart: "measured",
  SessionEnd: "measured",
  PermissionRequest: "documented",
  PreCompact: "documented",
  PostCompact: "documented",
  StopFailure: "rejected",
  Notification: "rejected",
  MessageDisplay: "rejected",
};

const SESSION_EXEC = "mcp__minsky__session_exec";

describe("parseClaudeMatcher", () => {
  test("reads the five forms Claude's list uses", () => {
    expect(parseClaudeMatcher(undefined)).toEqual({ form: "none" });
    expect(parseClaudeMatcher("*")).toEqual({ form: "star" });
    expect(parseClaudeMatcher("Edit|Write")).toEqual({ form: "names", names: ["Edit", "Write"] });
    expect(parseClaudeMatcher("^Read$")).toEqual({ form: "names", names: ["Read"] });
    expect(parseClaudeMatcher("^(?:Bash|mcp__.+__session_exec)$")).toEqual({
      form: "names",
      names: ["Bash", "mcp__.+__session_exec"],
    });
  });

  test("reports any other regular expression instead of guessing at it", () => {
    for (const matcher of ["Ba.h", "^Bash", "(?:Bash|Edit)", "Bash|", "Edit.*"]) {
      expect(parseClaudeMatcher(matcher)).toEqual({ form: "unreadable", matcher });
    }
  });
});

describe("the contract, against expectations written by hand", () => {
  test("each Claude tool name", () => {
    for (const [name, expected] of Object.entries(EXPECTED_TOOLS)) {
      expect([name, classifyToolName(name).kind]).toEqual([name, expected]);
    }
  });

  test("each Claude event", () => {
    for (const [event, expected] of Object.entries(EXPECTED_EVENTS)) {
      expect([event, classifyCodexEvent(event)?.status]).toEqual([event, expected]);
    }
  });

  test("an event is rejected exactly when the schema of the checked version lacks it", () => {
    expect(CODEX_SCHEMA_VERSION).toBe("0.179.0");
    for (const event of Object.keys(EXPECTED_EVENTS)) {
      const rejected = classifyCodexEvent(event)?.status === "rejected";
      expect([event, rejected]).toEqual([event, !EVENTS_IN_0_179_0.includes(event)]);
    }
  });

  test("a Minsky tool keeps its name under the server name Codex is given", () => {
    expect(classifyToolName("mcp__.+__session_exec")).toEqual({
      kind: "fires",
      codexName: SESSION_EXEC,
    });
    expect(classifyToolName(SESSION_EXEC)).toEqual({ kind: "fires", codexName: SESSION_EXEC });
  });

  test("a name in Claude's real list that is not expected above is never called firing", () => {
    // A hook on a new Claude tool must not break this suite: it is reported and not emitted.
    // What must hold is that nobody treats it as working before it has a row in the table.
    const settings = JSON.parse(
      readFileSync(join(REPO_ROOT, "./.claude/settings.json"), "utf-8")
    ) as { hooks: Record<string, { matcher?: string }[]> };
    let bareNames = 0;
    for (const [event, groups] of Object.entries(settings.hooks)) {
      if (EXPECTED_EVENTS[event] === undefined) expect(classifyCodexEvent(event)).toBeUndefined();
      for (const group of groups) {
        const parsed = parseClaudeMatcher(group.matcher);
        if (parsed.form !== "names") continue;
        for (const name of parsed.names.filter((n) => !n.startsWith("mcp__"))) {
          bareNames++;
          if (EXPECTED_TOOLS[name] === undefined) {
            expect([name, classifyToolName(name).kind]).toEqual([name, "unknown"]);
          }
        }
      }
    }
    expect(bareNames).toBeGreaterThan(0);
  });
});

describe("classifyClaudeMatcher", () => {
  test("negative control: the answer flips when the tool does", () => {
    // Same fixture, one word changed. A classifier that answers alike both times fails here.
    expect(classifyClaudeMatcher("Skill")).toBe("cannot-fire");
    expect(classifyClaudeMatcher("Bash")).toBe("fires");
  });

  test("one firing name is enough; an unknown one is not called impossible", () => {
    expect(classifyClaudeMatcher("Edit|NotebookEdit")).toBe("fires");
    expect(classifyClaudeMatcher("Skill|Task")).toBe("cannot-fire");
    expect(classifyClaudeMatcher("Agent|Task")).toBe("not-known");
    expect(classifyClaudeMatcher("Agent|Bash")).toBe("fires");
    expect(classifyClaudeMatcher("BrandNewTool")).toBe("unknown");
    expect(classifyClaudeMatcher("Skill|BrandNewTool")).toBe("unknown");
    expect(classifyClaudeMatcher("Ba.h")).toBe("unknown");
    expect(classifyClaudeMatcher(undefined)).toBe("fires");
    expect(classifyClaudeMatcher("*")).toBe("fires");
  });
});

describe("contractVersionNotice", () => {
  test("names the rows measured on another version than the installed one", () => {
    // Installed is the version of the event list, and the firing rows are still older.
    const notice = contractVersionNotice("0.179.0").join("\n");
    expect(notice).toContain("0.177.4");
    expect(notice).toContain("SubagentStop");
    expect(notice).toContain("Bash");
    expect(notice).not.toContain("event names");
    // Measured on 0.179.0, and never measured: neither is an older measurement.
    expect(notice).not.toContain("PreToolUse");
    expect(notice).not.toContain("mcp__");
    expect(notice).not.toContain("PreCompact");
  });

  test("says so when the event names come from another version, or the version is unknown", () => {
    expect(contractVersionNotice("9.9.9").join("\n")).toContain("event names");
    expect(contractVersionNotice(null).join("\n")).toContain("not known");
  });
});

describe("toCodexMatcher", () => {
  test("writes a plain list, with apply_patch first where a file edit is named", () => {
    expect(toCodexMatcher("^(?:Write|Edit|mcp__.+__session_write_file)$").matcher).toBe(
      "apply_patch|Write|Edit|mcp__minsky__session_write_file"
    );
    expect(toCodexMatcher("^(?:Bash|mcp__.+__session_exec)$").matcher).toBe(`Bash|${SESSION_EXEC}`);
  });

  test("drops and names what Codex has no tool for", () => {
    const result = toCodexMatcher("Edit|Write|NotebookEdit");
    expect(result.matcher).toBe("apply_patch|Edit|Write");
    expect(result.dropped).toEqual(["NotebookEdit"]);
  });

  test("leaves out the tools an entry names, and refuses one the matcher does not have", () => {
    const matcher = "^(?:mcp__.+__tasks_status_set|mcp__.+__asks_create)$";
    expect(toCodexMatcher(matcher, ["mcp__.+__asks_create"]).matcher).toBe(
      "mcp__minsky__tasks_status_set"
    );
    expect(() => toCodexMatcher(matcher, ["mcp__.+__asks_edit"])).toThrow("asks_edit");
  });

  test("no matcher and * stay what they are", () => {
    expect(toCodexMatcher(undefined)).toEqual({ matcher: undefined, dropped: [] });
    expect(toCodexMatcher("*")).toEqual({ matcher: "*", dropped: [] });
  });

  test("refuses a matcher that cannot fire or that it cannot read", () => {
    expect(() => toCodexMatcher("Skill")).toThrow("Skill");
    expect(() => toCodexMatcher("Bash|Agent")).toThrow("not known");
    expect(() => toCodexMatcher("Bash|BrandNewTool")).toThrow("BrandNewTool");
    expect(() => toCodexMatcher("Ba.h")).toThrow("Ba.h");
  });
});
