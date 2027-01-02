#!/usr/bin/env bun
/**
 * Translate Grok Build / Agents Window hook I/O to the Claude hook contract.
 *
 * Native `.cursor/hooks.json` commands run this adapter, which rewrites the
 * payload, invokes the existing Claude hook script, and maps a Claude deny
 * onto Grok's `permission` / exit-code 2 contract.
 *
 * Vendor docs:
 * - https://docs.grok.com/build/agents-window/hooks.md
 * - https://docs.grok.com/build/agents-window/reference/third-party-hooks.md
 */

const GROK_NATIVE_TOOLS = new Set([
  "Shell",
  "Bash",
  "Read",
  "Write",
  "Edit",
  "Grep",
  "Glob",
  "Task",
  "Agent",
  "WebFetch",
  "WebSearch",
  "Delete",
]);

const GITHUB_MCP_WRITE_TOOLS = new Set([
  "create_pull_request",
  "update_pull_request",
  "merge_pull_request",
  "pull_request_review_write",
]);

const EVENT_TO_CLAUDE: Record<string, string> = {
  preToolUse: "PreToolUse",
  postToolUse: "PostToolUse",
  beforeSubmitPrompt: "UserPromptSubmit",
  stop: "Stop",
  subagentStop: "SubagentStop",
  sessionStart: "SessionStart",
  sessionEnd: "SessionEnd",
  preCompact: "PreCompact",
};

export interface GrokHookInput {
  hook_event_name?: string;
  hookEventName?: string;
  tool_name?: string;
  toolName?: string;
  tool_input?: Record<string, unknown>;
  toolInput?: Record<string, unknown>;
  cwd?: string;
  session_id?: string;
  conversation_id?: string;
  workspace_roots?: string[];
  [key: string]: unknown;
}

export interface TranslatedHookOutput {
  permission: "allow" | "deny";
  user_message?: string;
  agent_message?: string;
  additional_context?: string;
  exitCode: number;
}

function mapToolName(toolName: string): string {
  if (toolName === "Shell" || toolName === "run_terminal_command") return "Bash";
  if (toolName === "Task") return "Agent";
  if (toolName === "run_in_terminal") return "mcp__terminal__run_in_terminal";
  if (toolName.startsWith("MCP:")) {
    const bare = toolName.slice(4);
    if (bare === "run_in_terminal") return "mcp__terminal__run_in_terminal";
    if (GITHUB_MCP_WRITE_TOOLS.has(bare)) return `mcp__github__${bare}`;
    return `mcp__minsky__${bare}`;
  }
  if (toolName.startsWith("mcp__")) return toolName;
  if (GROK_NATIVE_TOOLS.has(toolName) || /^[A-Z]/.test(toolName)) return toolName;
  if (GITHUB_MCP_WRITE_TOOLS.has(toolName)) return `mcp__github__${toolName}`;
  return `mcp__minsky__${toolName}`;
}

export function normalizeGrokHookInput(raw: GrokHookInput): GrokHookInput {
  const event = raw.hook_event_name ?? raw.hookEventName;
  const toolName = raw.tool_name ?? raw.toolName;
  const toolInput = raw.tool_input ?? raw.toolInput;
  const cwd =
    raw.cwd ?? (Array.isArray(raw.workspace_roots) ? raw.workspace_roots[0] : undefined) ?? "";
  return {
    ...raw,
    hook_event_name: event ? (EVENT_TO_CLAUDE[event] ?? event) : event,
    tool_name: typeof toolName === "string" ? mapToolName(toolName) : toolName,
    tool_input: toolInput ?? {},
    cwd,
    session_id: raw.session_id ?? raw.conversation_id ?? "grok",
  };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function translateClaudeHookOutput(stdout: string): TranslatedHookOutput {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) return { permission: "allow", exitCode: 0 };

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { permission: "allow", exitCode: 0 };
  }
  const root = asRecord(parsed);
  if (!root) return { permission: "allow", exitCode: 0 };

  const specific = asRecord(root.hookSpecificOutput);
  const decision =
    (typeof specific?.permissionDecision === "string" && specific.permissionDecision) ||
    (typeof root.permission === "string" && root.permission) ||
    (typeof root.decision === "string" && root.decision);
  const reason =
    (typeof specific?.permissionDecisionReason === "string" && specific.permissionDecisionReason) ||
    (typeof root.user_message === "string" && root.user_message) ||
    (typeof root.reason === "string" && root.reason) ||
    undefined;
  const additional =
    (typeof specific?.additionalContext === "string" && specific.additionalContext) ||
    (typeof root.additional_context === "string" && root.additional_context) ||
    undefined;

  if (decision === "deny" || decision === "block") {
    return {
      permission: "deny",
      user_message: reason,
      agent_message: reason,
      exitCode: 2,
    };
  }
  return {
    permission: "allow",
    ...(additional ? { additional_context: additional } : {}),
    exitCode: 0,
  };
}

async function runAdapter(hookPath: string): Promise<void> {
  let raw: GrokHookInput;
  try {
    raw = (await Bun.stdin.json()) as GrokHookInput;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`grok-hook-adapter: could not parse stdin JSON: ${message}\n`);
    process.exit(1);
  }
  const payload = normalizeGrokHookInput(raw);
  // Host hook timeout is authoritative: do not impose a shorter adapter kill.
  const proc = Bun.spawn(["bun", hookPath], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  proc.stdin.write(JSON.stringify(payload));
  proc.stdin.end();
  const stdout = await new Response(proc.stdout).text();
  const stderr = await new Response(proc.stderr).text();
  const hookExit = await proc.exited;
  if (stderr.length > 0) process.stderr.write(stderr);

  if (hookExit !== 0 && hookExit !== 2) {
    process.stderr.write(
      `grok-hook-adapter: ${hookPath} exited ${hookExit ?? "null"} without a deny\n`
    );
    process.exit(hookExit === null ? 1 : hookExit);
  }

  const translated = translateClaudeHookOutput(stdout);
  if (hookExit === 2) {
    translated.permission = "deny";
    translated.exitCode = 2;
  }
  const deny = translated.permission === "deny";
  process.stdout.write(
    JSON.stringify({
      permission: translated.permission,
      ...(translated.user_message
        ? { user_message: translated.user_message, reason: translated.user_message }
        : {}),
      ...(translated.agent_message ? { agent_message: translated.agent_message } : {}),
      ...(translated.additional_context
        ? {
            additional_context: translated.additional_context,
            additionalContext: translated.additional_context,
          }
        : {}),
      ...(deny
        ? {
            decision: "deny",
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              permissionDecision: "deny",
              ...(translated.user_message
                ? { permissionDecisionReason: translated.user_message }
                : {}),
            },
          }
        : {}),
    })
  );
  process.exit(translated.exitCode);
}

if (import.meta.main) {
  const hookPath = process.argv[2];
  if (!hookPath) {
    process.stderr.write("usage: grok-hook-adapter.ts <claude-hook-script>\n");
    process.exit(1);
  }
  await runAdapter(hookPath);
}
