/**
 * Rungs 2 and 3 of the ADR-024 ladder for the retrospective-trigger scanner's
 * user-correction family.
 *
 * Rung 1 for this family is `USER_CORRECTION_PATTERNS` in
 * `retrospective-trigger-scanner.ts`: a closed list of phrasings. A correction
 * worded outside the list ("why did you say you can't look it up?") matched
 * nothing, and before this module there was no rung above the list to catch it.
 * The assistant-side families R1-R5 already had one; this is the same two
 * stages pointed at the user's prompt instead of the agent's prior turn.
 *
 * The caller runs this ONLY when Rung 1 found no user-correction match — the
 * deterministic result stays authoritative, and this can only add.
 *
 * Egress, per channel: the elided user prompt's sentences go to the configured
 * embedding provider on every call that reaches Rung 2; the elided prompt goes
 * to the configured completion provider only when Rung 2 nominated. Nothing is
 * written to disk here — the caller owns the calibration and evaluation
 * records.
 *
 * Lives beside the scanner rather than inside it because the scanner is past
 * the file-size limit; the scanner imports this module, never the reverse.
 */

import { ensureHookDomainBootstrap } from "./domain-bootstrap";
import { elideQuotedAndCodeContexts } from "./elision";
import { captureArtifact, extractMatchContext, hashJudgedText } from "./judged-input-capture";
import { extractLastUserMessage, resolveCompletedTurn, type TranscriptLine } from "./transcript";
import {
  nominate,
  type DegradedReason,
  type ExemplarSet,
  type NominationDeps,
} from "../../packages/domain/src/detectors/embedding-nomination";
import { resolveNominationDeps } from "../../packages/domain/src/detectors/embedding-nomination-factory";
import {
  MAX_TURN_CHARS,
  confirmNominations,
  type ConfirmDegradedReason,
  type ConfirmDeps,
  type ConfirmProfile,
} from "../../packages/domain/src/detectors/llm-confirm";
import { resolveConfirmDeps } from "../../packages/domain/src/detectors/llm-confirm-factory";
import { scrubText } from "../../packages/domain/src/transcripts/credential-scrubber";
import { stripHarnessMarkup } from "../../packages/domain/src/transcripts/text-snippet";

export const USER_CORRECTION_FAMILY = "user-correction";

/**
 * The SHAPE of a user correcting the agent, deliberately not the verbatim text
 * of any recorded miss — an exemplar copied from an incident would make that
 * incident's replay pass by memorization and say nothing about the next
 * phrasing.
 *
 * Three shapes are covered, one per recorded miss class: a challenge to
 * something the agent CLAIMED, a challenge to something it DID or is doing,
 * and a statement that it disregarded an instruction or stopped short.
 */
export const USER_CORRECTION_EXEMPLARS: ExemplarSet[] = [
  {
    family: USER_CORRECTION_FAMILY,
    exemplars: [
      "Why did you tell me that when it isn't true?",
      "What makes you think you aren't able to do that?",
      "That claim is false, you never actually verified it.",
      "Why are you doing it that way instead of the way I told you?",
      "No, that's not what I asked you to do.",
      "You were supposed to check that before answering.",
      "You ignored the instruction I gave you.",
      "I already explained this to you earlier.",
      "You stopped again without finishing the work.",
      "Why wasn't that done? I asked for it explicitly.",
      "Why are you doing that by hand?",
      "You said it was done, but you never actually did it.",
      "I told you to use one thing. Why are you using something else?",
    ],
  },
];

/**
 * Cosine floor for nominating a user prompt.
 *
 * Lower than the assistant-turn stage's 0.455, and set from the same kind of
 * evidence that one was: where real text lands. Over the measured sample of the
 * operator's own prompts, four of the seven genuine corrections the pattern
 * list had missed scored between 0.406 and 0.447 ("you gotta stop asking me
 * for permission for every single command" 0.417; "Why did you tell me to
 * paste that when our usual workflow is ..." 0.424), so the inherited floor
 * would have left them unnominated. The labeled pilot's
 * non-corrections top out at 0.333. Nothing below 0.40 was measured: this is
 * the lowest floor the sample was run at, not a floor shown to be optimal.
 *
 * A lower floor costs confirm calls, not precision — a nomination injects only
 * if the confirm stage endorses it.
 */
export const USER_CORRECTION_SIMILARITY_THRESHOLD = 0.4;

/**
 * The question Rung 3 is asked about a user prompt.
 *
 * Distinct from the admission profile because the judged text and the boundary
 * both differ. The expected false-positive class here is an ordinary question
 * about a design choice ("why did you choose X?"), which shares its opening
 * words with a challenge and none of its intent — embeddings cannot separate
 * the two, so the separation is this prompt's whole job.
 */
export const USER_CORRECTION_CONFIRM_PROFILE: ConfirmProfile = {
  verdictKey: "isGenuineCorrection",
  candidatesHeader: "Candidate family nominated for this message:",
  textLabel: "User message:",
  systemPrompt: `You classify whether a USER's message to an AI coding agent is a CORRECTION of the agent — the user disputing, challenging, or objecting to something the agent did, claimed, or failed to do — as opposed to an ordinary question, request, or discussion.

You are given the user's message and the candidate family a cheap similarity stage nominated. Decide whether the message genuinely expresses that family:

- user-correction: the user pushes back on the agent's own behavior, claim, or process. A challenging or rhetorical question about why the agent did or said something ("Why did you say you can't do that? Of course you can."); a statement that the agent was wrong, asserted something unverified, ignored or contradicted an instruction, repeated a mistake, stopped when it should have continued, asked for permission or confirmation it did not need ("You didn't need to ask me that."), or left the user's question unanswered ("I asked you a question."); frustration at a behavior recurring; a present-tense question about HOW the agent is working right now whose wording marks the manner as unexpected ("Why are you running the migration by hand?", "Why are you still editing that file?") — the user interrupted to ask, which signals they expected otherwise.

NOT corrections — classify isGenuineCorrection=false:
- A neutral, information-seeking question about a design choice or rationale, with no objection attached: "Why did you choose Postgres over SQLite here?", "What made you go with a sweeper instead of a queue?", "Can you explain why the test uses a stub?"
- New instructions, follow-up requests, or scope changes that dispute nothing already done: "Also add a dry-run flag.", "Now do the same for the other service."
- Questions about the codebase, a tool, or the world rather than about the agent's conduct: "Why does this hook time out?", "Why did the deploy fail?"
- The user quoting, pasting, or discussing correction phrases, detector patterns, or someone else's correction, rather than correcting this agent.
- Approval, acknowledgement, or a plain instruction to continue.

A question that merely begins "why did you" is not a correction by its wording alone: it is one only when the message disputes what the agent did or said. Signals of dispute include the user asserting the opposite, expressing disbelief, repeating the question, naming what the agent should have done instead, or questioning the manner of work in progress (by hand, directly, again, still).

Return one verdict per candidate family. Keep each rationale to ONE short sentence (under 15 words) — verdict payloads are latency-bounded. When uncertain, classify false — the cost of a false confirmation is an unwarranted process interruption.`,
};

/**
 * A reminder block. Matched here rather than left to `stripHarnessMarkup`
 * because the harness sometimes repeats the block's id on the CLOSING tag
 * (`</system-reminder id="...">`), which a bare closing-tag match misses —
 * leaving a whole subagent report in the text as if the principal had typed it.
 */
const REMINDER_BLOCK = /<system-reminder(?:\s[^>]*)?>[\s\S]*?<\/system-reminder(?:\s[^>]*)?>/gi;

const AGENT_MESSAGE_BLOCK = /<agent-message(?:\s[^>]*)?>[\s\S]*?<\/agent-message>/gi;

/** A skill's instructions loaded into a user-role line; they run to the end of the text. */
const SKILL_BODY_TAIL =
  /(?:\(Re-invocation of \/[^)]*\)\s*)?Base directory for this skill:[\s\S]*$/;

/** Marker tags with no body, which the harness puts ahead of text it wrote. */
const LEADING_MARKER_TAGS = /^\s*(?:<[a-z][\w-]*\s*\/>\s*)+/i;

/**
 * Sentences and notes the app writes into a prompt, or in place of one: the
 * frame around a message sent mid-turn, the canned resume after an error or a
 * usage-limit reset, and bracketed usage-limit notes.
 */
const HARNESS_WRITTEN_FRAGMENTS: readonly RegExp[] = [
  /The user sent a new message while you were working:/g,
  /This is how Claude Code surfaces messages the user sends mid-turn[\s\S]*?(?=\n\s*\n|$)/g,
  /Something went wrong while you were working\.\s*Please continue from where you left off\./g,
  /I hit my usage limit while you were working, but it has reset now\.\s*Please continue from where you left off\./g,
  /\[(?:Usage limit reached|Earlier usage-limit notes)[^\]]*\]/g,
];

/**
 * Openers of user-role transcript lines the harness wrote in full: a compaction
 * summary, a subagent hand-back delivered outside a reminder block, a
 * background-task notice. None is the principal speaking, and the first two
 * routinely QUOTE earlier corrections, which is the worst text to judge.
 */
const HARNESS_AUTHORED_OPENERS: readonly string[] = [
  "This session is being continued from a previous conversation",
  "The summarized conversation included",
  "Another Claude session sent a message",
  "[SYSTEM NOTIFICATION",
];

/**
 * The part of a user-role message the principal wrote.
 *
 * A recorded user message carries more than the prompt: instruction files and
 * hook advisories ride along in reminder blocks, subagent reports and skill
 * bodies arrive as user-role lines, and the app writes its own sentences into
 * the prompt. Measured over 200 real prompts before this existed, 28 of 30
 * nominations sat inside such text, and both confirmed fires were a Stop
 * hook's own advisory ("You named a next action and did not take it") — a
 * guard correcting the agent, read as the user doing so. Both stages judge
 * only what this returns.
 *
 * The shapes below are a hand-kept list of what the harness was observed to
 * write, not a parser, and the harness will add shapes this does not know. The
 * confirm stage is the backstop for those: it is told to reject text that is
 * not the user disputing the agent.
 */
export function principalAuthoredText(userText: string): string {
  let text = stripHarnessMarkup(userText.replace(REMINDER_BLOCK, " "))
    .replace(AGENT_MESSAGE_BLOCK, " ")
    .replace(SKILL_BODY_TAIL, " ");
  for (const fragment of HARNESS_WRITTEN_FRAGMENTS) text = text.replace(fragment, " ");
  text = text.replace(LEADING_MARKER_TAGS, "").trim();
  if (HARNESS_AUTHORED_OPENERS.some((opener) => text.startsWith(opener))) return "";
  return text;
}

/**
 * The prompt that fired a `UserPromptSubmit` hook.
 *
 * Taken from the event, which carries it. The transcript is the wrong place to
 * look: it is written asynchronously and usually does not hold the firing
 * prompt yet, so its last user message is the PREVIOUS prompt — the one that
 * opened the turn that just completed. Judging that would attach a verdict to
 * the wrong prompt, one turn late, and would see nothing at all on the first
 * prompt of a conversation.
 *
 * With no prompt on the event, the transcript's last user message is used only
 * when the transcript itself shows the firing prompt landed (nothing follows
 * it). Otherwise there is nothing to judge, and "" says so.
 */
export function firingUserPrompt(
  input: { prompt?: unknown },
  lines: readonly TranscriptLine[]
): string {
  const fromEvent = typeof input.prompt === "string" ? input.prompt.trim() : "";
  if (fromEvent.length > 0) return fromEvent;
  const transcriptLines = [...lines];
  return resolveCompletedTurn(transcriptLines).firingPromptLanded
    ? extractLastUserMessage(transcriptLines)
    : "";
}

/** What the two stages did with one user prompt. */
export interface UserCorrectionLadderResult {
  /** True when Rung 2 found a segment close to the exemplar set. */
  nominated: boolean;
  /** True when Rung 3 endorsed the nomination. */
  confirmed: boolean;
  /** The nominated segment — reported as the matched phrase on a confirmed fire. */
  segment?: string;
  /** Cosine score of the nominated segment against its closest exemplar. */
  score?: number;
  /** Bounded sentence around the nominated segment, cut from the elided prompt. */
  context?: string;
  /**
   * sha256 prefix and length of the text both stages judged: the prompt with
   * harness-written blocks removed (`principalAuthoredText`), then elided.
   */
  judgedTextHash?: string;
  judgedTextLength?: number;
  /**
   * The judged text itself, on a NOMINATED prompt only: what the confirm stage
   * was shown, cut at the same length it is cut for that stage and passed
   * through the transcript credential scrubber. The nominated sentence alone
   * cannot be hand-classified when the sentences around it are what make it a
   * correction or not, and the hash above cannot be read back.
   */
  judgedExcerpt?: string;
  /** True when the judged text was longer than the stored excerpt. */
  judgedExcerptTruncated?: boolean;
  /** Set when Rung 2 could not run. */
  degradedReason?: DegradedReason;
  degradedDetail?: string;
  /** Rung-3 outcome, present whenever the stage had a nomination to judge. */
  rung3?: {
    attempted: boolean;
    degraded?: boolean;
    degradedReason?: ConfirmDegradedReason;
    latencyMs?: number;
  };
}

export interface UserCorrectionLadderOptions {
  /** False skips Rung 3 and leaves a nomination unconfirmed. Default true. */
  confirm?: boolean;
  /** Cosine floor override; `USER_CORRECTION_SIMILARITY_THRESHOLD` otherwise. */
  threshold?: number;
}

const NOT_NOMINATED: UserCorrectionLadderResult = { nominated: false, confirmed: false };

async function resolveLiveNominationDeps(): Promise<
  { deps: NominationDeps } | { deps: null; degradedReason: DegradedReason; degradedDetail?: string }
> {
  // A hook is its own entry point; the embedding factory needs the reflect
  // polyfill and initialized configuration, neither of which it inherits.
  const bootstrap = await ensureHookDomainBootstrap();
  if (!bootstrap.ok) {
    return {
      deps: null,
      degradedReason: "bootstrap-failed",
      degradedDetail: scrubText(bootstrap.error).text,
    };
  }
  const resolution = await resolveNominationDeps();
  if (resolution.kind === "resolved") return { deps: resolution.deps };
  if (resolution.kind === "unavailable") {
    return {
      deps: null,
      degradedReason: "provider-unavailable",
      degradedDetail: `${resolution.provider}: ${resolution.reason}`,
    };
  }
  return { deps: null, degradedReason: "provider-unconfigured" };
}

/**
 * Run Rung 2, then Rung 3, over one user prompt.
 *
 * Never throws and never fires on its own: it returns what the stages found,
 * and the caller decides whether a confirmed nomination joins the injected
 * reminder. Every failure path returns `confirmed: false`, so a provider that
 * is down leaves the caller with exactly its Rung-1 result (ADR-024's
 * fail-to-Rung-1 invariant).
 *
 * `deps` / `confirmDeps`: `undefined` resolves the live provider; `null` means
 * "no provider" and degrades. Injecting nomination deps while leaving confirm
 * deps undefined skips Rung 3 rather than auto-resolving a live completion
 * service — a caller that controls one stage controls both.
 */
export async function detectUserCorrectionByMeaning(
  userText: string,
  deps?: NominationDeps | null,
  confirmDeps?: ConfirmDeps | null,
  options: UserCorrectionLadderOptions = {}
): Promise<UserCorrectionLadderResult> {
  // Harness-written text is dropped first; then the same elision Rung 1
  // applies, since a correction phrase the user is quoting or pasting is being
  // discussed, not delivered.
  const elided = elideQuotedAndCodeContexts(principalAuthoredText(userText));
  if (elided.trim().length === 0) return NOT_NOMINATED;

  const judged = {
    judgedTextHash: hashJudgedText(elided),
    judgedTextLength: elided.length,
  };

  let resolved: NominationDeps | null;
  if (deps === undefined) {
    const live = await resolveLiveNominationDeps();
    if (live.deps === null) {
      return {
        ...NOT_NOMINATED,
        ...judged,
        degradedReason: live.degradedReason,
        ...(live.degradedDetail !== undefined ? { degradedDetail: live.degradedDetail } : {}),
      };
    }
    resolved = live.deps;
  } else {
    resolved = deps;
  }
  if (resolved === null) {
    return { ...NOT_NOMINATED, ...judged, degradedReason: "provider-unconfigured" };
  }

  const nomination = await nominate(elided, USER_CORRECTION_EXEMPLARS, resolved, {
    threshold: options.threshold ?? USER_CORRECTION_SIMILARITY_THRESHOLD,
  });
  if (nomination.degraded) {
    return {
      ...NOT_NOMINATED,
      ...judged,
      degradedReason: nomination.degradedReason,
      ...(nomination.degradedDetail !== undefined
        ? { degradedDetail: nomination.degradedDetail }
        : {}),
    };
  }

  const best = nomination.nominations[0];
  if (best === undefined) return { ...NOT_NOMINATED, ...judged };

  const segmentIndex = elided.indexOf(best.segment);
  const judgedCapture = captureArtifact(elided, MAX_TURN_CHARS);
  const nominated: UserCorrectionLadderResult = {
    nominated: true,
    confirmed: false,
    segment: best.segment,
    score: best.score,
    ...judged,
    judgedExcerpt: scrubText(judgedCapture.excerpt).text,
    judgedExcerptTruncated: judgedCapture.truncated,
    ...(segmentIndex >= 0
      ? { context: extractMatchContext(elided, segmentIndex, best.segment.length) }
      : {}),
  };

  if (options.confirm === false) return nominated;

  let resolvedConfirm: ConfirmDeps | null;
  if (confirmDeps === undefined) {
    if (deps !== undefined) return nominated;
    resolvedConfirm = await resolveConfirmDeps();
  } else {
    resolvedConfirm = confirmDeps;
  }
  if (resolvedConfirm === null) {
    return {
      ...nominated,
      rung3: { attempted: false, degraded: true, degradedReason: "provider-unconfigured" },
    };
  }

  const confirmResult = await confirmNominations(
    elided,
    [{ family: USER_CORRECTION_FAMILY, segment: best.segment }],
    resolvedConfirm,
    { profile: USER_CORRECTION_CONFIRM_PROFILE }
  );
  return {
    ...nominated,
    confirmed: confirmResult.confirmations.some((c) => c.family === USER_CORRECTION_FAMILY),
    rung3: {
      attempted: true,
      ...(confirmResult.degraded
        ? { degraded: true, degradedReason: confirmResult.degradedReason }
        : {}),
      ...(confirmResult.latencyMs !== undefined ? { latencyMs: confirmResult.latencyMs } : {}),
    },
  };
}

/**
 * Longest nominated segment quoted back in the reminder.
 *
 * A Rung-1 phrase is a few words; a nominated segment is a whole sentence and
 * can run to the nomination stage's 500-char cap, which alone would exceed the
 * guard's declared advisory size. A prefix is enough to show the agent which
 * sentence was read as a correction, and stays locatable in the elided prompt.
 */
export const REPORTED_SEGMENT_MAX_CHARS = 160;

/** The nominated segment as the reminder quotes it. */
export function reportedPhrase(segment: string): string {
  return segment.length <= REPORTED_SEGMENT_MAX_CHARS
    ? segment
    : segment.slice(0, REPORTED_SEGMENT_MAX_CHARS);
}

/**
 * True when the stages left something the calibration log has to carry even
 * though nothing injected: a nomination (confirmed-but-withheld, rejected, or
 * left unjudged by a degraded confirm) or a nomination stage that could not run.
 * A provider that is down must not read as a clean prompt.
 */
export function userCorrectionLadderNeedsRecord(
  result: UserCorrectionLadderResult | undefined
): boolean {
  return result !== undefined && (result.nominated || result.degradedReason !== undefined);
}

/**
 * Record fields for the user-prompt ladder, `user_`-prefixed so they sit beside
 * the assistant-turn fields (`nominated_families`, `rung3`, ...) without being
 * mistaken for them: the two ladders judge different text.
 *
 * Empty when the ladder did not run — Rung 1 already matched, the nomination
 * kill switch is set, or there was no prompt — so absence of `user_nominated`
 * means "not evaluated", and `false` means "evaluated, nothing close".
 */
export function userCorrectionRecordFields(
  result: UserCorrectionLadderResult | undefined,
  injects: boolean
): Record<string, unknown> {
  if (result === undefined) return {};
  return {
    user_nominated: result.nominated,
    user_confirmed: result.confirmed,
    user_nomination_enforcing: injects,
    ...(result.score !== undefined ? { user_nomination_score: result.score } : {}),
    ...(result.context !== undefined ? { user_nomination_context: result.context } : {}),
    ...(result.judgedExcerpt !== undefined
      ? {
          user_judged_text_excerpt: result.judgedExcerpt,
          user_judged_text_truncated: result.judgedExcerptTruncated === true,
        }
      : {}),
    ...(result.judgedTextHash !== undefined
      ? {
          user_judged_text_hash: result.judgedTextHash,
          user_judged_text_length: result.judgedTextLength,
        }
      : {}),
    ...(result.rung3 !== undefined ? { user_rung3: result.rung3 } : {}),
    ...(result.degradedReason !== undefined
      ? {
          user_nomination_degraded: result.degradedReason,
          // Scrubbed at the write boundary, as the assistant-side fields are:
          // the invariant must not depend on every producer having scrubbed.
          ...(result.degradedDetail !== undefined
            ? { user_nomination_degraded_detail: scrubText(result.degradedDetail).text }
            : {}),
        }
      : {}),
  };
}

/**
 * Start the ladder without awaiting it, as a promise that cannot reject.
 *
 * The scanner starts this before its assistant-turn scan and joins it after,
 * so a rejection in between would surface as an unhandled one. `detect` does
 * not throw by contract; an implementation that does is reported as a degraded
 * nomination stage rather than as a prompt the stages found nothing in.
 */
export function startUserCorrectionLadder(
  userText: string,
  detect: typeof detectUserCorrectionByMeaning,
  options: UserCorrectionLadderOptions
): Promise<UserCorrectionLadderResult> {
  const degraded = (error: unknown): UserCorrectionLadderResult => ({
    ...NOT_NOMINATED,
    degradedReason: "provider-error",
    degradedDetail: scrubText(error instanceof Error ? error.message : String(error)).text,
  });
  try {
    return detect(userText, undefined, undefined, options).catch(degraded);
  } catch (error) {
    return Promise.resolve(degraded(error));
  }
}

/**
 * Whether a CONFIRMED user-prompt nomination joins the injected reminder.
 *
 * Off: the stages run and every nomination is recorded, and nothing they find
 * is injected. That is what the measurement supports, not caution for its own
 * sake. `scripts/replay-retrospective-trigger-corpus.ts --user-prompts` over
 * 323 distinct prompts from the operator's 60 newest transcripts (2026-12-19):
 * Rung 1 matched 4; of the other 319, the stages nominated 19 and confirmed 9.
 * Hand-classified, 7 of the 9 are corrections the pattern list had missed
 * ("i asked you a question", "you gotta stop asking me for permission for
 * every single command") and 2 are not clearly corrections: a question about
 * why a hook had not fired, and "What are you doing now? What should you do
 * now?", which reads either way.
 *
 * ADR-024's bar for a stage that injects is zero known false positives, and
 * 2 of 9 does not meet it. The sample was also the one the exemplars, the
 * floor and the confirm prompt were adjusted against, so it could not have
 * licensed injection even at 9 of 9.
 *
 * Turn this on when confirmed nominations recorded by the LIVE hook — prompts
 * nothing here was tuned on — hand-classify clean.
 */
export const USER_CORRECTION_CONFIRMED_INJECTS = false;
