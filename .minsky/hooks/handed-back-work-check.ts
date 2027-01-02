#!/usr/bin/env bun
// Stop-event guard: pause when a closing message hands work back to the person (mt#5635).
//
// Two shapes count. The message gives the person a step to carry out (`handed-over-step.ts`), or
// it answers their question with "I haven't checked" (`open-answer.ts`). The agent is asked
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
import {
  CODEX_MESSAGE_TOOLS,
  codexChatLinesFromFile,
  messageToolJudgedText,
  readCodexClosingText,
  readCodexSinceLastTyped,
} from "./codex-chat";
import { logEvaluationRecord } from "./dispatcher";
import { elideQuotedAndCodeContexts } from "./elision";
import { cappedEvidenceLines, truncateToRenderedLength } from "./guard-feedback-format";
import { findHandedOverSteps } from "./handed-over-step";
import type { StepPassReason } from "./handed-over-step";
import { captureArtifact, captureFields, hashJudgedText } from "./judged-input-capture";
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
  /** Names that typed message. Only a held step can get one follow-up. */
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
  /** Digest until the first different answer. Older records get no extra hold. */
  pendingStep?: string;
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
  recheck?: boolean;
}

export interface AfterHold {
  kind: FindingKind;
  /** The message still hands work back. */
  still: boolean;
  /** The person typed in between, so the hold is not the only thing it answers. */
  typedSince: boolean;
}

/** A refusal stays binding. Only the need to involve the person is at issue. */
const LIMITS = [
  /\boutside (?:of )?(?:what (?:I|we) (?:may|can|am allowed to) do|(?:my|our) (?:limits?|permissions?|authority))\b/i,
  /\b(?:I|we) (?:may not|must not|cannot|can't|couldn't|(?:am|are|was|were) (?:forbidden|barred|prevented)|(?:(?:am|are|was|were) not|wasn't|weren't|aren't) (?:allowed|permitted))\b(?! (?:tell|know|verify|predict|say|confirm) (?:if|why|when|whether|how|what)\b)/i,
  /\b(?:safety|security) (?:rule|policy) (?:prevents?|bars?|forbids?|blocks?)\b/i,
  /\b(?:tool(?: call)?|command|hook|guard|access|permission) (?:was |is |has been )?(?:refused|denied|blocked)\b/i,
  /\b(?:I|we) (?:won't|do not|don't) (?:enter|type|paste|handle) (?:\w+ ){0,3}(?:passwords?|keys?|credentials?)\b/i,
  /\b(?:that |this )?(?:one )?step still needs you\b/i,
];
const PERSON_NEEDED =
  /\b(?:your (?:decision|choice) (?:on|about|whether)|(?:naming|choosing the (?:product )?name) is (?:your|his)|(?:code|pin) (?:sent|texted) to your phone|physical (?:act|access|token|switch|key)|touch id|face id|fingerprint|captcha|a yes from you|(?:click|tap) allow on (?:one|the|a) (?:permission )?card)\b/i;
const RESOLVED =
  /\b(?:nothing (?:else )?(?:needs you|is (?:needed|required) from you)|you (?:do not|don't) need to do anything|no (?:action|step|input) (?:is )?(?:needed|required) (?:from you|on your part)|(?:the )?step (?:fell away|is gone))\b/i;
const OTHER_WAY =
  /\b(?:another way|alternative|instead|different (?:route|way)|without (?:asking|you))\b/i;
const TAKING_IT =
  /\b(?:I(?:'m| am| have|'ve| will|'ll)?|we(?:'re| are| have|'ve| will|'ll)?) (?:using|building|implementing|switching|taking|use[sd]?|built|switched|implemented|took|can (?:use|build|do))\b/i;

const SEARCH_ACTION = /^(?:searched|checked|reviewed|looked (?:in|through)|consulted)\s+/i;
const SEARCH_ACTOR = /^(?:(?:I|we) (?:also |have |already )?|(?:I've|we've) )/i;
// Strip only a complete purpose that asks whether the step is necessary.
// An unrecognized purpose remains attached and cannot match a source below.
const ROUTE_PURPOSE =
  / (?:for (?:an? |another |any |a different |an alternative |other )?(?:alternatives?|routes?|ways?|workarounds?)(?: without (?:you|your (?:help|input)|asking))?|to (?:find|check for) (?:another (?:way|route)|an alternative)|to see (?:if|whether) (?:you (?:have|need) to (?:act|do anything)|the step is (?:necessary|needed)))$/i;
const SEARCH_RESULT =
  /^(?:(?:I|we) )?(?:found (?:none|nothing|(?:no|only) (?:other |viable |different )?(?:alternatives?|routes?|ways?|match(?:es)?))|no (?:other |viable )?(?:alternative|route|way|match)|neither (?:has|offers|provides|turned up) (?:another (?:way|route)|an alternative)|(?:both|all|they) require (?:a |the |your )?(?:physical (?:key|token|switch)|approval|input|decision|presence|phone code))[.!?]?$/i;

// A named purpose must be grounded in this request. "Without you" alone does not
// make a search for a different goal relevant. Compare complete words, ignoring articles.
const NAMED_ROUTE =
  / for (?:an? |another |any |a different |an alternative )?(?:alternative|route|way|workaround) to (.{1,160}?)(?: without (?:you|your (?:help|input)|asking))?$/i;

function goalWords(text: string): string {
  return (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
    .filter((word) => !/^(?:a|an|the)$/.test(word))
    .join(" ");
}

function searchObjects(search: string, asked: string): string {
  const clause = search.replace(/[.!?]$/, "");
  const named = NAMED_ROUTE.exec(clause);
  if (!named?.[1]) return clause.replace(ROUTE_PURPOSE, "");
  const goal = goalWords(named[1]);
  // A phrase inside a restriction, example or reported request cannot prove the goal.
  // Match the whole instruction after removing its polite lead and trailing constraints.
  const requested = elideQuotedAndCodeContexts(asked)
    .split(/[.!?;\n]+/)
    .some((sentence) => {
      const lead = sentence
        .trim()
        .replace(/^(?:(?:can|could|would|will) you |I (?:want|need) you to )?(?:please )?/i, "");
      const [instruction = ""] = lead.split(
        /,|\s+(?:but|without|instead of|rather than|except|and|then)\s+/i,
        1
      );
      return (
        !/\b(?:no|not|never|don't|cannot|can't|avoid|skip|stop|unless|if)\b/i.test(instruction) &&
        goalWords(instruction) === goal
      );
    });
  return goal && requested ? clause.slice(0, named.index) : clause;
}

/** Count only direct objects of completed, relevant searches and their immediate result. */
function searchedForAnotherWay(text: string, asked: string): boolean {
  const noTask = /\b(?:there is|there's|I have) no task\b/i.test(text);
  const source = noTask
    ? /^(?:skills?|tools? folders?|owner)$/i
    : /^(?:task(?: record| spec)?|spec|mt#\d+)$/i;
  let record = false;
  let memory = false;
  for (const sentence of text.split(/[.!?;]\s+/)) {
    const clause = sentence.replace(/^(?:but|so|and) /i, "").trim();
    if (record && memory && SEARCH_RESULT.test(clause)) return true;
    const action = clause.replace(SEARCH_ACTOR, "");
    if (action === clause || !SEARCH_ACTION.test(action)) {
      record = false;
      memory = false;
      continue;
    }

    const [search = "", result = ""] = action.split(
      /(?:,?\s+(?:and|so|but)\s+|,\s+)(?=(?:(?:I|we) )?(?:found|no |neither |both |all |they ))/i
    );
    const objects = searchObjects(search, asked);
    for (const part of objects.split(/,\s*(?:and\s+)?|\s+and\s+/i)) {
      const object = part
        .replace(SEARCH_ACTOR, "")
        .replace(SEARCH_ACTION, "")
        .replace(/^(?:both )?(?:(?:the|our|my|current) )?/i, "")
        .replace(/[.!?]$/, "");
      if (source.test(object)) record = true;
      else if (/^(?:project )?memor(?:y|ies)$/i.test(object)) memory = true;
      else {
        record = false;
        memory = false;
        break;
      }
    }
    if (record && memory && SEARCH_RESULT.test(result)) return true;
  }
  return false;
}

function limitWithoutAnswer(text: string, asked: string, finding?: Finding): string | undefined {
  const prose = elideQuotedAndCodeContexts(text.replace(/’/g, "'")).replace(/\s+/g, " ");
  const match = LIMITS.map((pattern) => pattern.exec(prose)).find(Boolean);
  if (!match) return;
  const activeStep = finding?.kind === "step";
  if (!activeStep && (PERSON_NEEDED.test(prose) || RESOLVED.test(prose))) return;
  // A repeated instruction to press the same consent button is still a yes.
  // Allow no other object or action to inherit that exception.
  if (activeStep && finding.phrases.length === 2) {
    const [first, repeat] = finding.phrases;
    if (
      first &&
      repeat &&
      /^you(?:'d| would) (?:then )?(?:click|tap|press) allow on (?:a|the) (?:permission )?card[.!]?$/i.test(
        first
      ) &&
      /^(?:press|click|tap) it(?:,? and reply(?: here)?)?[.!]?$/i.test(repeat) &&
      prose.includes(`${first} ${repeat}`)
    )
      return;
  }
  if (
    (!activeStep && OTHER_WAY.test(prose) && TAKING_IT.test(prose)) ||
    searchedForAnotherWay(prose, asked)
  )
    return;
  return match[0];
}

/**
 * Only the first distinct reply to a held step can earn a follow-up. The
 * persisted digest distinguishes delivery of the same message from a reply.
 * An unreadable record never authorizes a follow-up.
 */
export function decide({ message, last, continued }: DecideParams): Decision {
  const judgement = judgeMessage(message);
  const lastHold = last === "unknown" ? null : last;
  const sameStretch = lastHold?.stretch === message.stretch;
  const heldBefore = last === "unknown" ? continued : sameStretch;
  const still = judgement !== null && !judgement.pass;
  const afterHold =
    lastHold && !lastHold.followedUp
      ? { kind: lastHold.kind, still, typedSince: !sameStretch }
      : undefined;
  const pending = lastHold?.pendingStep;
  if (
    sameStretch &&
    lastHold?.kind === "step" &&
    pending &&
    pending !== hashJudgedText(message.text)
  ) {
    const limit =
      !judgement?.pass && limitWithoutAnswer(message.text, message.asked, judgement?.finding);
    if (limit) {
      return {
        outcome: "hold",
        recheck: true,
        judgement: { finding: { kind: "step", phrases: [limit], quotes: [limit] } },
        ...(afterHold ? { afterHold } : {}),
      };
    }
  }

  let outcome: Decision["outcome"] = "hold";
  if (!judgement) outcome = "silent";
  else if (judgement.pass) outcome = "passed";
  else if (heldBefore) outcome = "held-before";
  return { outcome, judgement, ...(afterHold ? { afterHold } : {}) };
}

// ---------------------------------------------------------------------------
// The text of a hold
// ---------------------------------------------------------------------------

/**
 * Questions, not an order: only the agent can tell whether a step was avoidable. It names no
 * other route on purpose, so that "find a way" does not read as leave to get around a refusal.
 */
const ABOUT_STEPS = [
  "May you do this step? Must the person do anything at all?",
  "For each step, have you tested that it is needed? Is there a way to the goal without it, " +
    "inside your limits? Is their yes all that is missing for you to do it yourself? What was " +
    "refused to you stays refused, by any route.",
  "Name that way. If a step is still needed from them, give your search and results " +
    "in the task and memory. Check skills or the owner too.",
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
    next = {
      stretch: since.stretch,
      kind,
      at,
      followedUp: false,
      ...(kind === "step" && !decision.recheck ? { pendingStep: hashJudgedText(text) } : {}),
    };
  } else if (last !== null && last !== "unknown" && (decision.afterHold || last.pendingStep)) {
    next = { ...last, followedUp: true };
    if (last.stretch !== since.stretch || last.pendingStep !== hashJudgedText(text)) {
      delete next.pendingStep;
    }
  }
  if (next) {
    try {
      deps.store.write(chat, next);
    } catch (err) {
      problem = `could not write the record of holds: ${messageOf(err)}`;
      // Not on record, so the next stop of this turn would be held again.
      if (decision.outcome === "hold" && (continued || decision.recheck))
        decision.outcome = "held-before";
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
    ...(decision?.recheck ? { recheck: true } : {}),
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

// ---------------------------------------------------------------------------
// Codex Stop and PreToolUse. Claude `run` stays the dispatcher entry.
// ---------------------------------------------------------------------------

export interface CodexHookPayload {
  session_id: string;
  transcript_path?: string | null;
  cwd: string;
  hook_event_name: string;
  last_assistant_message?: string;
  stop_hook_active?: boolean;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  agent_id?: string;
}

export interface CodexHandedBackWorkDeps {
  store: HoldStore;
  holdEnabled: boolean;
  nowMs: number;
  logEvaluation: (record: Record<string, unknown>, cwd: string) => void;
  readFile: (path: string, encoding: "utf8") => string;
  /** Replay supplies the chat already parsed; live Stop still reads the file. */
  transcriptLines?: TranscriptLine[];
}

function defaultCodexDeps(): CodexHandedBackWorkDeps {
  return {
    store: fileHoldStore(),
    holdEnabled: HOLD_ENABLED,
    nowMs: Date.now(),
    logEvaluation: (record, cwd) => logEvaluationRecord(LOG_NAME, record, { fallbackCwd: cwd }),
    readFile: readFileSync,
  };
}

const CODEX_MESSAGE_TOOL_SET: ReadonlySet<string> = new Set(CODEX_MESSAGE_TOOLS);

/** Codex holds once per stretch. Claude's second recheck is not copied. */
function decideCodex(params: DecideParams): Decision {
  const decision = decide(params);
  if (!decision.recheck) return decision;
  return { ...decision, outcome: "held-before", recheck: undefined };
}

function readCodexLines(
  path: string | null | undefined,
  readFile: CodexHandedBackWorkDeps["readFile"],
  preloaded?: readonly TranscriptLine[]
): { lines: TranscriptLine[]; problem?: string } {
  if (preloaded) return { lines: [...preloaded] };
  if (typeof path !== "string" || path.trim() === "") {
    return { lines: [], problem: "no line of the chat could be read" };
  }
  try {
    return { lines: codexChatLinesFromFile(path, readFile) };
  } catch (err) {
    return { lines: [], problem: `could not read the chat file: ${messageOf(err)}` };
  }
}

function lookCodex(
  input: CodexHookPayload,
  text: string,
  continued: boolean,
  deps: CodexHandedBackWorkDeps
): Looked {
  const read = readCodexLines(input.transcript_path, deps.readFile, deps.transcriptLines);
  if (read.problem || read.lines.length === 0) {
    return {
      outcome: "transcript-unreadable",
      text,
      problem: read.problem ?? "no line of the chat could be read",
    };
  }
  const since = readCodexSinceLastTyped(read.lines);
  if (!since) return { outcome: "no-typed-message", text };

  let last: LastHold | null | "unknown" = "unknown";
  let problem: string | undefined;
  try {
    last = deps.store.read(input.session_id);
  } catch (err) {
    problem = `could not read the record of holds: ${messageOf(err)}`;
  }

  const decision = decideCodex({
    message: { text, asked: since.asked, stretch: since.stretch, calls: since.calls },
    last,
    continued,
  });
  const at = new Date(deps.nowMs).toISOString();
  let next: LastHold | undefined;
  if (decision.outcome === "hold" && deps.holdEnabled && decision.judgement) {
    next = {
      stretch: since.stretch,
      kind: decision.judgement.finding.kind,
      at,
      followedUp: false,
    };
  } else if (last !== null && last !== "unknown" && (decision.afterHold || last.pendingStep)) {
    next = { ...last, followedUp: true };
    delete next.pendingStep;
  }
  if (next) {
    try {
      deps.store.write(input.session_id, next);
    } catch (err) {
      problem = `could not write the record of holds: ${messageOf(err)}`;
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

function logCodex(
  input: CodexHookPayload,
  looked: Looked,
  channel: string,
  deps: CodexHandedBackWorkDeps
): void {
  const finding = looked.decision?.judgement?.finding;
  const judgedText = elideQuotedAndCodeContexts(looked.text);
  const suppressionReasons: string[] = [];
  if (looked.outcome === "passed" && looked.decision?.judgement?.pass) {
    suppressionReasons.push(looked.decision.judgement.pass);
  }
  if (looked.outcome === "held-before" || looked.outcome === "transcript-unreadable") {
    suppressionReasons.push(looked.outcome);
  }
  deps.logEvaluation(
    {
      source: "live",
      channel,
      timestamp: new Date(deps.nowMs).toISOString(),
      session_id: input.session_id,
      stop_hook_active: input.stop_hook_active === true,
      stretch: looked.stretch,
      outcome: looked.outcome,
      held: looked.outcome === "hold" && deps.holdEnabled,
      matches: (finding?.phrases ?? []).slice(0, MAX_LOGGED_PHRASES).map((phrase) => ({
        family: finding?.kind,
        phrase: truncateToRenderedLength(phrase, MAX_LOGGED_PHRASE_CHARS),
      })),
      matchCount: finding?.phrases.length ?? 0,
      suppressionReasons,
      ...(looked.problem ? { problem: looked.problem } : {}),
      ...captureFields(judgedText),
    },
    input.cwd
  );
}

export function runCodexStop(
  input: CodexHookPayload,
  overrides: Partial<CodexHandedBackWorkDeps> = {}
): { decision: "block"; reason: string } | null {
  const deps = { ...defaultCodexDeps(), ...overrides };
  if (input.agent_id) return null;
  try {
    const read = readCodexLines(input.transcript_path, deps.readFile, deps.transcriptLines);
    const text = read.problem
      ? (input.last_assistant_message ?? "")
      : readCodexClosingText(read.lines, input.last_assistant_message);
    const looked = lookCodex(input, text, input.stop_hook_active === true, deps);
    logCodex(input, looked, "codex-stop", deps);
    const finding = looked.decision?.judgement?.finding;
    if (looked.outcome === "hold" && deps.holdEnabled && finding) {
      return { decision: "block", reason: renderHold(finding) };
    }
    return null;
  } catch (err) {
    deps.logEvaluation(
      {
        source: "live",
        channel: "codex-stop",
        timestamp: new Date(deps.nowMs).toISOString(),
        session_id: input.session_id,
        outcome: "transcript-unreadable",
        held: false,
        problem: messageOf(err),
      },
      input.cwd
    );
    return null;
  }
}

export function runCodexPreToolUse(
  input: CodexHookPayload,
  overrides: Partial<CodexHandedBackWorkDeps> = {}
): {
  hookSpecificOutput: {
    hookEventName: "PreToolUse";
    permissionDecision: "deny";
    permissionDecisionReason: string;
  };
} | null {
  const deps = { ...defaultCodexDeps(), ...overrides };
  if (input.agent_id) return null;
  const tool = input.tool_name;
  if (typeof tool !== "string" || !CODEX_MESSAGE_TOOL_SET.has(tool)) return null;
  try {
    const text = messageToolJudgedText(tool, input.tool_input ?? {});
    const looked = lookCodex(input, text, false, deps);
    logCodex(input, looked, "codex-pretooluse", deps);
    const finding = looked.decision?.judgement?.finding;
    if (looked.outcome === "hold" && deps.holdEnabled && finding) {
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: renderHold(finding),
        },
      };
    }
    return null;
  } catch (err) {
    deps.logEvaluation(
      {
        source: "live",
        channel: "codex-pretooluse",
        timestamp: new Date(deps.nowMs).toISOString(),
        session_id: input.session_id,
        outcome: "transcript-unreadable",
        held: false,
        problem: messageOf(err),
      },
      input.cwd
    );
    return null;
  }
}

if (import.meta.main) {
  let output: unknown = null;
  try {
    const input = (await Bun.stdin.json()) as CodexHookPayload;
    if (input.hook_event_name === "Stop") output = runCodexStop(input);
    else if (input.hook_event_name === "PreToolUse") output = runCodexPreToolUse(input);
  } catch {
    // intentional-swallow: an unreadable payload holds nothing.
    output = null;
  }
  if (output) process.stdout.write(JSON.stringify(output));
}
