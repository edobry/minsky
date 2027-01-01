/**
 * Test which hooks Claude and Codex register for a tool and what they answer to a made-up call.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { claudeHookFile } from "../../../packages/domain/src/compile/targets/codex-hook-manifest";

const HOOKS_DIR = join(import.meta.dir, "..");
const SETTINGS_PATH = join(HOOKS_DIR, "..", "..", ".claude", "settings.json");
const PRELOAD = join(import.meta.dir, "canned-commands-preload.ts");
const MANY_CALLS_PRELOAD = join(import.meta.dir, "many-calls-preload.ts");

export const mcpName = (server: string, tool: string): string => `mcp__${server}__${tool}`;

// ---------------------------------------------------------------------------
// The registrations
// ---------------------------------------------------------------------------

export interface Registration {
  event: string;
  matcher: string;
  hook: string;
  command: string;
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
        command: entry.command,
        hook: claudeHookFile(event, entry.command),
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

/** How a hook ended, and what it printed. */
export interface HookRun {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** What Claude Code would write to the hook's standard input. */
function payloadOf(call: MadeUpCall, scratch: string): Record<string, unknown> {
  const transcriptPath = join(scratch, `${crypto.randomUUID()}.jsonl`);
  const lines = (call.transcriptLines ?? []).map((line) => JSON.stringify(line));
  writeFileSync(transcriptPath, lines.join("\n"));
  return {
    session_id: "made-up-session",
    transcript_path: transcriptPath,
    cwd: call.cwd ?? scratch,
    hook_event_name: "PreToolUse",
    tool_name: call.toolName,
    tool_input: call.input,
    ...(call.agentId === undefined ? {} : { agent_id: call.agentId }),
  };
}

function runHook(
  hook: string,
  input: unknown,
  scratch: string,
  preloads: string[]
): Promise<HookRun> {
  const flags = preloads.flatMap((path) => ["--preload", path]);
  return invokeHook(["bun", ...flags, join(HOOKS_DIR, hook)], input, scratch, {
    PATH: process.env.PATH,
    HOME: scratch,
    MINSKY_STATE_DIR: join(scratch, "state"),
    CLAUDE_PROJECT_DIR: scratch,
  });
}

async function invokeHook(
  command: string[],
  input: unknown,
  cwd: string,
  env: Record<string, string | undefined>
): Promise<HookRun> {
  const child = Bun.spawn(command, {
    cwd,
    env,
    stdin: new Blob([JSON.stringify(input)]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { exitCode, stdout, stderr };
}

/**
 * Reads the answer as Claude Code does (https://code.claude.com/docs/en/hooks, "JSON output").
 * Exit code 2 refuses a call whatever the output says, and any other code than 0 means that the
 * hook broke. A decision counts only as one JSON object with nothing around it.
 */
function readAnswer(hook: string, { exitCode, stdout, stderr }: HookRun): HookAnswer {
  if (exitCode !== 0) throw new Error(`${hook} ended with exit code ${exitCode}: ${stderr}`);
  if (stdout.trim() === "") return { refusal: null, note: null };
  let output;
  try {
    output = JSON.parse(stdout).hookSpecificOutput;
  } catch (error) {
    throw new Error(`${hook} printed something other than one JSON object: ${stdout}`, {
      cause: error,
    });
  }
  return {
    refusal: output?.permissionDecision === "deny" ? output.permissionDecisionReason : null,
    note: output?.additionalContext ?? null,
  };
}

/**
 * Runs one PreToolUse hook as Claude Code does, on a made-up call. `scratch` is a directory of the
 * test with a `state` directory in it; the hook gets both in place of the real home and state.
 */
export async function answerOf(
  hook: string,
  call: MadeUpCall,
  scratch: string
): Promise<HookAnswer> {
  return readAnswer(hook, await runHook(hook, payloadOf(call, scratch), scratch, [PRELOAD]));
}

/**
 * The answers of one process to several calls, for about the price of one. The hook's own file runs
 * for each call, but what it imports is loaded only once: see many-calls-preload.ts.
 */
export async function answersOf(
  hook: string,
  calls: MadeUpCall[],
  scratch: string
): Promise<HookAnswer[]> {
  const input = calls.map((call) => payloadOf(call, scratch));
  const run = await runHook(hook, input, scratch, [PRELOAD, MANY_CALLS_PRELOAD]);
  if (run.exitCode !== 0) throw new Error(`${hook} could not be started: ${run.stderr}`);
  const runs: HookRun[] = JSON.parse(run.stdout);
  return runs.map((one) => readAnswer(hook, one));
}

/** Run the manifest command with the fields and null transcript from Codex capture r9.
 * Only the registered command goes to the shell. Proposed tool arguments stay on stdin.
 * The caller supplies an isolated checkout and an allowlist of executables in scratch/bin.
 */
export async function answerOfCodex(
  { command, hook }: Registration,
  call: MadeUpCall,
  scratch: string
): Promise<HookAnswer> {
  const input = {
    session_id: "example-conversation",
    turn_id: "example-turn",
    transcript_path: null,
    permission_mode: "default",
    cwd: call.cwd ?? scratch,
    hook_event_name: "PreToolUse",
    tool_name: call.toolName,
    tool_input: call.input,
    tool_use_id: "example-tool-use",
    ...(call.agentId ? { agent_id: call.agentId, agent_type: "default" } : {}),
  };
  const run = await invokeHook(["/bin/sh", "-c", command], input, input.cwd, {
    PATH: join(scratch, "bin"),
    HOME: scratch,
    MINSKY_STATE_DIR: join(scratch, "state"),
    GIT_CEILING_DIRECTORIES: scratch,
    GIT_CONFIG_NOSYSTEM: "1",
  });
  return readAnswer(hook, run);
}
