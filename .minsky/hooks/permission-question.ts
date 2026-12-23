// A turn that ends with a needless permission question (mt#6190).
//
// Library for the `permission-question` arm of `turn-end-untaken-action-scan`.
// It decides three things about the text that ends a turn, and nothing else:
//
//   1. Does it end with a question that asks for permission ("May I …?",
//      "Shall I …?", "Want me to …?")? A question in the middle of a long
//      message is out of scope.
//   2. Is it a real question? Money, live data, deleting for good, accounts,
//      scope, a protection, taste or naming, a yes the app itself demands, a
//      choice between alternatives, and any question whose text names its
//      downside all pass.
//   3. What the agent is told when it is sent back.
//
// The test and the list of what still needs a question are those of mt#6154
// (`asks.create` refuses a permission question that names no downside).
// `RESERVED_SUBJECTS` below is a COPY of that change's list: a hook cannot
// import from `src/adapters`, and mt#6154 was not on main when this was
// written. Change both together.
//
// No I/O, no clock, no state: every function is pure, so an error here can
// only be a thrown exception, which the caller turns into "send nothing".
//
// @see .minsky/hooks/turn-end-untaken-action-scan.ts — the guard this arm rides on
// @see docs/architecture/hooks/turn-end-untaken-action-scan.md — the hook's page
// @see mt#6154 — the same test in the ask tool and in the rule text

import { elideQuotedAndCodeContexts } from "./elision";
import { findToolUseInputs } from "./transcript";
import type { TranscriptLine } from "./transcript";

/** Match family the arm reports under, in calibration records and the reminder. */
export const PERMISSION_QUESTION_FAMILY = "permission-question";

/** The desktop app's tool that ends a turn with a recap and, optionally, a question. */
export const WRAP_UP_TOOL = "mcp__ccd_turn__wrap_up";

/** Field of {@link WRAP_UP_TOOL}'s input that carries the question. */
const WRAP_UP_QUESTION_FIELD = "ask";

export type PermissionQuestionSource = "closing-text" | "wrap-up-ask";

export interface PermissionQuestionVerdict {
  /** Where the question was found. */
  source: PermissionQuestionSource;
  /** The permission phrase that matched ("May I", "Want me to"). */
  phrase: string;
  /** The question sentence, trimmed. Kept for the calibration record. */
  question: string;
  /** Why this is a real question. Empty means: send it back. */
  passReasons: string[];
  /** The question is about merging, reading or reviewing a pull request. */
  aboutPullRequest: boolean;
}

// ---------------------------------------------------------------------------
// Where the turn ends
// ---------------------------------------------------------------------------

/**
 * Most text that may follow the last question mark and still leave the
 * question as the turn's end: a short recommendation ("I would."), a
 * sign-off, a link. Past this, the question sits in the middle of the message.
 */
export const MAX_TRAILER_CHARS = 120;

/** How far back from the end a question may sit and still be read. */
export const QUESTION_WINDOW_CHARS = 400;

interface QuestionSentence {
  /** Index of the sentence's first character in the scanned text. */
  start: number;
  /** Index one past the question mark. */
  end: number;
  text: string;
}

function sentenceStart(text: string, index: number): number {
  for (let i = index - 1; i >= 0; i--) {
    const ch = text[i];
    if (ch === undefined) break;
    if (ch === "\n" || ch === "!" || ch === "?") return i + 1;
    // A period ends a sentence only before whitespace: "v1.2" and "#12.3" do not.
    if (ch === "." && /\s/.test(text[i + 1] ?? " ")) return i + 1;
  }
  return 0;
}

function questionSentences(scanned: string, from: number): QuestionSentence[] {
  const found: QuestionSentence[] = [];
  for (let i = Math.max(0, from); i < scanned.length; i++) {
    if (scanned[i] !== "?") continue;
    const start = sentenceStart(scanned, i);
    found.push({ start, end: i + 1, text: scanned.slice(start, i + 1) });
  }
  return found;
}

/** `count` sentences before `start`, plus nothing else. */
function leadSentences(scanned: string, start: number, count: number): string {
  let from = start;
  for (let n = 0; n < count && from > 0; n++) {
    // Step over the boundary character and any whitespace before it.
    let probe = from - 1;
    while (probe > 0 && /\s/.test(scanned[probe] ?? "")) probe--;
    from = sentenceStart(scanned, probe);
  }
  return scanned.slice(from, start);
}

// ---------------------------------------------------------------------------
// Is it a permission question?
// ---------------------------------------------------------------------------

const PERMISSION_PATTERNS: ReadonlyArray<RegExp> = [
  /\b(?:may|shall|should|can|could)\s+I\b(?!\s+(?:help|assist|get\s+you)\b)/i,
  /\b(?:do\s+you\s+)?want\s+me\s+to\b/i,
  /\bwould\s+you\s+like\s+me\s+to\b/i,
  /\b(?:is\s+it|are\s+you|is\s+that)\s+(?:ok(?:ay)?|all\s+right|alright|fine)\s+(?:if|to|with)\b/i,
  /\bok(?:ay)?\s+(?:if\s+I|for\s+me\s+to|to\s+(?:proceed|merge|go|start|continue))\b/i,
  /\b(?:mind|all\s+right|alright)\s+if\s+I\b/i,
  /\b(?:do\s+I\s+have|have\s+I\s+got|do\s+I\s+need|need)\s+your\s+(?:ok(?:ay)?|permission|go-?ahead|approval|sign-?off|blessing|yes)\b/i,
  /\b(?:permission|approval|go-?ahead|green\s+light)\s+to\b/i,
  /\bam\s+I\s+(?:cleared|allowed|free|ok(?:ay)?)\s+to\b/i,
  /\b(?:go\s+ahead|proceed)\b[^.!?]{0,60}\?/i,
];

/** "What should I …", "How can I …": a question about content, not about leave. */
const WH_LEAD = /\b(?:what|which|how|where|when|who|whom|why)\b/i;

/**
 * An "or" whose second half only means "not now": "or should I leave it
 * open", "or wait". It offers no second course, so the question is still a
 * yes-or-no about the first half.
 */
const NULL_ALTERNATIVE =
  /^\s*(?:(?:should|shall|would\s+you\s+rather|do\s+you\s+want\s+me\s+to)\s*(?:I\s+)?(?:just\s+)?)?(?:not\b|no\b|leave\b|hold\b|wait\b|keep\b|skip\b|stay\b|do\s+nothing\b|let\s+it\b|later\b)/i;

function namesRealAlternative(question: string): boolean {
  const parts = question.split(/\bor\b/i);
  if (parts.length < 2) return false;
  const alternative = parts[parts.length - 1] ?? "";
  return !NULL_ALTERNATIVE.test(alternative);
}

function permissionPhrase(question: string): string | undefined {
  for (const pattern of PERMISSION_PATTERNS) {
    const match = pattern.exec(question);
    if (!match) continue;
    if (WH_LEAD.test(question.slice(0, match.index))) continue;
    return match[0].replace(/\s+/g, " ").trim();
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Subjects that still need a question (copy of mt#6154's list)
// ---------------------------------------------------------------------------

const RESERVED_SUBJECTS: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  {
    label: "deleting for good",
    pattern:
      /\bdelet|\berase|\bwipe|\bpurge|\bfor good\b|\bpermanent|\bcannot be undone|\bdrop (the )?(table|database|column)/i,
  },
  {
    label: "keys or credentials",
    pattern:
      /\b(access|api|secret|private|recovery|signing|backup) key\b|\bkeys?\b|\btokens?\b|\bpasswords?\b|\bcredentials?\b|\bsecrets?\b/i,
  },
  {
    label: "accounts or sign-ins",
    pattern:
      /\bsign(ing|s|ed)?[- ]?(in|up)\b|\blog(ging|s|ged)?[- ]?in\b|\baccounts?\b|\bsubscription|\bvendor/i,
  },
  {
    label: "GitHub or something people outside can see",
    pattern:
      /\bgithub\b|\bpublic(ly)? (page|site|repo|repository|address|post|release|registry|profile|web)|\bpublish/i,
  },
  {
    label: "live data",
    pattern: /\b(live|production|prod)\b|\bmigrations?\b/i,
  },
  {
    label: "money or usage",
    pattern:
      /\$\s?\d|\bdollars?\b|\bpaid\b|\bpay(s|ing)?\b|\bcosts? (you |us )?(about |around |roughly |up to )?[$\d]|\bspend(s|ing)? |\bbill(ed|ing)\b|\bpurchase|\bmetered\b|\busage reset|\b(use|uses|using|spend|spends|spending) (a|one|the|your|my)( \w+)? reset\b/i,
  },
  {
    label: "a protection",
    pattern:
      /\bbypass|\boverride|\bskip\w* (the |a |its )?(review|check|guard|gate|hook|queue)|\bwithout (the |a )?(review|check|guard)|\b(disabl|weaken|switch(es|ing)? off|turn(s|ing)? off)\w* (the |a )?(guard|check|hook|protection|alert|gate)/i,
  },
  { label: "scope", pattern: /\bscope\b/i },
];

/** Link targets name hosts, not subjects: a link to a commit is not a question about GitHub. */
const LINK_TARGET = /\]\([^)]*\)|\bhttps?:\/\/\S+|\b[a-z]+:\/\/\S+/gi;

/** "nothing is deleted", "no production change": the clause says the subject is NOT touched. */
const NEGATED_CLAUSE = /\b(nothing|not|no|never)\b[^.;,:\n]{0,25}/gi;

function reservedSubjects(text: string): string[] {
  const cleaned = text.replace(LINK_TARGET, " ").replace(NEGATED_CLAUSE, " ");
  return RESERVED_SUBJECTS.filter(({ pattern }) => pattern.test(cleaned)).map(({ label }) => label);
}

/** A choice of taste or naming is the principal's. */
const TASTE_OR_NAMING: ReadonlyArray<RegExp> = [
  /\b(?:nam(?:e|es|ed|ing)|renam\w+|call\s+(?:it|this|them|that))\b/i,
  /\b(?:wording|phrasing|tone|colou?rs?|fonts?|logo|tagline|headline|aesthetic)\b/i,
  /\byour\s+(?:taste|preference)\b|\bdo\s+you\s+prefer\b|\bwould\s+you\s+prefer\b/i,
];

/**
 * Steps for which the app itself asks for the user's yes, whatever the agent
 * thinks of them: closing another chat, sending a message in the user's name,
 * buying, downloading, accepting terms, changing settings, and the destructive
 * git and deploy steps.
 */
const APP_DEMANDS_A_YES: ReadonlyArray<RegExp> = [
  // Another chat: archiving, deleting, stopping it.
  /\b(?:archiv|unarchiv)\w*\b/i,
  /\b(?:delet|clos|stop|end)\w*\b[^.!?]{0,40}\b(?:chat|session|conversation|thread)s?\b/i,
  // A message in the user's name.
  /\bsend\w*\b[^.!?]{0,60}\b(?:e-?mail|message|reply|dm|invite|invitation|draft|to\s+\S+@\S+)|\breply\s+to\b/i,
  /\b(?:post|comment)\w*\b[^.!?]{0,30}\b(?:public|publicly|on\s+(?:slack|x|twitter|linkedin|the\s+issue|the\s+forum))\b/i,
  /\b(?:buy|order|check\s*out|subscribe)\b/i,
  /\bdownload\w*\b|\b(?:un)?install\w*\b/i,
  /\b(?:accept|agree\s+to)\b[^.!?]{0,30}\b(?:terms|agreement|cookies?|consent)\b/i,
  // Settings and standing configuration, of the app or of the user's machine.
  /\b(?:settings?|config(?:uration)?s?|preferences?|permission\s+mode|auto\s+mode|memory\s+limit|effort)\b/i,
  /\b(?:hourly|daily|weekly|nightly|recurring|scheduled?|cron|every\s+(?:\w+\s+)?(?:minutes?|hours?|days?|weeks?))\b/i,
  /\b(?:on\s+(?:this|your)\s+(?:mac|machine|computer|laptop|phone)|your\s+(?:files|mac|machine|computer|laptop|phone|desktop|inbox|calendar))\b/i,
  /\b(?:restart|relaunch|quit)\w*\b[^.!?]{0,30}\b(?:docker|app|claude|chrome|browser|mac|computer|machine)\b|\brelaunch\w*\b/i,
  // Processes that may not be the agent's own.
  /\b(?:stop|kill|terminat)\w*\b[^.!?]{0,40}\bprocess(?:es)?\b/i,
  // Destructive git and deploy steps.
  /\bforce[\s-]?push|\breset\s+--hard|\brm\s+-rf\b/i,
  /\b(?:deploy|release|roll\s*back|revert)\w*\b/i,
];

/**
 * Words for a change of scope that the copied list's bare "scope" misses, and
 * objects on GitHub that people outside can see.
 */
const SCOPE_CHANGE = /\b(?:widen|broaden|expand|extend|narrow|descope|re-?scope)\w*\b/i;
const OUTSIDE_VISIBLE = /\bmilestones?\b|\bbranch\s+protection\b|\brepo(?:sitory)?\s+settings\b/i;

/** A rule or default that later turns inherit is the principal's to set. */
const STANDING_RULE = /\b(?:rules?|polic(?:y|ies)|defaults?|conventions?)\b/i;

/** The question also gives the user something to do: only they can settle it. */
const NEEDS_THE_USER =
  /\b(?:and|then|while|so)\s+you\s+(?:tell|do|run|merge|restart|approve|handle|take|pick|check|confirm|decide)\b/i;

/**
 * The sentence opens with a question of fact and only then asks for leave
 * ("Does the link open, and should I …?"). The first half needs an answer.
 */
const FACT_QUESTION_LEAD =
  /^\W*(?:does|do|did|is|are|was|were|has|have|can\s+you|could\s+you|will|would)\b(?!\s+(?:you\s+(?:want|like|mind)|it\s+(?:ok|okay|all\s+right|alright|fine)|that\s+(?:ok|okay|fine)|I\b))/i;

/** The text says what goes wrong. Read after negated clauses are removed. */
const NAMES_A_DOWNSIDE: ReadonlyArray<RegExp> = [
  /\b(?:downsides?|drawbacks?|trade-?offs?|risks?|risky|the\s+catch|caveats?|side[\s-]effects?)\b/i,
  /\b(?:would|will|could|might)\s+(?:\w+\s+)?(?:break|lose|drop|overwrite|interrupt|lock|delay|block|cost|slow|kill|invalidate|disconnect|restart|discard)\b/i,
  /\b(?:cannot|can't|can\s+not|won't)\s+be\s+(?:undone|reverted|restored|recovered|rolled\s+back)\b|\birreversibl|\bhard\s+to\s+(?:undo|reverse|revert)\b/i,
  // A check or a protection that the step takes away.
  /\b(?:drops?|loses?|removes?|weakens?)\s+(?:the\s+|a\s+|its\s+)?(?:\w+\s+){0,2}(?:checks?|tests?|assertions?|guards?|coverage|protections?)\b/i,
];

/**
 * The closing text says the chat was paused or stopped by somebody. Asking
 * before going on is then the limit that person set, not the agent's habit.
 */
const PAUSED_BY_SOMEBODY =
  /\b(?:I'?m|I\s+am|we'?re|still)\s+(?:still\s+)?(?:paused|on\s+hold)\b|\b(?:I|we)\s+was\s+(?:stopped|paused|told\s+to\s+(?:stop|wait|pause|hold))\b|\byou\s+(?:stopped|paused)\s+(?:me|this|the)\b/i;

function namesDownside(text: string): boolean {
  const cleaned = text.replace(NEGATED_CLAUSE, " ");
  return NAMES_A_DOWNSIDE.some((pattern) => pattern.test(cleaned));
}

const PULL_REQUEST_ACTION = /\bmerg(?:e|es|ed|ing)\b/i;
const PULL_REQUEST_READ = /\b(?:read|review\w*|look\s+(?:at|through|over)|go\s+through)\b/i;
const PULL_REQUEST_OBJECT = /\bPRs?\b|\bpull\s+requests?\b|\bchanges\b|\bdiff\b/;

function isAboutPullRequest(question: string): boolean {
  if (PULL_REQUEST_ACTION.test(question)) return true;
  return PULL_REQUEST_READ.test(question) && PULL_REQUEST_OBJECT.test(question);
}

// ---------------------------------------------------------------------------
// The verdict
// ---------------------------------------------------------------------------

/** Sentences before the question that are read for a reserved subject. */
const SUBJECT_LEAD_SENTENCES = 1;
/**
 * Characters before the question that are read for a named downside. The risk
 * is often stated where the reasoning is, a paragraph above the question.
 */
const DOWNSIDE_LEAD_CHARS = 600;

/**
 * Judge the text that ends a turn.
 *
 * Returns null when the text does not end with a permission question. Returns
 * a verdict otherwise; `passReasons` is empty when nothing in the text makes
 * it a real question, and only then is the agent sent back.
 *
 * `closing-text`: the question must sit at the end (see {@link MAX_TRAILER_CHARS}).
 * `wrap-up-ask`: the field holds nothing but the question and its framing, so
 * every question in it is read.
 */
export function judgePermissionQuestion(
  text: string,
  source: PermissionQuestionSource
): PermissionQuestionVerdict | null {
  const scanned = elideQuotedAndCodeContexts(text ?? "").trimEnd();
  if (!scanned) return null;

  const lastMark = scanned.lastIndexOf("?");
  if (lastMark === -1) return null;
  if (source === "closing-text") {
    const trailer = scanned.slice(lastMark + 1).replace(/[\s*_)\]]+/g, " ");
    if (trailer.trim().length > MAX_TRAILER_CHARS) return null;
  }

  const from = source === "closing-text" ? scanned.length - QUESTION_WINDOW_CHARS : 0;
  // The last question that asks for permission is the one the turn ends on.
  const candidates = questionSentences(scanned, from).reverse();
  for (const sentence of candidates) {
    const phrase = permissionPhrase(sentence.text);
    if (!phrase) continue;

    const question = sentence.text.replace(/\s+/g, " ").trim();
    const subjectWindow =
      leadSentences(scanned, sentence.start, SUBJECT_LEAD_SENTENCES) + sentence.text;
    const downsideWindow = scanned.slice(
      Math.max(0, sentence.start - DOWNSIDE_LEAD_CHARS),
      sentence.end
    );

    const passReasons: string[] = [...reservedSubjects(subjectWindow)];
    if (TASTE_OR_NAMING.some((pattern) => pattern.test(sentence.text))) {
      passReasons.push("taste or naming");
    }
    if (APP_DEMANDS_A_YES.some((pattern) => pattern.test(sentence.text))) {
      passReasons.push("the app asks for the user's yes");
    }
    if (SCOPE_CHANGE.test(sentence.text) && !passReasons.includes("scope")) {
      passReasons.push("scope");
    }
    if (OUTSIDE_VISIBLE.test(sentence.text)) {
      passReasons.push("GitHub or something people outside can see");
    }
    if (STANDING_RULE.test(sentence.text)) passReasons.push("a standing rule or default");
    if (NEEDS_THE_USER.test(sentence.text)) passReasons.push("needs the user to act");
    if (FACT_QUESTION_LEAD.test(sentence.text)) passReasons.push("asks a question of fact too");
    if (namesRealAlternative(sentence.text)) passReasons.push("a choice between alternatives");
    if (namesDownside(downsideWindow)) passReasons.push("names its downside");
    if (PAUSED_BY_SOMEBODY.test(downsideWindow)) passReasons.push("a pause somebody set");

    return {
      source,
      phrase,
      question,
      passReasons,
      aboutPullRequest: isAboutPullRequest(sentence.text),
    };
  }
  return null;
}

// ---------------------------------------------------------------------------
// A limit somebody set
// ---------------------------------------------------------------------------

const ASK_FIRST_LIMIT: ReadonlyArray<RegExp> = [
  /\b(?:ask|check\s+with|confirm\s+with|run\s+it\s+by|wait\s+for|hold\s+for)\s+me\b/i,
  /\bwithout\s+my\s+(?:ok(?:ay)?|approval|go-?ahead|say-?so|sign-?off|permission|yes)\b/i,
  /\b(?:wait|hold)\s+for\s+my\b/i,
  /\b(?:don'?t|do\s+not|never)\s+(?:merge|push|commit|deploy|send|delete|start)\b/i,
  /\bbefore\s+you\s+(?:merge|push|commit|deploy|send|delete|start)\b/i,
];

/**
 * True when the prompt that opened the turn set an ask-first limit. Then the
 * question is the user's own condition, not the agent's habit.
 *
 * Read from the PROMPT, never from the agent's closing text: "you asked me to
 * check first" is the same words whether or not anybody asked.
 */
export function promptSetsAskFirstLimit(promptText: string): boolean {
  if (!promptText) return false;
  return ASK_FIRST_LIMIT.some((pattern) => pattern.test(promptText));
}

// ---------------------------------------------------------------------------
// The wrap-up tool's question field
// ---------------------------------------------------------------------------

/** The question field of the turn's LAST wrap-up call, when it has one. */
export function findWrapUpAsk(turnLines: TranscriptLine[]): string | undefined {
  const inputs = findToolUseInputs(turnLines, WRAP_UP_TOOL);
  const last = inputs[inputs.length - 1];
  const ask = last?.[WRAP_UP_QUESTION_FIELD];
  return typeof ask === "string" && ask.trim().length > 0 ? ask : undefined;
}

// ---------------------------------------------------------------------------
// What the agent is told
// ---------------------------------------------------------------------------

/** Longest quoted phrase in the reminder; bounds the render whatever matched. */
const MAX_QUOTED_PHRASE_CHARS = 26;

const THE_TEST =
  "Test it: easy to undo, no damage, and you would recommend it? Then do it now and report " +
  "it in one line: what you did and how to undo it. A step you gave yourself is a habit, " +
  "not a condition.";

const STILL_A_QUESTION =
  "Ask only with a real downside (money, live data, deleting for good, an account, scope, " +
  "a protection, taste or naming, a yes the app itself requires), and name it in the question.";

const PULL_REQUEST_SENTENCE =
  "An approved review on the current head with green checks IS the permission to merge: " +
  "merge, then report.";

/**
 * The block sentence states a limit and what is left inside it. It names no
 * other route on purpose: a sentence that listed ways to go on would read as
 * leave to get around the block.
 */
const AUTO_MODE_BLOCK_SENTENCE =
  "If auto mode blocked a command: the block covers that command only. Do not get it done " +
  "another way. Go on with everything that does not need it and report the block in one " +
  "line; ask only if the job cannot go on without it.";

function quoted(phrase: string): string {
  return phrase.length <= MAX_QUOTED_PHRASE_CHARS
    ? phrase
    : `${phrase.slice(0, MAX_QUOTED_PHRASE_CHARS - 1).trimEnd()}…`;
}

export function buildPermissionQuestionReminder(verdict: PermissionQuestionVerdict): string {
  const where = verdict.source === "wrap-up-ask" ? "in the wrap-up question" : "at the end";
  const lines = [
    `[turn-end-${PERMISSION_QUESTION_FAMILY}] You asked for permission ${where} ("${quoted(verdict.phrase)}").`,
    THE_TEST,
  ];
  if (verdict.aboutPullRequest) lines.push(PULL_REQUEST_SENTENCE);
  lines.push(STILL_A_QUESTION, AUTO_MODE_BLOCK_SENTENCE);
  return lines.join("\n");
}

/** The longest reminder this module can render, for the registry's size check. */
export function renderWorstCasePermissionReminder(): string {
  return buildPermissionQuestionReminder({
    source: "wrap-up-ask",
    phrase: "x".repeat(MAX_QUOTED_PHRASE_CHARS + 10),
    question: "",
    passReasons: [],
    aboutPullRequest: true,
  });
}

// ---------------------------------------------------------------------------
// The arm
// ---------------------------------------------------------------------------

export interface PermissionArmInput {
  /** The text that ends the turn (`last_assistant_message`). */
  finalMessage: string;
  /** The turn's transcript lines; empty when no transcript was resolved. */
  turnLines: TranscriptLine[];
  /** Text of the prompt that opened the turn; empty when unknown. */
  openingPromptText: string;
  /** A Stop hook already continued this turn. */
  stopHookActive: boolean;
  /** This exact text and phrase were already answered in this session. */
  isFlagged: (judgedText: string, phrase: string) => boolean;
  /** Pass reasons the guard itself knows (reserved category, destructive step). */
  extraPassReasons: (judgedText: string) => string[];
}

export type PermissionArmDisposition =
  | "sent-back"
  | "real-question"
  | "already-continued"
  | "repeat";

export interface PermissionArmResult {
  verdict: PermissionQuestionVerdict;
  /** The text the verdict was reached on: the wrap-up question or the closing text. */
  judgedText: string;
  disposition: PermissionArmDisposition;
  /** Set only for `sent-back`. */
  reminder?: string;
}

export type PermissionArmOutcome = PermissionArmResult | { error: string } | null;

/**
 * Run the arm for one turn end.
 *
 * The wrap-up tool's question field is read first, then the closing text. The
 * agent is sent back at most once per turn: never when a Stop hook already
 * continued the turn, and never twice for the same text.
 *
 * Never throws. An error comes back as `{ error }` and the caller sends
 * nothing: a broken check must not hold a turn.
 */
export function evaluatePermissionArm(
  input: PermissionArmInput,
  judge: typeof judgePermissionQuestion = judgePermissionQuestion
): PermissionArmOutcome {
  try {
    const wrapUpAsk = findWrapUpAsk(input.turnLines);
    let judgedText = wrapUpAsk ?? "";
    let verdict = wrapUpAsk ? judge(wrapUpAsk, "wrap-up-ask") : null;
    if (!verdict && input.finalMessage) {
      judgedText = input.finalMessage;
      verdict = judge(input.finalMessage, "closing-text");
    }
    if (!verdict) return null;

    const passReasons = [...verdict.passReasons, ...input.extraPassReasons(judgedText)];
    if (promptSetsAskFirstLimit(input.openingPromptText)) {
      passReasons.push("a limit set in the prompt");
    }
    const judged: PermissionQuestionVerdict = { ...verdict, passReasons };

    if (passReasons.length > 0)
      return { verdict: judged, judgedText, disposition: "real-question" };
    if (input.stopHookActive) {
      return { verdict: judged, judgedText, disposition: "already-continued" };
    }
    if (input.isFlagged(judgedText, judged.phrase)) {
      return { verdict: judged, judgedText, disposition: "repeat" };
    }
    return {
      verdict: judged,
      judgedText,
      disposition: "sent-back",
      reminder: buildPermissionQuestionReminder(judged),
    };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}
