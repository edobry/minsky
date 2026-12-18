#!/usr/bin/env bun
// PreToolUse hook: block ALL `gh api PUT /repos/.../pulls/.../merge` invocations.
//
// ## History
//
// Originally (mt#1671) blocked only subagent invocations. Extended by mt#1869 to block
// ALL agents (main + subagent) because the bypass-merge mechanism remained the dominant
// merge path despite documentation-only enforcement (mt#2105). Measurement on 2026-05-26
// showed 6 of 7 recent bot PRs were bypass-merged — including 2 that HAD reviewer-bot
// APPROVE. The standard path is `session_pr_merge` after reviewer-bot APPROVE.
//
// ## Scope
//
// Matches on `Bash` AND `mcp__minsky__session_exec` — same surface as `block-git-gh-cli.ts`
// per CLAUDE.md "§session_exec is not a git/gh escape hatch" (mt#1196).
//
// Only blocks `gh api -X PUT .../pulls/.../merge` (the raw REST bypass). Other `gh api`
// calls (GETs, PATCH refs, etc.) are allowed through — this hook has a single narrow
// concern: the merge bypass.
//
// The existing `block-git-gh-cli.ts` already enforces `merge_method=merge` on the same
// endpoint; this hook adds the orthogonal block. Both hooks run and both denials are
// possible — this hook's denial fires first (order of hooks in matcher).
//
// ## Override
//
// Set `MINSKY_FORCE_BYPASS=1` (or `true` / `yes`) in the environment before invoking
// the tool. The override is audit-logged to stdout (PR URL pattern, ISO timestamp).
// Use only when `session_pr_merge` has failed and the bypass conditions per
// `feedback_self_authored_pr_merge_constraints` are met (R>=1 review rounds +
// reviewer convergence failure: CoT leakage, self-reversal, or webhook silence).
//
// @see mt#1869 — bypass-merge retirement task
// @see mt#1671 — original subagent-only tracking task
// @see feedback_self_authored_pr_merge_constraints — when bypass is warranted
// @see CLAUDE.md §Hook Files §Subagent bypass-merge guard
// @see block-git-gh-cli.ts — sibling hook (enforces merge_method; complementary, not redundant)

import { readInput, writeOutput } from "./types";
import { isTruthyEnvValue } from "@minsky/shared/env-flag";
import type { ToolHookInput } from "./types";
import { makeRecordAndExit, type RecordAndExit } from "./merge-gate-fire-log";
import { classifyOverride } from "./fire-log";

/** This guard's fire-log identifier (mt#3084, evaluation-loop Phase 3). */
const GUARD_NAME = "block-subagent-bypass-merge";

// ---------------------------------------------------------------------------
// Subagent context detection
// ---------------------------------------------------------------------------

/**
 * Returns true when the hook is running inside a subagent (Agent tool dispatch).
 *
 * The `agent_id` field is set by the Claude Code harness on every subagent
 * invocation. It is null/undefined when the main agent invokes the tool.
 */
export function isSubagentContext(input: ToolHookInput): boolean {
  return typeof input.agent_id === "string" && input.agent_id.length > 0;
}

// ---------------------------------------------------------------------------
// Command parsing — gh api PUT /merge detection
// ---------------------------------------------------------------------------

/**
 * Matches the PR merge endpoint pattern. Two forms are accepted:
 *
 * Form A: full path  — `repos/OWNER/REPO/pulls/N/merge` (absolute or relative)
 * Form B: tail only  — `.../pulls/N/merge` (env-var URL substitution where the
 *         base URL is in a shell variable like `$REPO_BASE`; the literal tail
 *         `/pulls/N/merge` is still visible in the unexpanded token)
 *
 * Does NOT match /merges, /merge-upstream, or any sub-resource.
 */
const PR_MERGE_ENDPOINT_RE = /\/pulls\/\d+\/merge$/;

/**
 * Scan a token list for the gh api method (-X PUT, --method PUT, -XPUT, --method=PUT).
 * Returns the uppercased method string, or "GET" if not found.
 */
function findGhApiMethod(args: string[]): string {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg) continue;
    if (arg === "-X" || arg === "--method") {
      return (args[i + 1] ?? "GET").toUpperCase();
    }
    if (arg.startsWith("--method=")) {
      return arg.slice("--method=".length).toUpperCase();
    }
    if (arg.startsWith("-X") && arg.length > 2) {
      return arg.slice(2).toUpperCase();
    }
  }
  return "GET";
}

/**
 * Strip a single surrounding matched pair of quotes from a token.
 */
function stripSurroundingQuotes(token: string): string {
  if (token.length >= 2) {
    const first = token[0];
    const last = token[token.length - 1];
    if ((first === '"' || first === "'") && first === last) {
      return token.slice(1, -1);
    }
  }
  return token;
}

/**
 * Scan ALL tokens in `args` for one that matches the PR-merge endpoint pattern.
 * Returns the unquoted matched token, or null if not found.
 *
 * Scanning all tokens (rather than extracting just the first positional) is
 * deliberately broad — the upstream tokenizer is not quote-aware, so a
 * quoted -f value can confuse positional extraction. The actual endpoint token
 * is always present somewhere in the arg list.
 */
function findPrMergeEndpointToken(args: string[]): string | null {
  for (const arg of args) {
    const stripped = stripSurroundingQuotes(arg);
    if (PR_MERGE_ENDPOINT_RE.test(stripped)) {
      return stripped;
    }
  }
  return null;
}

/**
 * Split a shell command on common shell operators (`&&`, `||`, `;`, `|`) and return
 * non-empty trimmed segments.
 *
 * KNOWN LIMITATION: not shell-quote-aware. Operators inside quoted strings will
 * produce incorrect splits. This is a pragmatic tradeoff — the hook is designed
 * to catch obvious agent bypasses, not serve as a security boundary.
 */
function splitOnShellOperators(command: string): string[] {
  return command
    .replace(/&&/g, "\x00")
    .replace(/\|\|/g, "\x00")
    .replace(/;/g, "\x00")
    .replace(/\|/g, "\x00")
    .split("\x00")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/**
 * Strip leading `NAME=value` env-var assignments from a token list.
 */
const ENV_VAR_RE = /^[A-Z_][A-Z0-9_]*=\S*/;
function stripEnvVarAssignments(tokens: string[]): string[] {
  let i = 0;
  while (i < tokens.length && ENV_VAR_RE.test(tokens[i] ?? "")) {
    i++;
  }
  return tokens.slice(i);
}

/**
 * True when the shell segment is a `gh api PUT .../pulls/.../merge` invocation.
 *
 * Matches:
 *   gh api -X PUT /repos/owner/repo/pulls/123/merge
 *   gh api --method PUT repos/owner/repo/pulls/123/merge
 *   gh api -XPUT /repos/owner/repo/pulls/123/merge
 *   gh api -X PUT /repos/owner/repo/pulls/123/merge -f merge_method=merge
 *   URL_BASE=... gh api -X PUT "$URL_BASE/pulls/123/merge"  (env-var URL)
 *
 * NOTE: env-var URL substitution is detected only when the unresolved token
 * still contains `pulls/<N>/merge` literally. A fully-resolved URL (where
 * the shell expands the var before exec) cannot be detected at parse time —
 * this is an accepted limitation (structural signal-level check, not a
 * full runtime execution trace).
 */
export function isGhApiPutMerge(segment: string): boolean {
  const tokens = segment.split(/\s+/).filter((t) => t.length > 0);
  const stripped = stripEnvVarAssignments(tokens);

  // Must start with `gh`
  if (stripped[0] !== "gh") return false;
  // Must have `api` as the first arg
  if (stripped[1] !== "api") return false;

  const args = stripped.slice(1); // "api" onward
  // Must be a PUT (any casing)
  if (findGhApiMethod(args) !== "PUT") return false;
  // Must target a PR-merge endpoint
  if (findPrMergeEndpointToken(args) === null) return false;

  return true;
}

/**
 * Check an entire command string (possibly chained with &&, ;, |, etc.)
 * for any `gh api PUT .../merge` segment.
 *
 * Returns the first matching segment string, or null if none.
 */
export function findGhApiPutMergeSegment(command: string): string | null {
  const segments = splitOnShellOperators(command);
  for (const seg of segments) {
    if (isGhApiPutMerge(seg)) return seg;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Override env var
// ---------------------------------------------------------------------------

export const BYPASS_MERGE_OVERRIDE_ENV = "MINSKY_FORCE_BYPASS";

function isOverrideActive(env: NodeJS.ProcessEnv = process.env): boolean {
  return isTruthyEnvValue(env[BYPASS_MERGE_OVERRIDE_ENV]);
}

// ---------------------------------------------------------------------------
// Denial messages
// ---------------------------------------------------------------------------

const SUBAGENT_DENIAL_MESSAGE =
  "Subagents cannot bypass-merge PRs via `gh api PUT /merge`. " +
  "Merge handling is the main agent's responsibility per CLAUDE.md " +
  "`## Verification surfaces`. " +
  "Report the PR URL + bot status to the parent and exit.";

const MAIN_AGENT_DENIAL_MESSAGE =
  "The `gh api PUT /merge` bypass is blocked (mt#1869). " +
  "Use `mcp__minsky__session_pr_merge` after reviewer-bot APPROVE — " +
  "the standard merge path. The bypass is retired as a default mechanism. " +
  "If `session_pr_merge` fails and the bypass conditions per " +
  "`feedback_self_authored_pr_merge_constraints` are met " +
  "(R>=1 review rounds + reviewer convergence failure: CoT leakage, " +
  "self-reversal, or webhook silence >5min), set " +
  "`MINSKY_FORCE_BYPASS=1` in your environment and retry. " +
  "The override is audit-logged.";

// ---------------------------------------------------------------------------
// The decision
// ---------------------------------------------------------------------------

export type BypassMergeDecision =
  | { decision: "allow"; why: "not-a-command-tool" | "no-bypass-segment" }
  | { decision: "allow"; why: "override"; matchingSegment: string }
  | { decision: "deny"; audience: "subagent" | "main-agent"; reason: string };

/**
 * The whole decision over a parsed payload: which tools carry a command, whether
 * that command contains a `gh api PUT .../merge` segment, who is calling, and
 * whether the main-agent override is set. Pure — the env is a parameter, and
 * nothing here writes. The entry point below calls this and only adds the
 * output/fire-log plumbing; the guard's canary (mt#5080) calls it directly, so
 * both exercise one composition rather than two.
 */
export function decideBypassMerge(
  input: ToolHookInput,
  env: NodeJS.ProcessEnv = process.env
): BypassMergeDecision {
  // Only act on Bash and session_exec — the two surfaces that accept a `command` string
  if (input.tool_name !== "Bash" && input.tool_name !== "mcp__minsky__session_exec") {
    return { decision: "allow", why: "not-a-command-tool" };
  }

  const command = (input.tool_input.command as string | undefined) ?? "";
  const matchingSegment = findGhApiPutMergeSegment(command);
  if (matchingSegment === null) {
    return { decision: "allow", why: "no-bypass-segment" };
  }

  // Subagents are always blocked — no override available
  if (isSubagentContext(input)) {
    return { decision: "deny", audience: "subagent", reason: SUBAGENT_DENIAL_MESSAGE };
  }

  // Main agent: check for override env var
  if (isOverrideActive(env)) {
    return { decision: "allow", why: "override", matchingSegment };
  }

  // Main agent without override: block
  return { decision: "deny", audience: "main-agent", reason: MAIN_AGENT_DENIAL_MESSAGE };
}

// ---------------------------------------------------------------------------
// Hook entry point
// ---------------------------------------------------------------------------

if (import.meta.main) {
  const startMs = Date.now();
  const input = await readInput<ToolHookInput>();
  // mt#3084 (evaluation-loop Phase 3): fire-log every evaluation, exactly
  // once per invocation regardless of which exit fires below.
  const recordAndExit: RecordAndExit = makeRecordAndExit(GUARD_NAME, startMs, input);

  const decision = decideBypassMerge(input, process.env);

  // `recordAndExit` is typed `never` — it writes the fire-log row and exits the
  // process — so each branch below is terminal; the if/else makes that legible
  // without knowing the type (PR #3739 R1).
  if (decision.decision === "allow") {
    if (decision.why === "override") {
      console.error(
        `[block-bypass-merge] MINSKY_FORCE_BYPASS override active — allowing bypass-merge. ` +
          `command=${decision.matchingSegment} timestamp=${new Date().toISOString()}`
      );
      recordAndExit("allow", {
        overrideEnvVar: BYPASS_MERGE_OVERRIDE_ENV,
        overrideClassification: classifyOverride(BYPASS_MERGE_OVERRIDE_ENV),
      });
    } else {
      recordAndExit("allow");
    }
  }

  writeOutput({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: decision.reason,
    },
  });
  // mt#3920: downstream of the command scan — a matched bypass-merge segment is
  // the gate's verdict, so this is clean-run evidence.
  recordAndExit("deny", undefined, "decided");
}
