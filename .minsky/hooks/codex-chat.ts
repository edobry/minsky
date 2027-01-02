#!/usr/bin/env bun
// Codex rollout parsing for handed-back-work-check (mt#7011).
//
// Keeps Codex-specific transcript rules out of Claude's `transcript.ts` helpers
// while reusing their tool-call correlation (`findToolCallsWithResults`).

import { readFileSync } from "node:fs";
import { principalAuthoredText } from "../../packages/domain/src/transcripts/principal-authored-text";
import {
  readCodexConversation,
  type CodexRolloutPart,
} from "../../packages/domain/src/transcripts/codex-rollout";
import { parseJsonlLine } from "../../packages/domain/src/transcripts/transcript-line-fields";
import {
  classifyUserLineOrigin,
  OPERATOR_ORIGIN,
} from "../../packages/domain/src/transcripts/user-line-origin";
import { findToolCallsWithResults, textFromContent, type TranscriptLine } from "./transcript";
import type { ToolCall } from "./unchecked-unknown";

/** Message tools the handed-back-work check intercepts in Codex. */
export const CODEX_MESSAGE_TOOLS = [
  "request_user_input_async",
  "send_message_to_user_async",
  "request_user_input",
] as const;

const CODEX_QUESTION_TOOLS: ReadonlySet<string> = new Set([
  "request_user_input_async",
  "request_user_input",
]);

const CARD_REPLY_PREFIX = "<send_user_message_question_reply>";
const INJECTED_USER_PREFIXES = ["<", "# AGENTS"];

/** A PreToolUse block that never executed leaves this prefix on the result text. */
export const CODEX_TOOL_NEVER_RAN = /^\s*Tool call blocked by PreToolUse hook:/;

export function codexToolNeverRan(resultText: string): boolean {
  return CODEX_TOOL_NEVER_RAN.test(resultText);
}

export function parseCodexRolloutRecords(text: string): unknown[] {
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => parseJsonlLine(line));
}

export function codexChatLines(records: readonly unknown[]): TranscriptLine[] {
  const part: CodexRolloutPart = { records };
  const { lines } = readCodexConversation([part]);
  return lines as TranscriptLine[];
}

export function codexChatLinesFromFile(
  path: string,
  read: (path: string, encoding: "utf8") => string = readFileSync
): TranscriptLine[] {
  return codexChatLines(parseCodexRolloutRecords(read(path, "utf8")));
}

function userLineText(line: TranscriptLine): string {
  const content = line.message?.content;
  if (typeof content === "string") return content;
  return textFromContent(content).join("\n");
}

/** The person's own words on a user line, or null for harness injections and relays. */
export function codexOperatorTypedText(line: TranscriptLine): string | null {
  if (line.type !== "user") return null;
  const origin = classifyUserLineOrigin(line);
  // `codex exec` marks the prompt `promptSource: "sdk"`. That prompt is still the
  // stretch start for this check: the scripted runtime probe uses exec.
  if (origin !== OPERATOR_ORIGIN && origin !== "sdk") return null;
  const raw = userLineText(line).trim();
  if (!raw) return null;
  if (raw.startsWith(CARD_REPLY_PREFIX)) {
    const reply = raw.slice(CARD_REPLY_PREFIX.length).trim();
    return principalAuthoredText(reply) || null;
  }
  for (const prefix of INJECTED_USER_PREFIXES) {
    if (raw.startsWith(prefix)) return null;
  }
  return principalAuthoredText(raw) || null;
}

export interface CodexSinceLastTyped {
  asked: string;
  stretch: string;
  calls: readonly ToolCall[];
}

const CODEX_OUTCOME_SUCCESS = "success";

/** Codex question tools often ship without a tool_use id; the following output still counts. */
function codexQuestionCompleted(slice: readonly TranscriptLine[], callIndex: number): boolean {
  for (let i = callIndex + 1; i < slice.length; i++) {
    const line = slice[i];
    const content = line?.message?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      const row = block as Record<string, unknown>;
      if (row.type !== "codex_tool_output") continue;
      const name = row.name;
      if (
        typeof name === "string" &&
        CODEX_QUESTION_TOOLS.has(name) &&
        row.outcome === CODEX_OUTCOME_SUCCESS
      ) {
        return true;
      }
    }
    if (line?.type === "assistant") return false;
  }
  return false;
}

/** Last operator-typed message and tool calls since it, omitting blocked PreToolUse. */
export function readCodexSinceLastTyped(lines: TranscriptLine[]): CodexSinceLastTyped | null {
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index];
    if (!line) continue;
    const asked = codexOperatorTypedText(line);
    if (asked === null) continue;
    const stretch = line.uuid ?? line.timestamp ?? `line-${index}`;
    const slice = lines.slice(index + 1);
    const calls = findToolCallsWithResults(slice)
      .filter(({ hasResult, resultText, toolName, index: callIndex }) => {
        if (codexToolNeverRan(resultText)) return false;
        if (hasResult) return true;
        return toolName === "AskUserQuestion" && codexQuestionCompleted(slice, callIndex);
      })
      .map(({ toolName, input }) => ({ name: toolName, input }));
    return { asked, stretch, calls };
  }
  return null;
}

/** Closing prose for Stop: hook-provided text plus the last assistant answer in the file. */
export function readCodexClosingText(
  lines: TranscriptLine[],
  lastAssistantMessage?: string
): string {
  const parts: string[] = [];
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (line?.type !== "assistant") continue;
    const text = textFromContent(line.message?.content).join("\n").trim();
    if (text) parts.unshift(text);
    break;
  }
  if (typeof lastAssistantMessage === "string" && lastAssistantMessage.trim()) {
    parts.push(lastAssistantMessage.trim());
  }
  return parts.join("\n\n");
}

/** Text to judge for a Codex message-tool PreToolUse call. */
export function messageToolJudgedText(
  toolName: string,
  toolInput: Record<string, unknown>
): string {
  if (CODEX_QUESTION_TOOLS.has(toolName)) {
    const questions = Array.isArray(toolInput.questions) ? toolInput.questions : [];
    return questions
      .map((q) => {
        if (!q || typeof q !== "object") return "";
        const row = q as Record<string, unknown>;
        const title = row.title ?? row.question;
        return typeof title === "string" ? title : "";
      })
      .filter((title) => title.trim() !== "")
      .join("\n");
  }
  const message = toolInput.message ?? toolInput.text;
  return typeof message === "string" ? message : "";
}
