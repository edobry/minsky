import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { normalizeGrokHookInput, translateClaudeHookOutput } from "./grok-hook-adapter";

describe("normalizeGrokHookInput", () => {
  test("maps Shell to Bash and camelCase events to Claude names", () => {
    const normalized = normalizeGrokHookInput({
      hook_event_name: "preToolUse",
      tool_name: "Shell",
      tool_input: { command: "git status" },
      cwd: "/project",
    });
    expect(normalized.tool_name).toBe("Bash");
    expect(normalized.hook_event_name).toBe("PreToolUse");
    expect(normalized.tool_input).toEqual({ command: "git status" });
  });

  test("maps MCP: and unprefixed Minsky tool names", () => {
    expect(
      normalizeGrokHookInput({ tool_name: "MCP:session_pr_merge", tool_input: {} }).tool_name
    ).toBe("mcp__minsky__session_pr_merge");
    expect(normalizeGrokHookInput({ tool_name: "tasks_get", tool_input: {} }).tool_name).toBe(
      "mcp__minsky__tasks_get"
    );
    expect(
      normalizeGrokHookInput({ tool_name: "MCP:create_pull_request", tool_input: {} }).tool_name
    ).toBe("mcp__github__create_pull_request");
  });

  test("leaves PascalCase native tools unchanged and maps run_in_terminal", () => {
    expect(normalizeGrokHookInput({ tool_name: "NotebookEdit", tool_input: {} }).tool_name).toBe(
      "NotebookEdit"
    );
    expect(normalizeGrokHookInput({ tool_name: "AskUserQuestion", tool_input: {} }).tool_name).toBe(
      "AskUserQuestion"
    );
    expect(normalizeGrokHookInput({ tool_name: "run_in_terminal", tool_input: {} }).tool_name).toBe(
      "mcp__terminal__run_in_terminal"
    );
  });
});

describe("translateClaudeHookOutput", () => {
  test("turns a Claude deny into Grok permission deny", () => {
    const translated = translateClaudeHookOutput(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: "Use git_status",
        },
      })
    );
    expect(translated.permission).toBe("deny");
    expect(translated.user_message).toBe("Use git_status");
    expect(translated.exitCode).toBe(2);
  });

  test("forwards native followup_message for supervisor mail", () => {
    const translated = translateClaudeHookOutput(
      JSON.stringify({ followup_message: "Mail from another chat." })
    );
    expect(translated.followup_message).toBe("Mail from another chat.");
    expect(translated.permission).toBe("allow");
  });

  test("allows when Claude writes nothing", () => {
    expect(translateClaudeHookOutput("")).toEqual({
      permission: "allow",
      exitCode: 0,
    });
  });
});

describe("adapter CLI", () => {
  test("denies git status through the Claude git-cli guard", async () => {
    const repoRoot = join(import.meta.dir, "../../../..");
    const proc = Bun.spawn(
      [
        "bun",
        join(import.meta.dir, "grok-hook-adapter.ts"),
        join(repoRoot, ".claude/hooks/block-git-gh-cli.ts"),
      ],
      {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        cwd: repoRoot,
      }
    );
    proc.stdin.write(
      JSON.stringify({
        hook_event_name: "preToolUse",
        tool_name: "Shell",
        tool_input: { command: "git status" },
        cwd: repoRoot,
      })
    );
    proc.stdin.end();
    const stdout = await new Response(proc.stdout).text();
    const exitCode = await proc.exited;
    expect(exitCode).toBe(2);
    expect(JSON.parse(stdout).permission).toBe("deny");
  });

  test("propagates a missing child hook instead of allowing", async () => {
    const proc = Bun.spawn(
      [
        "bun",
        join(import.meta.dir, "grok-hook-adapter.ts"),
        join(import.meta.dir, "missing-hook.ts"),
      ],
      {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      }
    );
    proc.stdin.write(
      JSON.stringify({
        hook_event_name: "preToolUse",
        tool_name: "Shell",
        tool_input: { command: "git status" },
      })
    );
    proc.stdin.end();
    const exitCode = await proc.exited;
    expect(exitCode).not.toBe(0);
  });
});
