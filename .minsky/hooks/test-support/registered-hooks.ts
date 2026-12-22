/**
 * For tests about the hooks registered in `.claude/settings.json`: which ones run for a tool
 * name, and what one of them answers to a made-up call.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ToolHookInput } from "../types";

const HOOKS_DIR = join(import.meta.dir, "..");
const SETTINGS_PATH = join(HOOKS_DIR, "..", "..", ".claude", "settings.json");
const PRELOAD = join(import.meta.dir, "canned-commands-preload.ts");

export const mcpName = (server: string, tool: string): string => `mcp__${server}__${tool}`;

// ---------------------------------------------------------------------------
// The registrations
// ---------------------------------------------------------------------------

export interface Registration {
  event: string;
  matcher: string;
  hook: string;
}

export interface SettingsFile {
  hooks: Record<string, { matcher?: string; hooks: { command: string }[] }[]>;
}

export function registrationsIn(settings: SettingsFile): Registration[] {
  return Object.entries(settings.hooks).flatMap(([event, blocks]) =>
    blocks.flatMap((block) =>
      block.hooks.map((entry) => ({
        event,
        matcher: block.matcher ?? "*",
        hook: entry.command.split("/").pop() ?? entry.command,
      }))
    )
  );
}

/**
 * How Claude Code reads a matcher (https://code.claude.com/docs/en/hooks, "Matcher patterns"):
 * `*` or empty fits everything; letters, digits, `_`, `-`, spaces, `,` and `|` make an exact name
 * or a list of exact names; anything else is a regular expression that may match anywhere.
 */
export function matcherFits(matcher: string, toolName: string): boolean {
  if (matcher === "" || matcher === "*") return true;
  if (/^[A-Za-z0-9_\- ,|]+$/.test(matcher)) {
    return matcher
      .split(/[|,]/)
      .map((name) => name.trim())
      .includes(toolName);
  }
  return new RegExp(matcher).test(toolName);
}

/** Fits every MCP tool of every server, so it says nothing about Minsky. */
const isCatchAll = (r: Registration): boolean => matcherFits(r.matcher, "mcp__nobody__nothing");

export const REGISTRATIONS = registrationsIn(JSON.parse(String(readFileSync(SETTINGS_PATH))));

/** The hooks that run for a tool name, without the ones that run for everything. */
export function hooksFor(event: string, toolName: string): string[] {
  return REGISTRATIONS.filter(
    (r) => r.event === event && !isCatchAll(r) && matcherFits(r.matcher, toolName)
  ).map((r) => r.hook);
}

// ---------------------------------------------------------------------------
// The decisions
// ---------------------------------------------------------------------------

export interface MadeUpCall {
  toolName: string;
  input: Record<string, unknown>;
  /** Set for a call from a subagent. */
  agentId?: string;
  /** The directory that the caller stands in. Default: the scratch directory. */
  cwd?: string;
  transcriptLines?: unknown[];
}

export interface HookAnswer {
  /** The reason of a refusal, or null when the hook does not refuse. */
  refusal: string | null;
  /** What the hook tells the agent beside its decision, or null. */
  note: string | null;
}

/** What a hook reads from its standard input for a made-up call. */
export const payloadOf = (call: MadeUpCall, scratch: string): ToolHookInput => ({
  session_id: "made-up-session",
  cwd: call.cwd ?? scratch,
  hook_event_name: "PreToolUse",
  tool_name: call.toolName,
  tool_input: call.input,
  ...(call.agentId === undefined ? {} : { agent_id: call.agentId }),
});

/**
 * Runs one PreToolUse hook as Claude Code does, on a made-up call. `scratch` is a directory of the
 * test with a `state` directory in it; the hook gets both in place of the real home and state.
 * Fails when Claude Code would not read the hook's output as an answer
 * (https://code.claude.com/docs/en/hooks, "JSON output").
 */
export async function answerOf(
  hook: string,
  call: MadeUpCall,
  scratch: string
): Promise<HookAnswer> {
  const transcriptPath = join(scratch, `${crypto.randomUUID()}.jsonl`);
  const lines = (call.transcriptLines ?? []).map((line) => JSON.stringify(line));
  writeFileSync(transcriptPath, lines.join("\n"));
  const child = Bun.spawn(["bun", "--preload", PRELOAD, join(HOOKS_DIR, hook)], {
    cwd: scratch,
    env: {
      PATH: process.env.PATH,
      HOME: scratch,
      MINSKY_STATE_DIR: join(scratch, "state"),
      CLAUDE_PROJECT_DIR: scratch,
    },
    stdin: new Blob([
      JSON.stringify({ ...payloadOf(call, scratch), transcript_path: transcriptPath }),
    ]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  // Exit code 2 refuses the call whatever the output says. Any other one means that the hook broke.
  if (exitCode !== 0) throw new Error(`${hook} ended with exit code ${exitCode}: ${stderr}`);
  if (stdout.trim() === "") return { refusal: null, note: null };

  // One JSON object with nothing around it. A line of text beside it would void a refusal.
  const output = JSON.parse(stdout).hookSpecificOutput;
  return {
    refusal: output?.permissionDecision === "deny" ? output.permissionDecisionReason : null,
    note: output?.additionalContext ?? null,
  };
}
