#!/usr/bin/env bun
// Route identity-bearing GitHub PR writes through Minsky. The GitHub MCP
// server rules apply by name. The Codex connector identifies the project in
// its input. A missing target must remain visible as an inconclusive check.
//
// The decision lives in `packages/domain/src/detectors/github-mcp-pr-write-denial.ts`
// (mt#4374's first extraction wave). This file is the thin binding: parse the
// payload, call the decision, relay the verdict.
//
// @see mt#1030 — ban GitHub MCP PR-write tools
// @see mt#4374 — the extraction wave that moved the decision out
// @see Position: Identity, Signing, and Provenance in the Agentic Engineering Age

import { readInput, writeOutput } from "./types";
import type { ToolHookInput } from "./types";
import { recordFireLogEntry } from "./fire-log";
import { assessGitHubPrWrite } from "@minsky/domain/detectors/github-mcp-pr-write-denial";

/** This guard's fire-log identifier (mt#5081). */
export const GUARD_NAME = "block-github-mcp-pr-writes";

// ---------------------------------------------------------------------------
// Hook entry point
// ---------------------------------------------------------------------------

// Only invoke the hook body when run as a script, not when imported by tests.
if (import.meta.main) {
  const startMs = Date.now();
  const input = await readInput<ToolHookInput>();
  const result = assessGitHubPrWrite(input.tool_name, input.tool_input);

  if (result.decision === "deny") {
    writeOutput({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: result.reason,
      },
    });
  } else if (result.decision === "warn") {
    writeOutput({
      hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: result.reason },
    });
  }

  // mt#5081: fire-log every evaluation, exactly once. Before this the guard
  // was one of 29 with no fire-log at all, so "working" and "never ran" were
  // indistinguishable from every downstream instrument.
  recordFireLogEntry({
    guardName: GUARD_NAME,
    event: "PreToolUse",
    decision: result.decision,
    guardOutcome: "decided",
    durationMs: Date.now() - startMs,
    toolName: input.tool_name,
    sessionId: input.session_id,
  });
  process.exit(0);
}
