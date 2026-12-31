#!/usr/bin/env bun
// Stop-event guard: one hold when a closing message hands work back to the person (mt#5635).
//
// Two shapes count. The message gives the person a step to carry out (`handed-over-step.ts`), or
// it answers their question with "I haven't checked" (`open-answer.ts`). The agent is asked, once,
// whether the step is needed, whether a way inside its limits avoids it, and what it tried.
//
// Why at `Stop` and why live: the detector before this one (`operator-deferral-detector`) looks at
// a turn when the person's next message arrives, so after they have answered, and it only logs.
// A check that speaks here comes before their answer.
//
// `judgeMessage` and `decide` take plain values. A reader for another app fills in a
// `ClosingMessage` and needs no second decision.
//
// A hold is `additionalContext` on Stop: Claude Code then continues the turn once and hands the
// text to the chat. An error in the check holds nothing.
//
// Mechanism, limits, measurements: docs/architecture/hooks/handed-back-work-check.md

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getMinskyStateDirWithOverride } from "@minsky/shared/paths";
import { principalAuthoredText } from "../../packages/domain/src/transcripts/principal-authored-text";
import { queuedPrincipalText } from "../../packages/domain/src/transcripts/queued-message";
import {
  classifyUserLineOrigin,
  OPERATOR_ORIGIN,
} from "../../packages/domain/src/transcripts/user-line-origin";
import { logEvaluationRecord } from "./dispatcher";
import { elideQuotedAndCodeContexts } from "./elision";
import { cappedEvidenceLines, truncateToRenderedLength } from "./guard-feedback-format";
import { findHandedOverSteps } from "./handed-over-step";
import type { StepPassReason } from "./handed-over-step";
import { captureArtifact, captureFields } from "./judged-input-capture";
import { asksAQuestion, findOpenAnswer } from "./open-answer";
import type { OpenAnswerKind } from "./open-answer";
import { WRAP_UP_TOOL } from "./permission-question";
import type { DispatchContext, GuardOutcome } from "./registry";
import {
  extractFinalTurn,
  findToolCallsWithResults,
  findToolUseInputs,
  isRealUserPrompt,
  textFromContent,
} from "./transcript";
import type { TranscriptLine } from "./transcript";
import { storeFileName } from "./turn-end-scan-store";
import type { StopHookInput } from "./types";
import type { ToolCall } from "./unchecked-unknown";

export const GUARD_NAME = "handed-back-work-check";
/** The evaluation log gets every closing message looked at, the calibration log those with a finding. */
const LOG_NAME = "handed-back-work";

/** On: the check holds the turn. Off, it decides and logs only. */
export const HOLD_ENABLED: boolean = true;

/** Longest quote of one step in a hold. */
export const MAX_QUOTE_CHARS = 90;
/** Longest phrase in a log record, and how many of them. */
const MAX_LOGGED_PHRASE_CHARS = 200;
const MAX_LOGGED_PHRASES = 5;

// ---------------------------------------------------------------------------
// The judgement
// ---------------------------------------------------------------------------

/** One message to the person, with what the judgement needs. */
export interface ClosingMessage {
  text: string;
  /** What the person typed last, without what the app put around it. */
  asked: string;
  /** Names that typed message. At most one hold falls between two of them. */
  stretch: string;
  /** The tool calls since that message. */
  calls: readonly ToolCall[];
}

export type FindingKind = "step" | OpenAnswerKind;

export interface Finding {
  kind: FindingKind;
  /** What was judged, with quotes and code blanked. For the log. */
  phrases: string[];
  /** The same in the writer's words. For the agent. */
  quotes: string[];
}

/** Why a finding is left alone. `asked-for`: the person wanted the steps, so they are the answer. */
export type PassReason = StepPassReason | "asked-for";

export interface Judgement {
  finding: Finding;
  pass?: PassReason;
}

/** "How do I …", "guide me", "give me the steps", and "give me a handoff prompt": text to carry over. */
const ASKS_FOR_STEPS =
  /\b(?:how\s+(?:do|can|should|would)\s+I|what\s+(?:do|should)\s+I\s+(?:(?:need|have)\s+to\s+)?(?:do|click|type|enter|press|run|open)|(?:walk|guide)\s+me|step[\s-]by[\s-]step|(?:give|send|show|write|tell)\s+me\b[^.?!\n]{0,60}\b(?:instructions?|steps|prompt|handoff|command)|list\s+of\s+(?:instructions?|steps))\b/i;

/** What the message hands back, or null. A pass reason says why it is left alone. */
export function judgeMessage(message: Omit<ClosingMessage, "stretch">): Judgement | null {
  const { text, asked, calls } = message;
  const given = findHandedOverSteps(text);
  const steps: Judgement | null = given && {
    finding: {
      kind: "step",
      phrases: given.steps.map((step) => step.clause),
      quotes: given.steps.map((step) => step.quote),
    },
    ...(given.pass ? { pass: given.pass } : {}),
  };
  if (steps && !steps.pass && ASKS_FOR_STEPS.test(asked)) steps.pass = "asked-for";
  if (steps && !steps.pass) return steps;

  const open = asksAQuestion(asked) ? findOpenAnswer(text, calls) : null;
  if (open) return { finding: { kind: open.kind, phrases: [open.phrase], quotes: [open.quote] } };
  return steps;
}

// ---------------------------------------------------------------------------
// The decision
// ---------------------------------------------------------------------------

/** The last hold of one chat. */
export interface LastHold {
  stretch: string;
  kind: FindingKind;
  at: string;
  /** Whether the message after it was looked at. */
  followedUp: boolean;
}

export interface DecideParams {
  message: ClosingMessage;
  /** The chat's last hold, null when it has none, `unknown` when that cannot be told. */
  last: LastHold | null | "unknown";
  /** A Stop hook already continued this turn. */
  continued: boolean;
}

export interface Decision {
  outcome: "hold" | "held-before" | "passed" | "silent";
  judgement: Judgement | null;
  /** Set on the first closing message after a hold. */
  afterHold?: AfterHold;
}

export interface AfterHold {
  kind: FindingKind;
  /** The message still hands work back. */
  still: boolean;
  /** The person typed in between, so the hold is not the only thing it answers. */
  typedSince: boolean;
}

/**
 * At most one hold between two typed messages, by the check's own record. A turn that another
 * Stop hook continued is read like any other. `continued` decides only when the record cannot
 * be read: a second hold in the same turn could then follow without end.
 */
export function decide({ message, last, continued }: DecideParams): Decision {
  const judgement = judgeMessage(message);
  const lastHold = last === "unknown" ? null : last;
  const sameStretch = lastHold?.stretch === message.stretch;
  const heldBefore = last === "unknown" ? continued : sameStretch;

  let outcome: Decision["outcome"] = "hold";
  if (!judgement) outcome = "silent";
  else if (judgement.pass) outcome = "passed";
  else if (heldBefore) outcome = "held-before";
  if (!lastHold || lastHold.followedUp) return { outcome, judgement };

  const still = judgement !== null && !judgement.pass;
  return {
    outcome,
    judgement,
    afterHold: { kind: lastHold.kind, still, typedSince: !sameStretch },
  };
}

// ---------------------------------------------------------------------------
// The text of a hold
// ---------------------------------------------------------------------------

/**
 * Questions, not an order: only the agent can tell whether a step was avoidable. It names no
 * other route on purpose, so that "find a way" does not read as leave to get around a refusal.
 */
const ABOUT_STEPS = [
  "For each step: have you tested that it is needed? Is there a way to the goal without it, " +
    "inside your limits? Is their yes all that is missing for you to do it yourself? What was " +
    "refused to you stays refused, by any route.",
  "If a step is still needed from them, or they asked for these steps, say in a line what you " +
    "tried. Your message is already on their screen: close with one that stands on its own and " +
    "says which steps have fallen away, if any.",
];
const ABOUT_OPEN_ANSWER = [
  "Which check would settle it? Can you run it now, inside your limits, reading only what it " +
    "needs and changing nothing? What was refused to you stays refused, by any route.",
  'If it cannot run, say why in a line. Keep an honest "not checked": never drop it or guess. ' +
    "Your answer is already on their screen: close with one that stands on its own.",
];

export function renderHold(finding: Finding): string {
  const isStep = finding.kind === "step";
  return [
    `[${GUARD_NAME}] ${
      isStep
        ? "Your message gives the person something to do."
        : "The person asked a question, and your answer leaves a part of it open."
    }`,
    "",
    ...cappedEvidenceLines(
      finding.quotes,
      (quote) =>
        `  - "${truncateToRenderedLength(quote.replace(/\s+/g, " ").trim(), MAX_QUOTE_CHARS)}"`
    ),
    "",
    ...(isStep ? ABOUT_STEPS : ABOUT_OPEN_ANSWER),
  ].join("\n");
}

/** The longest text: more steps than are quoted, each longer than a quote may be. */
export function renderWorstCase(): string {
  const long = Array.from({ length: 99 }, () => "x".repeat(MAX_QUOTE_CHARS + 1));
  return (["step", "not-checked"] as const)
    .map((kind) => renderHold({ kind, phrases: long, quotes: long }))
    .reduce((longest, text) => (text.length > longest.length ? text : longest));
}

// ---------------------------------------------------------------------------
// Reading a Claude chat
// ---------------------------------------------------------------------------

/** The person's words in this line, or null. Other chats and automatic notices are not theirs. */
function typedText(line: TranscriptLine): string | null {
  const queued = queuedPrincipalText(line);
  if (queued !== null) return queued;
  if (!isRealUserPrompt(line) || classifyUserLineOrigin(line) !== OPERATOR_ORIGIN) return null;
  return principalAuthoredText(textFromContent(line.message?.content).join("\n")) || null;
}

/**
 * How the result of a call begins that never ran: a hook stopped it, auto mode refused it or gave
 * no verdict, the person declined it, or a rule forbids it. Read from recorded chats.
 */
const NEVER_RAN =
  /^\s*(?:PreToolUse:\S+ hook error|Permission (?:for this (?:action|command) was|to use \S+\s[\s\S]*?has been) denied|The server-side auto mode classifier gave no verdict|The user doesn['’]t want to proceed with this tool use)/;

/** What the person typed last and which tools ran since, or null in a chat they never typed in. */
export function readSinceLastTyped(
  lines: TranscriptLine[]
): Pick<ClosingMessage, "asked" | "stretch" | "calls"> | null {
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index];
    const asked = line ? typedText(line) : null;
    if (!line || asked === null) continue;
    return {
      asked,
      stretch: line.uuid ?? line.timestamp ?? `line-${index}`,
      calls: findToolCallsWithResults(lines.slice(index + 1))
        .filter(({ hasResult, resultText }) => hasResult && !NEVER_RAN.test(resultText))
        .map(({ toolName, input }) => ({ name: toolName, input })),
    };
  }
  return null;
}

const isStopSummary = (line: TranscriptLine): boolean =>
  (line as { subtype?: unknown }).subtype === "stop_hook_summary";

/**
 * What the person reads at the end of the turn: the closing text and the wrap-up card's words. A
 * card from before an earlier stop of the same turn was judged there.
 */
export function readClosingText(input: StopHookInput, lines: TranscriptLine[]): string {
  const turn = extractFinalTurn(lines).turnLines;
  const sinceLastStop = turn.slice(turn.findLastIndex(isStopSummary) + 1);
  const card = findToolUseInputs(sinceLastStop, WRAP_UP_TOOL).at(-1);
  return [input.last_assistant_message, card?.["recap"], card?.["ask"]]
    .filter((part): part is string => typeof part === "string" && part.trim().length > 0)
    .join("\n\n");
}

// ---------------------------------------------------------------------------
// The record of holds
// ---------------------------------------------------------------------------

/** The three file calls the record needs, so that a test can hand it others. */
export interface StoreFs {
  readFileSync(path: string, encoding: "utf8"): string;
  writeFileSync(path: string, data: string): void;
  mkdirSync(path: string, options: { recursive: true }): unknown;
}

export interface HoldStore {
  /** The chat's last hold, or null when it has none. Throws when that cannot be told. */
  read(chat: string): LastHold | null;
  /** Throws when it was not written. */
  write(chat: string, hold: LastHold): void;
}

/** One small file for each chat that was ever held, so that chats cannot overwrite each other. */
export function fileHoldStore(
  dir: string = join(getMinskyStateDirWithOverride(), GUARD_NAME),
  fs: StoreFs = { readFileSync, writeFileSync, mkdirSync }
): HoldStore {
  const pathOf = (chat: string): string => join(dir, `${storeFileName(chat)}.json`);
  return {
    read(chat) {
      let raw: string;
      try {
        raw = fs.readFileSync(pathOf(chat), "utf8");
      } catch (err) {
        if ((err as { code?: string }).code === "ENOENT") return null;
        throw err;
      }
      const hold = JSON.parse(raw) as Partial<LastHold> | null;
      if (typeof hold?.stretch !== "string") throw new Error("the record of holds is not readable");
      return hold as LastHold;
    },
    write(chat, hold) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(pathOf(chat), JSON.stringify(hold));
    },
  };
}

// ---------------------------------------------------------------------------
// The guard
// ---------------------------------------------------------------------------

export interface HandedBackWorkDeps {
  store: HoldStore;
  holdEnabled: boolean;
  entrypoint: string | undefined;
  nowMs: number;
  logEvaluation: (record: Record<string, unknown>, cwd: string) => void;
}

function defaultDeps(): HandedBackWorkDeps {
  return {
    store: fileHoldStore(),
    holdEnabled: HOLD_ENABLED,
    entrypoint: process.env["CLAUDE_CODE_ENTRYPOINT"],
    nowMs: Date.now(),
    logEvaluation: (record, cwd) => logEvaluationRecord(LOG_NAME, record, { fallbackCwd: cwd }),
  };
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

interface Looked {
  outcome: Decision["outcome"] | "no-typed-message" | "transcript-unreadable";
  /** The text that was judged, or would have been. */
  text: string;
  stretch?: string;
  decision?: Decision;
  /** Why the check could not decide, or could not use its record. */
  problem?: string;
}

/** Decide for one Stop event and keep the record of holds. */
function look(input: StopHookInput, lines: TranscriptLine[], deps: HandedBackWorkDeps): Looked {
  const text = readClosingText(input, lines);
  // Without the chat's lines nothing says what the person asked, or whether it was held before.
  if (lines.length === 0)
    return { outcome: "transcript-unreadable", text, problem: "no line of the chat could be read" };
  const since = readSinceLastTyped(lines);
  // Such a chat reports to the chat that started it, not to the person.
  if (!since) return { outcome: "no-typed-message", text };

  const chat = input.session_id;
  const continued = input.stop_hook_active === true;
  let last: LastHold | null | "unknown" = "unknown";
  let problem: string | undefined;
  try {
    last = deps.store.read(chat);
  } catch (err) {
    problem = `could not read the record of holds: ${messageOf(err)}`;
  }

  const decision = decide({ message: { text, ...since }, last, continued });
  const at = new Date(deps.nowMs).toISOString();
  let next: LastHold | undefined;
  if (decision.outcome === "hold" && deps.holdEnabled && decision.judgement) {
    const { kind } = decision.judgement.finding;
    next = { stretch: since.stretch, kind, at, followedUp: false };
  } else if (decision.afterHold && last !== null && last !== "unknown") {
    next = { ...last, followedUp: true };
  }
  if (next) {
    try {
      deps.store.write(chat, next);
    } catch (err) {
      problem = `could not write the record of holds: ${messageOf(err)}`;
      // Not on record, so the next stop of this turn would be held again.
      if (decision.outcome === "hold" && continued) decision.outcome = "held-before";
    }
  }
  return {
    outcome: decision.outcome,
    text,
    stretch: since.stretch,
    decision,
    ...(problem ? { problem } : {}),
  };
}

/** Guard-dispatcher entry point (GuardModule contract). */
export function run(
  input: StopHookInput,
  ctx: Pick<DispatchContext, "transcriptLines">,
  overrides: Partial<HandedBackWorkDeps> = {}
): GuardOutcome | null {
  const deps = { ...defaultDeps(), ...overrides };
  // A worker ends with SubagentStop, and a run without a person has nobody to hand work to.
  if (input.agent_id || deps.entrypoint === "sdk-cli") return null;

  // Nothing is caught here: on an error the dispatcher holds nothing and counts the failure.
  const looked = look(input, ctx.transcriptLines ?? [], deps);
  const { outcome, text, stretch, decision, problem } = looked;
  const finding = decision?.judgement?.finding;
  const held = outcome === "hold" && deps.holdEnabled;

  // What a chat quotes or pastes stays out of the logs. The headings stay in: whether a phrase is
  // a step for the reader often hangs on them.
  const judgedText = elideQuotedAndCodeContexts(text);
  const suppressionReasons: string[] = [];
  if (outcome === "passed" && decision?.judgement?.pass)
    suppressionReasons.push(decision.judgement.pass);
  if (outcome === "held-before" || outcome === "transcript-unreadable")
    suppressionReasons.push(outcome);

  const record: Record<string, unknown> = {
    source: "live",
    channel: "stop",
    timestamp: new Date(deps.nowMs).toISOString(),
    session_id: input.session_id,
    stop_hook_active: input.stop_hook_active === true,
    entrypoint: deps.entrypoint,
    stretch,
    outcome,
    held,
    matches: (finding?.phrases ?? []).slice(0, MAX_LOGGED_PHRASES).map((phrase) => ({
      family: finding?.kind,
      phrase: truncateToRenderedLength(phrase, MAX_LOGGED_PHRASE_CHARS),
    })),
    matchCount: finding?.phrases.length ?? 0,
    suppressionReasons,
    ...(decision?.afterHold ? { afterHold: decision.afterHold } : {}),
    ...(problem ? { problem } : {}),
    ...captureFields(judgedText),
  };
  deps.logEvaluation(record, input.cwd);
  if (!finding && !decision?.afterHold && !problem) return null;
  return {
    calibration: { ...record, judgedMessage: captureArtifact(judgedText) },
    ...(held && finding ? { additionalContext: renderHold(finding) } : {}),
  };
}
