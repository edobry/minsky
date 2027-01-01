/**
 * Antigravity's tool calls, results and prompts in the form Claude Code has. The checks
 * (`.minsky/hooks/antigravity-*.ts`) and the stored chats use the same table, so that a check, a
 * search and the Cockpit see one name for one tool.
 *
 * Built-in modules only: the hooks have to work in a checkout whose packages are not installed.
 */
import { homedir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface ClaudeTool {
  name: string;
  input: Record<string, unknown>;
}

const text = (value: unknown): string => (typeof value === "string" ? value : "");

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

/**
 * The absolute path a file tool will use. Antigravity takes a `file://` address as well and
 * decodes it, so `%2Eenv` in one names `.env`; in a plain path it stands for itself. Without a
 * folder to start from, a plain path stays as it was written.
 * @throws for an address that names no local file
 */
function filePath(value: unknown, cwd?: string): string {
  const path = text(value);
  if (path === "") return "";
  if (/^file:/i.test(path)) return fileURLToPath(path);
  return cwd === undefined ? path : resolve(cwd, path.replace(/^~(?=\/|$)/, homedir()));
}

function mcpArguments(value: unknown): Record<string, unknown> {
  return record(typeof value === "string" ? JSON.parse(value || "{}") : value);
}

/** The call in Claude Code's names, or `undefined` for a tool without a counterpart. */
export function claudeTool(
  name: string,
  args: Record<string, unknown>,
  cwd?: string
): ClaudeTool | undefined {
  switch (name) {
    case "run_command":
      return { name: "Bash", input: { command: text(args.CommandLine) } };
    case "read_file":
      return { name: "Read", input: { file_path: filePath(args.Path, cwd) } };
    case "write_file":
      return {
        name: "Write",
        input: { file_path: filePath(args.Path, cwd), content: text(args.Content) },
      };
    case "edit_file":
      return {
        name: "Edit",
        input: {
          file_path: filePath(args.Path, cwd),
          old_string: text(args.Target),
          // Several changes in one call come as `Edits`. No check applies them; some read the text.
          new_string:
            typeof args.Replacement === "string"
              ? args.Replacement
              : JSON.stringify(args.Edits ?? ""),
        },
      };
    case "ask_question":
      return { name: "AskUserQuestion", input: args };
    case "invoke_subagent":
      return {
        name: "Agent",
        input: {
          prompt: text(args.Prompt),
          description: text(args.Role),
          subagent_type: text(args.TypeName),
        },
      };
    case "call_mcp_tool":
      return {
        name: `mcp__${text(args.ServerName)}__${text(args.ToolName).replace(/\./g, "_")}`,
        input: mcpArguments(args.Arguments),
      };
  }
  // A tool of a server whose tools are loaded at the start: `mcp_<server>_<tool>`.
  const eager = /^mcp_([^_]+)_(.+)$/.exec(name);
  return eager ? { name: `mcp__${eager[1]}__${eager[2]}`, input: args } : undefined;
}

/** Opening this file is how Antigravity uses a skill. It has no call for that. */
const SKILL_FILE = /\/skills\/([^/]+)\/SKILL\.md$/;

/** A recorded call in Claude Code's names. One that cannot be translated keeps its own. */
export function recordedCall(name: string, args: unknown, cwd?: string): ClaudeTool {
  const input = record(args);
  try {
    const call = claudeTool(name, input, cwd) ?? { name, input };
    const skill = call.name === "Read" && SKILL_FILE.exec(text(call.input.file_path))?.[1];
    return skill ? { name: "Skill", input: { skill } } : call;
  } catch {
    // intentional-swallow: an address that names no local file. The call itself stays visible.
    return { name, input };
  }
}

/** Which argument the translation of a tool takes over, and into which field of Claude Code's. */
const TAKEN: Record<string, Record<string, string>> = {
  run_command: { CommandLine: "command" },
  read_file: { Path: "file_path" },
  write_file: { Path: "file_path", Content: "content" },
  edit_file: { Path: "file_path", Target: "old_string", Replacement: "new_string" },
  invoke_subagent: { Prompt: "prompt", Role: "description", TypeName: "subagent_type" },
};

/** The arguments whose exact value `call`, the translation, does not hold. */
export function argumentsLeft(
  name: string,
  args: object,
  call: ClaudeTool
): Record<string, unknown> {
  const isHeld = ([key, value]: [string, unknown]): boolean => {
    if (name === "call_mcp_tool") return key === "Arguments" && Bun.deepEquals(value, call.input);
    const field = TAKEN[name]?.[key];
    // Without an entry of its own a tool's arguments were taken over as they are.
    if (!TAKEN[name]) return Bun.deepEquals(value, call.input[key]);
    return field !== undefined && call.input[field] === value;
  };
  return Object.fromEntries(Object.entries(args).filter((entry) => !isHeld(entry)));
}

/** The exit code of a shell command, which Antigravity states in the first line of its result. */
export function exitCode(result: string): number | undefined {
  const code = /^Command exited with code (-?\d+)/.exec(result)?.[1];
  return code === undefined ? undefined : Number(code);
}

/** Before every recorded result. The result a hook is given does not have these lines. */
const RESULT_TIMES = /^Created At: [^\n]*\n(?:Completed At: [^\n]*\n)?/;
const FAILED: ReadonlySet<string | undefined> = new Set(["ERROR", "CANCELED"]);

/** A recorded result without the times in front of it, and whether the call failed. */
export function recordedResult(content: string, status?: string, tool?: string) {
  const times = RESULT_TIMES.exec(content)?.[0] ?? "";
  const result = content.slice(times.length);
  const failed = FAILED.has(status) || (tool === "run_command" && (exitCode(result) ?? 0) !== 0);
  return { result, times: times.trim(), failed };
}

/** What was asked, and what Antigravity put around it: times, settings, open files. */
export function recordedPrompt(content: string): { prompt: string; around: string } {
  const request = /^\s*<USER_REQUEST>\n?([\s\S]*?)\n?<\/USER_REQUEST>/.exec(content);
  if (!request) return { prompt: content, around: "" };
  return { prompt: request[1] ?? "", around: content.slice(request[0].length).trim() };
}
