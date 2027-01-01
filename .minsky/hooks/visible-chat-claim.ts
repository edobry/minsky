#!/usr/bin/env bun
// PostToolUse advisory: a spec or memory write claims something was said to the
// principal in chat; compare against visible assistant text in the preceding ten
// minutes (mt#7031). Never denies.

import { isTruthyEnvValue } from "@minsky/shared/env-flag";
import { readInput, writeOutput } from "./types";
import type { ToolHookInput, HookOutput } from "./types";
import {
  parseTranscript,
  resolveTranscriptCandidates,
  resolveWriterTranscriptLines,
  type TranscriptLine,
} from "./transcript";
import { visibleAssistantTexts } from "../../packages/domain/src/principal/visible-chat";
import {
  detectVisibleChatClaimWarnings,
  formatVisibleChatClaimWarning,
} from "../../packages/domain/src/detectors/visible-chat-claim";
import { recordFireLogEntry } from "./fire-log";

export const GUARD_NAME = "visible-chat-claim";
export const OVERRIDE_ENV_VAR = "MINSKY_SKIP_VISIBLE_CHAT_CLAIM";

const WINDOW_MS = 10 * 60 * 1000;

export const TARGET_TOOLS: ReadonlySet<string> = new Set([
  "mcp__minsky__tasks_spec_patch",
  "mcp__minsky__tasks_spec_search_replace",
  "mcp__minsky__tasks_edit",
  "mcp__minsky__memory_create",
  "mcp__minsky__memory_patch",
]);

/** Payload fields that carry only newly written prose for this call (not a full reread). */
const TEXT_FIELD_BY_TOOL: Readonly<Record<string, string>> = {
  tasks_spec_patch: "content",
  tasks_spec_search_replace: "replace",
  tasks_edit: "specContent",
  memory_create: "content",
  memory_patch: "text",
};

export type RunCheckDeps = {
  parseTranscriptFn?: (path: string) => TranscriptLine[];
  candidatesFn?: typeof resolveTranscriptCandidates;
  nowMs?: () => number;
};

function stripMcpPrefix(toolName: string): string {
  return toolName.replace(/^mcp__minsky__/, "");
}

export function readAuthoredText(input: ToolHookInput): string | null {
  const tool = stripMcpPrefix(input.tool_name ?? "");
  const key = TEXT_FIELD_BY_TOOL[tool];
  if (!key) return null;
  const raw = input.tool_input?.[key];
  return typeof raw === "string" && raw.trim() !== "" ? raw : null;
}

export function toolSucceeded(input: ToolHookInput): boolean {
  const tool = stripMcpPrefix(input.tool_name ?? "");
  const toolInput = input.tool_input;
  if (tool === "tasks_edit" && toolInput?.execute !== true) return false;
  if (toolInput?.dryRun === true) return false;

  const result = input.tool_result;
  if (!result || typeof result !== "object") return false;
  if (result["dryRun"] === true) return false;
  if ("wouldBeRefused" in result && result.wouldBeRefused) return false;
  if ("success" in result) return result.success === true;
  return true;
}

function lineTimestampMs(line: TranscriptLine): number | null {
  if (!line.timestamp) return null;
  const ms = Date.parse(line.timestamp);
  return Number.isFinite(ms) ? ms : null;
}

export function visibleTextsInWindow(lines: readonly TranscriptLine[], endMs: number): string[] {
  const startMs = endMs - WINDOW_MS;
  const scoped: unknown[] = [];
  for (const line of lines) {
    const ts = lineTimestampMs(line);
    if (ts === null || ts < startMs || ts > endMs) continue;
    scoped.push(line);
  }
  return visibleAssistantTexts(scoped);
}

export function runCheck(input: ToolHookInput, deps: RunCheckDeps = {}): string[] {
  if (!TARGET_TOOLS.has(input.tool_name ?? "")) return [];
  if (!toolSucceeded(input)) return [];
  const authored = readAuthoredText(input);
  if (!authored) return [];

  const transcriptPath = input.transcript_path;
  if (!transcriptPath) return [];

  const parse = deps.parseTranscriptFn ?? parseTranscript;
  const candidates = (deps.candidatesFn ?? resolveTranscriptCandidates)(
    transcriptPath,
    input.agent_id
  );
  const writer = resolveWriterTranscriptLines(
    input.agent_id,
    candidates,
    parse(transcriptPath),
    parse
  );
  if (writer.source === "writer-missing" || writer.lines.length === 0) return [];

  const endMs = deps.nowMs?.() ?? Date.now();
  const evidence = visibleTextsInWindow(writer.lines, endMs);
  return detectVisibleChatClaimWarnings(authored, { visibleAssistantTexts: evidence }).map((w) =>
    formatVisibleChatClaimWarning(w.sentence)
  );
}

async function main(): Promise<void> {
  const startMs = Date.now();
  if (isTruthyEnvValue(process.env[OVERRIDE_ENV_VAR])) {
    recordFireLogEntry({
      guardName: GUARD_NAME,
      event: "PostToolUse",
      decision: "allow",
      guardOutcome: "decided",
      durationMs: 0,
    });
    writeOutput({});
    process.exit(0);
  }

  let input: ToolHookInput;
  try {
    input = await readInput<ToolHookInput>();
  } catch {
    recordFireLogEntry({
      guardName: GUARD_NAME,
      event: "PostToolUse",
      decision: "allow",
      guardOutcome: "crashed",
      durationMs: Date.now() - startMs,
    });
    process.exit(0);
  }

  const warnings = runCheck(input);

  if (warnings.length > 0) {
    const output: HookOutput = {
      hookSpecificOutput: {
        hookEventName: "PostToolUse",
        additionalContext: warnings.join("\n\n"),
      },
    };
    writeOutput(output);
  }

  recordFireLogEntry({
    guardName: GUARD_NAME,
    event: "PostToolUse",
    decision: warnings.length > 0 ? "warn" : "allow",
    guardOutcome: "decided",
    durationMs: Date.now() - startMs,
    toolName: input.tool_name,
    sessionId: input.session_id,
  });
  process.exit(0);
}

if (import.meta.main) {
  void main();
}
