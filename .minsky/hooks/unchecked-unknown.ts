// Unchecked "unknown" (mt#5962) — the matcher behind the `unchecked-unknown`
// kind of `operator-deferral-detector`. Not a hook on its own.
//
// What it looks for: text to the principal that calls a fact unknown, a guess
// or impossible to look up, where nothing since the last message from someone
// else could have looked it up. LOG-ONLY: the reminder below is written and
// tested, and is not shown.
//
// Text does not count when it says what was checked, when the unknown lies in
// the future, or when it is about the principal's own wishes.
//
// @see docs/architecture/hooks/operator-deferral-detector.md

import { classifyUserLineOrigin } from "../../packages/domain/src/transcripts/user-line-origin";
import { elideQuotedContexts, elideDoubleQuotedSpans } from "./elision";
import { isRealUserPrompt } from "./transcript";
import type { TranscriptLine } from "./transcript";

/**
 * Gate for this kind alone, apart from the detector's own `INJECTION_ENABLED`.
 * Flip only when at least 15 of 20 random hits from a week of log were right.
 */
export const UNCHECKED_UNKNOWN_INJECTION_ENABLED = false;

/**
 * `lookup`: the text says it cannot be looked up, which only a search can
 * back. `unknown`: any read of anything could have answered.
 */
export type ClaimKind = "lookup" | "unknown";

const CLAIM_PATTERNS: ReadonlyArray<{ kind: ClaimKind; pattern: RegExp }> = [
  {
    kind: "lookup",
    pattern:
      /\b(?:not|isn'?t|aren'?t)\s+(?:something|anything)\s+I\s+(?:can|could)\s+(?:look\s+(?:\w+\s+)?up|check|find\s+out)\b/i,
  },
  {
    kind: "lookup",
    pattern:
      /\bI\s+(?:can'?t|cannot|can\s+not|couldn'?t|could\s+not)\s+(?:look\s+(?:(?:this|that|it|them)\s+)?up|find\s+out|check)\b/i,
  },
  {
    kind: "lookup",
    pattern:
      /\bno\s+way\s+(?:for\s+me\s+)?to\s+(?:tell|know|check|find\s+out|look\s+(?:(?:this|that|it)\s+)?up)\b/i,
  },
  { kind: "unknown", pattern: /\b(?:only|just|merely|still|at\s+best)\s+(?:a|my)\s+guess\b/i },
  { kind: "unknown", pattern: /\b(?:that|this|it)(?:'s|\s+is)\s+(?:a|my)\s+(?:best\s+)?guess\b/i },
  { kind: "unknown", pattern: /\b(?:I'?m|I\s+am)\s+(?:only\s+|just\s+)?guessing\b/i },
  {
    kind: "unknown",
    pattern:
      /\bI\s+(?:can'?t|cannot|can\s+not|couldn'?t|could\s+not)\s+(?:tell|say|know|determine|confirm|verify)\b/i,
  },
  { kind: "unknown", pattern: /\bI\s+(?:don'?t|do\s+not)\s+know\b/i },
  { kind: "unknown", pattern: /\b(?:is|are|remains?|still)\s+(?:unknown|not\s+known)\b/i },
];

/** The unknown has not happened yet, so nothing could look it up. */
const FUTURE_PATTERN =
  /\b(?:will|won'?t|going\s+to|how\s+long|next\s+(?:week|month|time)|tomorrow|eventually|in\s+(?:the\s+)?future|(?:stays|holds|lasts|continues|keeps)\b)/i;

/** The unknown is the principal's own wish, which only the principal holds. */
const WISH_PATTERNS: readonly RegExp[] = [
  /\b(?:whether|what|if|which|how\s+much|how)\s+you\b/i,
  /\byou(?:'d|\s+would)?\s+(?:want|wanted|prefer|rather|intend|meant|mean|like)\b/i,
  /\byour\s+(?:preference|intent|intention|call|taste|wishes)\b/i,
];

const CHECK_REPORT_PATTERN =
  /\bI(?:'ve|\s+have)?\s+(?:only\s+|just\s+|also\s+)?(?:checked|searched|looked|read|ran|queried|compared|opened|grepped|tested|tried|fetched|inspected)\b/gi;
const REPORT_NEGATION_PATTERN = /\b(?:none|nothing|not|never|without)\b[^.]{0,20}$/i;

/** True when `window` says, in the writer's own voice, what was checked. */
function reportsACheck(window: string): boolean {
  for (const m of window.matchAll(CHECK_REPORT_PATTERN)) {
    if (!REPORT_NEGATION_PATTERN.test(window.slice(0, m.index ?? 0))) return true;
  }
  return false;
}

function splitSentences(paragraph: string): string[] {
  return paragraph
    .split(/(?<=[.!?:])\s+(?=[A-Z0-9*"'`(-])|\n+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/** Whether the text around a phrase excuses it. `window` is the sentence with its neighbours. */
export type Excuse = (sentence: string, window: string) => boolean;

export const liesInTheFuture: Excuse = (sentence) => FUTURE_PATTERN.test(sentence);
export const isAboutThePrincipalsWish: Excuse = (sentence) =>
  WISH_PATTERNS.some((pattern) => pattern.test(sentence));
export const saysWhatWasChecked: Excuse = (_sentence, window) => reportsACheck(window);

/** The text with quotes and code blanked. Every character keeps its position. */
export const withQuotesBlanked = (text: string): string =>
  elideDoubleQuotedSpans(elideQuotedContexts(text.replace(/’/g, "'")));

/** Every match of `patterns` in `text`, quotes and code aside, that no excuse covers. */
export function findUnexcusedPhrases<Kind extends string>(
  text: string,
  patterns: ReadonlyArray<{ kind: Kind; pattern: RegExp }>,
  excuses: readonly Excuse[]
): Array<{ kind: Kind; phrase: string }> {
  const found: Array<{ kind: Kind; phrase: string }> = [];
  for (const paragraph of withQuotesBlanked(text).split(/\n\s*\n/)) {
    const sentences = splitSentences(paragraph);
    for (let i = 0; i < sentences.length; i++) {
      const sentence = sentences[i] ?? "";
      const window = sentences.slice(Math.max(0, i - 1), i + 2).join(" ");
      for (const { kind, pattern } of patterns) {
        const m = pattern.exec(sentence);
        if (!m || excuses.some((excused) => excused(sentence, window))) continue;
        found.push({ kind, phrase: m[0] });
      }
    }
  }
  return found;
}

export interface UncertaintyPhrase {
  kind: ClaimKind;
  phrase: string;
}

/**
 * Every uncertainty phrase in `text` that the text itself does not excuse.
 * Says nothing about tool calls.
 */
export function findUncertaintyPhrases(text: string): UncertaintyPhrase[] {
  return findUnexcusedPhrases(text, CLAIM_PATTERNS, [
    liesInTheFuture,
    isAboutThePrincipalsWish,
    saysWhatWasChecked,
  ]);
}

export interface ToolCall {
  name: string;
  input: Record<string, unknown>;
}

function toolCalls(line: TranscriptLine): ToolCall[] {
  const content = line.message?.content;
  if (line.type !== "assistant" || !Array.isArray(content)) return [];
  return content.flatMap((block) => {
    const b = block as { type?: unknown; name?: unknown; input?: unknown } | null;
    if (b?.type !== "tool_use" || typeof b.name !== "string") return [];
    return [{ name: b.name, input: (b.input ?? {}) as Record<string, unknown> }];
  });
}

const SHELL_TOOL_PATTERN = /^(?:Bash|mcp__.+__session_exec)$/;
/** Codex records the shell as `exec_command`; hooks may still see `Bash`. */
const CODEX_SHELL_TOOL_PATTERN = /^(?:exec_command|shell|local_shell)$/;
const SEARCH_TOOL_PATTERN =
  /^(?:WebSearch|WebFetch|web_search|mcp__(?:Claude_Browser|claude-in-chrome|chrome-devtools|Control_Chrome)__.+|mcp__.+__(?:knowledge_search|knowledge_fetch|search_docs|get_doc|docs|notion-search|notion-fetch))$/;
const SEARCH_AGENT_TYPES: ReadonlySet<string> = new Set([
  "web-fetch",
  "claude-code-guide",
  "general-purpose",
]);
const CODEX_READ_TOOLS: ReadonlySet<string> = new Set([
  "read_file",
  "grep_files",
  "list_dir",
  "grep",
]);
const READ_NAME_PATTERN =
  /(?:^|[_-])(?:get|list|search|read|status|query|find|fetch|show|log|diff|blame|checks?|grep|similar|doctor|exists|sql|snapshot|screenshot|wait|inspect|freshness|lineage)(?:$|[_-])/i;
const WRITE_NAME_PATTERN =
  /(?:^|[_-])(?:set|create|update|patch|write|send|delete|add|remove|edit|replace|commit|merge|cancel)(?:$|[_-])/i;

function shellCommand(input: Record<string, unknown>): string {
  return String(input["command"] ?? input["cmd"] ?? "");
}

/** Whether this call could have answered a claim of this kind. */
export function couldHaveLookedUp(call: ToolCall, kind: ClaimKind): boolean {
  const { name, input } = call;
  if (SHELL_TOOL_PATTERN.test(name) || CODEX_SHELL_TOOL_PATTERN.test(name)) {
    return kind === "unknown" || /\b(?:curl|wget)\b/.test(shellCommand(input));
  }
  if (name === "Agent") {
    return kind === "unknown" || SEARCH_AGENT_TYPES.has(String(input["subagent_type"] ?? ""));
  }
  if (SEARCH_TOOL_PATTERN.test(name)) return true;
  if (kind === "lookup") return false;
  if (name === "Read" || name === "Grep" || name === "Glob" || CODEX_READ_TOOLS.has(name)) {
    return true;
  }
  if (!name.startsWith("mcp__")) return false;
  const tool = name.slice(name.lastIndexOf("__") + 2);
  return READ_NAME_PATTERN.test(tool) && !WRITE_NAME_PATTERN.test(tool);
}

function isOperatorPrompt(line: TranscriptLine): boolean {
  return isRealUserPrompt(line) && classifyUserLineOrigin(line) === "human";
}

/**
 * A message from someone else: the principal, another chat, or a coordinator.
 * A subagent's hand-back and a background-task notice are this conversation's
 * own work coming back, so they do not end a stretch.
 */
function startsStretch(line: TranscriptLine): boolean {
  if (isOperatorPrompt(line)) return true;
  if (line.type !== "user") return false;
  const origin = classifyUserLineOrigin(line);
  if (origin === "coordinator") return true;
  if (origin !== "peer") return false;
  return (line as { origin?: { handback?: boolean } }).origin?.handback !== true;
}

export interface UncheckedUnknownHit {
  kind: ClaimKind;
  phrase: string;
  /** The transcript line that holds the text, so a reader can find it. */
  lineUuid?: string;
}

/**
 * The first unchecked "unknown" in the completed turn, or undefined.
 *
 * `lines` is the whole conversation and `turnLines` the completed turn within
 * it. The text judged is the turn's; the tool calls that can discharge it are
 * those since the last message from someone else, which can be narrower than
 * the turn (another chat's message does not split a turn) or wider (a task
 * notice does).
 */
export function findUncheckedUnknown(
  lines: TranscriptLine[],
  turnLines: TranscriptLine[]
): UncheckedUnknownHit | undefined {
  // A conversation the principal never typed in has no message to him.
  if (!lines.some(isOperatorPrompt)) return undefined;
  const judged = new Set(turnLines);

  let calls: ToolCall[] = [];
  let claims: UncheckedUnknownHit[] = [];
  const unchecked = () =>
    claims.find((claim) => !calls.some((call) => couldHaveLookedUp(call, claim.kind)));

  for (const line of lines) {
    if (startsStretch(line)) {
      const hit = unchecked();
      if (hit) return hit;
      calls = [];
      claims = [];
      continue;
    }
    if (line.type !== "assistant") continue;
    calls.push(...toolCalls(line));
    const content = line.message?.content;
    if (!judged.has(line) || !Array.isArray(content)) continue;
    const uuid = (line as { uuid?: unknown }).uuid;
    for (const block of content) {
      const b = block as { type?: unknown; text?: unknown } | null;
      if (b?.type !== "text" || typeof b.text !== "string") continue;
      for (const found of findUncertaintyPhrases(b.text)) {
        claims.push({ ...found, ...(typeof uuid === "string" ? { lineUuid: uuid } : {}) });
      }
    }
  }
  return unchecked();
}

/** The reminder for this kind. Not shown yet ({@link UNCHECKED_UNKNOWN_INJECTION_ENABLED}). */
export function buildUncheckedUnknownReminder(phrase: string): string {
  return [
    "[operator-deferral-detector] You called something unknown without looking.",
    "",
    `  - "${phrase}"`,
    "",
    "Name the check that would settle it and run it, or say why it cannot run. Do not drop " +
      'the uncertainty: an honest "not checked" is better than a confident guess.',
  ].join("\n");
}
