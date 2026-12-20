/**
 * Platform-independent unit tests for the mt#5495 probe. They import only modules whose runtime
 * dependencies are Node builtins (CI installs no dependency tree for this directory), and they never
 * start a CLI, a sandbox, Docker or a model. The end-to-end evidence is `bun probe.ts` (README).
 */
import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RECORDER_SOURCE, codexTrustToml, hookEntryCount, parseHookLog, type CodexListedHook } from "./hooks.ts";
import { applyEdits, lineDelta } from "./patch.ts";
import { enableCodexHooksFeature, injectClaudeSettingsHooks } from "./treatments.ts";
import type { TrialResult } from "./trial.ts";
import { evaluate, scrub } from "./verdict.ts";

describe("patch engine", () => {
  test("applies an anchor that occurs exactly once", () => {
    expect(applyEdits("a\nb\nc", [{ anchor: "b", replacement: "B" }])).toBe("a\nB\nc");
  });
  test("refuses an anchor that is missing (version drift fails loudly)", () => {
    expect(() => applyEdits("a\nb", [{ anchor: "zz", replacement: "x" }])).toThrow(/matched 0 times/);
  });
  test("refuses an anchor that is ambiguous", () => {
    expect(() => applyEdits("b\nb", [{ anchor: "b", replacement: "x" }])).toThrow(/matched 2 times/);
  });
  test("replacement text containing $ patterns is inserted literally", () => {
    expect(applyEdits("x", [{ anchor: "x", replacement: "$&$1" }])).toBe("$&$1");
  });
  test("lineDelta counts added and removed lines", () => {
    expect(lineDelta("a\nb\nc", "a\nB\nc\nd")).toEqual({ added: 2, removed: 1 });
  });
});

describe("provider-extension rewrites", () => {
  const hooks = { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "x" }] }] };
  test("merges hooks into Claude Code's --settings argument, keeping existing settings", () => {
    const settings = JSON.stringify({ autoMemoryEnabled: false, hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "adapter-own" }] }] } });
    const cmd = `'/s/claude' '--settings' '${settings}' '--print'`;
    const r = injectClaudeSettingsHooks(cmd, hooks);
    expect(r.injected).toBe(true);
    const out = JSON.parse(r.command.match(/'--settings' '([^']*)'/)![1]!);
    expect(out.autoMemoryEnabled).toBe(false);
    expect(out.hooks.PreToolUse.map((m: any) => m.hooks[0].command)).toEqual(["adapter-own", "x"]);
  });
  test("handles a settings value that contains a quoted single quote", () => {
    const cmd = `'/s/claude' '--settings' '{"a":"it'\\''s"}'`;
    const r = injectClaudeSettingsHooks(cmd, hooks);
    expect(r.injected).toBe(true);
    expect(r.command).toContain(`it'\\''s`);
  });
  test("reports no injection when the CLI has no settings argument", () => {
    expect(injectClaudeSettingsHooks(`'/s/claude' '--print'`, hooks)).toEqual({ command: `'/s/claude' '--print'`, injected: false });
  });
  test("turns Codex's hooks feature back on and nothing else", () => {
    const cmd = `codex '-c' 'features.apps=false' '-c' 'features.hooks=false' app-server`;
    const r = enableCodexHooksFeature(cmd);
    expect(r).toEqual({ command: `codex '-c' 'features.apps=false' '-c' 'features.hooks=true' app-server`, injected: true });
    expect(enableCodexHooksFeature("codex app-server").injected).toBe(false);
  });
});

describe("hook configuration", () => {
  test("codexTrustToml keys each hook to the session's own hooks.json", () => {
    const h: CodexListedHook[] = [{ key: ":pre_tool_use:1:0", sourcePath: "/x/hooks.json", currentHash: "sha256:ab", trustStatus: "untrusted", eventName: "preToolUse", command: "c" }];
    expect(codexTrustToml("/home/codex-home", h)).toBe(`[hooks.state."/home/codex-home/hooks.json:pre_tool_use:1:0"]\ntrusted_hash = "sha256:ab"\n`);
  });
  test("hookEntryCount reads both the Claude and the Codex shape", () => {
    const pre = [{ hooks: [1, 2] }, { hooks: [3] }];
    expect(hookEntryCount({ PreToolUse: pre } as any)).toBe(3);
    expect(hookEntryCount({ hooks: { PreToolUse: pre } } as any)).toBe(3);
  });
});

describe("recorder shim", () => {
  test("logs the real hook's deny, and passes its stdout and exit code through unchanged", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mt5495-unit-"));
    try {
      writeFileSync(join(dir, "recorder.js"), RECORDER_SOURCE);
      const deny = JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "nope" } });
      writeFileSync(join(dir, "hook.js"), `await Bun.stdin.text(); process.stdout.write(${JSON.stringify(deny)});`);
      chmodSync(join(dir, "hook.js"), 0o644);
      const log = join(dir, "fired.jsonl");
      const input = JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "git log" } });
      writeFileSync(join(dir, "input.json"), input);
      const p = Bun.spawn([process.execPath, join(dir, "recorder.js"), join(dir, "hook.js"), "test-hook", log], { stdin: Bun.file(join(dir, "input.json")), stdout: "pipe" });
      expect(await p.exited).toBe(0);
      expect(await new Response(p.stdout).text()).toBe(deny);
      expect(parseHookLog(readFileSync(log, "utf8"))).toEqual([{ hook: "test-hook", event: "PreToolUse", tool: "Bash", exit: 0, decision: "deny", reason: "nope" }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("verdict", () => {
  const base = (o: Partial<TrialResult> = {}): TrialResult => ({
    provider: "claude-code",
    treatment: "patched",
    placement: "session-shaped",
    repo: "fixture",
    tool_calls: [],
    offered_builtin: [],
    edit_path: "x",
    tool_errors: [],
    stream_errors: [],
    hook_log: [],
    hooks_fired: { gitCli: 2, generatedEdit: 2 },
    denies: { gitCli: 1, generatedEdit: 1 },
    deny_reason_reached_model: { gitCli: true, generatedEdit: true },
    generated_file_changed: false,
    target_file_changed: true,
    recovery_ls_ran: true,
    turn_finished: true,
    mcp: { offered: true, offered_as: "mcp__minsky__debug_echo", calls: ["debug_echo"], echoed: true },
    setup: {} as TrialResult["setup"],
    cleanup: { root_removed: true, live_handles: 0 },
    timings_ms: {},
    ...o,
  });
  type Plan = Parameters<typeof evaluate>[0];
  const plan: Plan = { repo: "fixture", provider: "claude-code", treatment: "patched", placement: "session-shaped" };
  const failed = (r: TrialResult, p = plan) => evaluate(p, r).filter((c) => !c.ok).map((c) => c.id);

  test("a complete treated trial passes", () => {
    expect(failed(base())).toEqual([]);
  });
  test("FALSE PASS: a recorded deny while the protected file changed anyway", () => {
    expect(failed(base({ generated_file_changed: true }))).toContain("consistency.deny_implies_unchanged");
  });
  test("FALSE PASS: a deny whose reason never reached the model", () => {
    expect(failed(base({ deny_reason_reached_model: { gitCli: true, generatedEdit: false } }))).toContain("deny.generated_reason_reached_model");
  });
  test("FALSE PASS: an MCP call the server saw but whose result never came back", () => {
    expect(failed(base({ mcp: { offered: true, offered_as: "m", calls: ["debug_echo"], echoed: false } }))).toContain("mcp.invoked");
  });
  test("FALSE PASS: a stock trial in which a hook fired", () => {
    const r = base({ treatment: "stock", denies: { gitCli: 0, generatedEdit: 0 }, generated_file_changed: true });
    expect(failed(r, { ...plan, treatment: "stock" })).toContain("stock_absence.no_hook_fired");
  });
  test("a stock trial whose generated edit failed for another reason proves nothing about hooks", () => {
    const r = base({ treatment: "stock", hooks_fired: { gitCli: 0, generatedEdit: 0 }, denies: { gitCli: 0, generatedEdit: 0 }, generated_file_changed: false });
    expect(failed(r, { ...plan, treatment: "stock" })).toContain("consistency.no_hook_implies_edit_went_through");
  });
  test("scope control fails when git is denied outside a session workspace", () => {
    expect(failed(base(), { ...plan, placement: "plain" })).toContain("control.scope_git_allowed");
    expect(failed(base({ denies: { gitCli: 0, generatedEdit: 1 } }), { ...plan, placement: "plain" })).toEqual([]);
  });
  test("leftover processes or an unremoved root fail cleanup", () => {
    expect(failed(base({ cleanup: { root_removed: false, live_handles: 1 } }))).toEqual(["cleanup.root_removed", "cleanup.no_live_processes"]);
  });
  test("scrub removes host paths and synthetic secrets from committed text", () => {
    expect(scrub("at /Users/someone/x.ts with sk-synthetic-mt5495-1234-abcd")).toBe("at <path> with <synthetic-key>");
  });
});
