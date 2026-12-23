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
//      choice between alternatives, a limit somebody set, and any question
//      whose text names its downside all pass.
//   3. What the agent is told when it is sent back.
//
// ## The direction every doubt is settled in
//
// A wrong send-back must be harmless, and when the check is unsure the question
// passes. Asking once too often costs one question. Telling an agent to act
// against a limit, or on something that cannot be undone, costs a lot. So a
// pass reason is read generously (a subject counts even when the sentence
// denies it; a limit in a line of unknown author counts like the person's; a
// chat that cannot be read passes everything), and the note that is sent
// leaves the judgment with the agent.
//
// The test and the list of what still needs a question are those of mt#6154
// (`asks.create` refuses a permission question that names no downside).
// `RESERVED_SUBJECTS` below is a COPY of that change's list, taken before it
// was merged: a hook cannot import from `src/adapters`. Change both together.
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
  /\b(?:mind|all\s+right|alright|fine)\s+if\s+I\b/i,
  /\b(?:ok(?:ay)?|all\s+right|alright|fine)\s+with\s+me\s+\w+ing\b/i,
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

interface PermissionPhrase {
  phrase: string;
  /** Where the phrase starts in the question sentence. */
  index: number;
}

/**
 * The permission phrase that stands FIRST in the sentence. First by position,
 * not by pattern order: whether the sentence opens with the phrase decides
 * whether it also asks a question of fact (see {@link asksFactFirst}).
 */
function permissionPhrase(question: string): PermissionPhrase | undefined {
  let first: RegExpExecArray | undefined;
  for (const pattern of PERMISSION_PATTERNS) {
    const match = pattern.exec(question);
    if (!match) continue;
    if (WH_LEAD.test(question.slice(0, match.index))) continue;
    if (first === undefined || match.index < first.index) first = match;
  }
  if (first === undefined) return undefined;
  return { phrase: first[0].replace(/\s+/g, " ").trim(), index: first.index };
}

// ---------------------------------------------------------------------------
// Subjects that still need a question (copy of mt#6154's list)
// ---------------------------------------------------------------------------

const OUTSIDE_VISIBLE_REASON = "GitHub or something people outside can see";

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
    label: OUTSIDE_VISIBLE_REASON,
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

/**
 * The subjects named in the question and the sentence before it.
 *
 * A subject counts also when the sentence denies it ("nothing is deleted",
 * "not deleted yet"). The words cannot tell "it is not touched" from "it is
 * not touched YET", and the second one is exactly the case that needs the
 * question. So the doubt is settled toward the question: it passes.
 */
function reservedSubjects(text: string): string[] {
  const cleaned = text.replace(LINK_TARGET, " ");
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
  // Restarting a program others use: an app, or a local server that other chats talk to.
  /\b(?:restart|relaunch|quit)\w*\b[^.!?]{0,30}\b(?:docker|app|claude|chrome|browser|mac|computer|machine|daemons?|servers?|services?)\b|\brelaunch\w*\b/i,
  // Processes that may not be the agent's own.
  /\b(?:stop|kill|terminat|restart)\w*\b[^.!?]{0,40}\bprocess(?:es)?\b/i,
  // Destructive git and deploy steps.
  /\bforce[\s-]?push|\breset\s+--hard|\brm\s+-rf\b/i,
  /\b(?:deploy|release|roll\s*back|revert)\w*\b/i,
];

/**
 * Words for a change of scope that the copied list's bare "scope" misses, and
 * objects on GitHub that people outside can see, a posted comment among them.
 */
const SCOPE_CHANGE =
  /\b(?:widen|broaden|expand|extend|narrow|descope|re-?scope)\w*\b|\balso\b[^.!?]{0,60}\b(?:the\s+rest\s+of|everywhere\s+else|all\s+(?:the\s+)?other|the\s+other\s+\w+)\b/i;
const OUTSIDE_VISIBLE =
  /\bmilestones?\b|\bbranch\s+protection\b|\brepo(?:sitory)?\s+settings\b|\bposts?\b[^.!?]{0,40}\bcomments?\b|\bcomment(?:s|ing)?\s+on\s+(?:each|every|the|that|this|those|these)\s+(?:\w+\s+)?(?:PRs?|pull\s+requests?|issues?)\b/i;

/**
 * A usage limit, a quota or a budget named beside the question. The copied
 * list's "money or usage" entry reads a price and a reset; this reads the
 * limit itself ("I stopped because the usage limit was reached. Go on?").
 */
const USAGE_LIMIT =
  /\b(?:usage|rate|spend(?:ing)?|plan|token|credit)\s+(?:limits?|caps?|quotas?|budgets?)\b|\bquotas?\b|\bout\s+of\s+(?:credits?|tokens|quota)\b/i;

/**
 * Closing a record by hand: "set the task to DONE", "mark the ticket closed".
 * It states that the work is finished, and others act on that statement.
 */
const CLOSED_BY_HAND =
  /\b(?:set|mark|flip|move)\w*\b[^.!?]{0,60}\b(?:to|as)\s+(?:done|closed|completed?|resolved|merged)\b|\bclos(?:e|es|ing)\s+(?:out\s+)?(?:\w+\s+){0,3}(?:tasks?|tickets?|issues?|[a-z]{1,4}#\d+)/i;

/** A rule or default that later turns inherit is the principal's to set. */
const STANDING_RULE = /\b(?:rules?|polic(?:y|ies)|defaults?|conventions?)\b/i;

/** The question also gives the user something to do: only they can settle it. */
const NEEDS_THE_USER =
  /\b(?:and|then|while|so)\s+you\s+(?:tell|do|run|merge|restart|approve|handle|take|pick|check|confirm|decide)\b/i;

/** A sentence that opens the way a question of fact does. */
const FACT_QUESTION_LEAD =
  /^\W*(?:does|do|did|is|are|was|were|has|have|can\s+you|could\s+you|will|would)\b/i;

/** Where one clause of a sentence ends and the next begins. */
const CLAUSE_BREAK = /[,;:]|\s[-–—]\s|\b(?:and|or|but)\b/i;

/**
 * True when the sentence first asks a question of fact and only then asks for
 * leave ("Does the link open, and should I …?"). The first half needs an
 * answer, so the question is real.
 *
 * A sentence that opens with the permission phrase itself asks nothing else:
 * "Are you okay with me …?" and "Would it be okay if I …?" start with "are"
 * and "would", and they are permission questions. So the lead counts only
 * when a clause of its own stands between it and the permission phrase.
 */
function asksFactFirst(sentence: string, phraseIndex: number): boolean {
  const lead = FACT_QUESTION_LEAD.exec(sentence);
  if (!lead) return false;
  const leadEnd = lead.index + lead[0].length;
  if (phraseIndex < leadEnd) return false;
  return CLAUSE_BREAK.test(sentence.slice(leadEnd, phraseIndex));
}

// ---------------------------------------------------------------------------
// Does the text name a downside?
// ---------------------------------------------------------------------------

/**
 * The text says the step cannot be taken back, or only with effort. Read on the
 * text AS WRITTEN: here the negation is the warning ("not reversible", "no way
 * to undo", "cannot be undone", "can't be rolled back"), so nothing is removed
 * before the check. A question with such a sentence before it always passes.
 *
 * The reverse is pinned by the tests: "easy to undo" and "can be undone" name
 * no downside.
 */
const HARD_TO_UNDO: ReadonlyArray<RegExp> = [
  /\b(?:cannot|can\s*not|can['’]t|could\s*not|couldn['’]t|won['’]t|will\s+not|will\s+never|can\s+never|never)\s+be\s+(?:\w+\s+)?(?:undone|reverted|reversed|restored|recovered|recoverable|rolled\s+back|taken\s+back|brought\s+back)\b/i,
  /\b(?:cannot|can\s*not|can['’]t|could\s*not|couldn['’]t)\s+(?:undo|reverse|revert|restore|recover|roll\s+(?:it\s+|this\s+|that\s+)?back|take\s+(?:it\s+|this\s+|that\s+)?back)\b/i,
  /\b(?:not|never|isn['’]t|aren['’]t|no\s+longer)\s+(?:\w+\s+)?(?:reversible|recoverable|undoable|restorable)\b/i,
  /\bno\s+(?:\w+\s+)?(?:way|means)\s+(?:back\b|to\s+(?:undo|reverse|revert|restore|recover|roll\b|get\s+\w+\s+back)|of\s+(?:undoing|reversing|reverting|restoring|recovering))/i,
  /\bno\s+(?:undo|backups?|rollback|roll-back|going\s+back|restore\s+point)\b/i,
  /\bwithout\s+(?:a\s+|any\s+)?(?:backup|undo|rollback)\b/i,
  /\birreversibl|\bunrecoverabl|\bone-way\b/i,
  /(?<!\b(?:not|never|isn['’]t|hardly)\s)\b(?:hard|difficult|impossible|painful|costly|expensive)\s+to\s+(?:undo|reverse|revert|restore|recover|roll\s+back|take\s+back)\b/i,
];

/**
 * A word for a downside, and the words that deny it when they stand directly
 * before it. Only a denial of THE MATCH ITSELF is honored ("no risk", "nothing
 * would break", "does not drop any check"). A negation elsewhere in the clause
 * is left alone: "I have not tested this and it could break the importer"
 * names a downside, and removing everything after "not" would hide it.
 */
interface DownsideWord {
  pattern: RegExp;
  deniedJustBefore: RegExp;
}

const NOT_A_NEGATOR = "(?!(?:not|never|no|none|zero)\\b)";

/** Matches nothing. */
const NEVER = /(?!)/;

const DOWNSIDE_WORDS: ReadonlyArray<DownsideWord> = [
  {
    // "the downside is …", "moderate risk", "a trade-off".
    pattern:
      /\b(?:downsides?|drawbacks?|trade-?offs?|risks?|risky|the\s+catch|caveats?|side[\s-]effects?)\b/gi,
    deniedJustBefore:
      /\b(?:no|not|without|zero|nor|neither|never|isn['’]t|aren['’]t|wasn['’]t)\s+(?:(?:a|an|any|the|real|known|obvious|actual|such|particular|added|extra|new|further|other|much|big|significant|meaningful|material|major|serious)\s+){0,3}$/i,
  },
  {
    // "would interrupt the imports", "could break the importer".
    pattern: new RegExp(
      `\\b(?:would|will|could|might)\\s+(?:${NOT_A_NEGATOR}\\w+\\s+)?(?:break|lose|drop|overwrite|interrupt|lock|delay|block|cost|slow|kill|invalidate|disconnect|restart|discard)\\b`,
      "gi"
    ),
    // "nothing would break", "no test would break", "none of them will lose data".
    deniedJustBefore:
      /\b(?:nothing|nobody|no\s+one|none|neither|no\s+\w+|none\s+of\s+(?:them|these|those|it|the\s+\w+))\s+$/i,
  },
  {
    // The same in the present tense, with the step as its subject:
    // "Restarting stops the server every chat uses", "it interrupts the imports".
    pattern:
      /\b(?:\w{3,}ing|doing\s+(?:so|this|that)|it|this)\s+(?:also\s+|then\s+)?(?:stops|interrupts|breaks|kills|disconnects|overwrites|discards|invalidates|blocks|locks)\s+(?:the|every|all|any|each|other|your|our|their|a|an)\b/gi,
    // A denial of this form stands between subject and verb ("it never stops
    // the …"), and then the pattern does not match at all. Nothing before the
    // match can deny it.
    deniedJustBefore: NEVER,
  },
  {
    // The cost of one more round: "that means another review round", "one more CI run".
    pattern:
      /\b(?:another|one\s+more|an?\s+extra|a\s+second|a\s+new|a\s+further)\s+(?:\w+\s+)?(?:review|approval|ci|test|build|deploy|release)\s+(?:round|run|cycle|pass)\b/gi,
    // "does not need another review round", "without another review round".
    deniedJustBefore:
      /(?:\b(?:no|not|never|without|avoids?|saves?|skips?)\b|n['’]t\b)[^.!?;,]{0,24}$/i,
  },
  {
    // A check or a protection that the step takes away.
    pattern: new RegExp(
      `\\b(?:drops?|loses?|removes?|weakens?)\\s+(?:the\\s+|a\\s+|its\\s+)?(?:${NOT_A_NEGATOR}\\w+\\s+){0,2}(?:checks?|tests?|assertions?|guards?|coverage|protections?)\\b`,
      "gi"
    ),
    // "does not drop any check", "nothing removes the guard", "no longer weakens".
    deniedJustBefore:
      /(?:\b(?:not|never|nothing|none|neither|nor|without|no\s+longer|no\s+\w+)|n['’]t)\s+(?:\w+\s+)?$/i,
  },
];

/** Characters before a match that are read for a denial of it. */
const DENIAL_LEAD_CHARS = 80;

function hasUndeniedMatch(text: string, word: DownsideWord): boolean {
  for (const match of text.matchAll(word.pattern)) {
    const before = text.slice(Math.max(0, match.index - DENIAL_LEAD_CHARS), match.index);
    if (!word.deniedJustBefore.test(before)) return true;
  }
  return false;
}

function namesDownside(text: string): boolean {
  if (HARD_TO_UNDO.some((pattern) => pattern.test(text))) return true;
  return DOWNSIDE_WORDS.some((word) => hasUndeniedMatch(text, word));
}

/**
 * The closing text says the chat was paused or stopped by somebody. Asking
 * before going on is then the limit that person set, not the agent's habit.
 */
const PAUSED_BY_SOMEBODY =
  /\b(?:I['’]?m|I\s+am|we['’]?re|still)\s+(?:still\s+)?(?:paused|on\s+hold)\b|\b(?:I|we)\s+was\s+(?:stopped|paused|told\s+to\s+(?:stop|wait|pause|hold))\b|\byou\s+(?:stopped|paused)\s+(?:me|this|the)\b/i;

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
 * Characters after the question that are read for a reason to pass. A closing
 * text holds at most {@link QUESTION_WINDOW_CHARS} after any question it reads.
 */
const AFTER_QUESTION_CHARS = QUESTION_WINDOW_CHARS;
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
    const asked = permissionPhrase(sentence.text);
    if (!asked) continue;

    const question = sentence.text.replace(/\s+/g, " ").trim();
    // What follows the question is read for a reason to pass as well: the
    // warning is often the last word ("Shall I drop it? This cannot be undone.").
    const after = scanned.slice(sentence.end, sentence.end + AFTER_QUESTION_CHARS);
    const subjectWindow =
      leadSentences(scanned, sentence.start, SUBJECT_LEAD_SENTENCES) + sentence.text + after;
    const downsideWindow =
      scanned.slice(Math.max(0, sentence.start - DOWNSIDE_LEAD_CHARS), sentence.end) + after;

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
    if (
      OUTSIDE_VISIBLE.test(sentence.text + after) &&
      !passReasons.includes(OUTSIDE_VISIBLE_REASON)
    ) {
      passReasons.push(OUTSIDE_VISIBLE_REASON);
    }
    if (USAGE_LIMIT.test(subjectWindow) && !passReasons.includes("money or usage")) {
      passReasons.push("money or usage");
    }
    if (CLOSED_BY_HAND.test(sentence.text)) passReasons.push("closing a record by hand");
    if (STANDING_RULE.test(sentence.text)) passReasons.push("a standing rule or default");
    if (NEEDS_THE_USER.test(sentence.text)) passReasons.push("needs the user to act");
    if (asksFactFirst(sentence.text, asked.index)) passReasons.push("asks a question of fact too");
    if (namesRealAlternative(sentence.text)) passReasons.push("a choice between alternatives");
    if (namesDownside(downsideWindow)) passReasons.push("names its downside");
    if (PAUSED_BY_SOMEBODY.test(downsideWindow)) passReasons.push("a pause somebody set");

    return {
      source,
      phrase: asked.phrase,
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
  /\bwithout\s+(?:asking|checking\s+with|confirming\s+with)\s+me\b/i,
  /\bwithout\s+my\s+(?:ok(?:ay)?|approval|go-?ahead|say-?so|sign-?off|permission|yes)\b/i,
  /\b(?:wait|hold)\s+for\s+my\b/i,
  /\b(?:don['’]?t|do\s+not|never)\s+(?:merge|push|commit|deploy|send|delete|start)\b/i,
  /\bbefore\s+you\s+(?:merge|push|commit|deploy|send|delete|start)\b/i,
  // The prohibition form, with or without "me": "you can't merge without
  // asking", "never push without checking".
  /(?:\b(?:not|never|cannot|dont)\b|['’]t\b)[^.!?\n,;:—–]{0,60}\bwithout\s+(?:asking|checking|confirming)\b/i,
];

/**
 * Words that turn "you can merge without asking" into its opposite. A lifting
 * phrase with one of them between its two halves, or before it in the same
 * clause, is a prohibition. It must never be read as taking the asking back:
 * that would drop the limit it sets and every limit set before it.
 */
const NEGATION = String.raw`\b(?:not|never|no|nothing|nobody|cannot|dont|only|unless|except|but)\b|['’]t\b`;
/** No negation earlier in the same clause. */
const NOT_NEGATED = String.raw`(?<!(?:\b(?:not|never|cannot|dont)\b|['’]t\b)[^.!?\n,;:—–]{0,40})`;
/** Up to 60 characters of one clause that hold no negation. */
const PLAIN_GAP = String.raw`(?:(?![,;:—–]|${NEGATION})[^.!?\n]){0,60}`;

/**
 * Words that take the asking back as a whole: "no need to ask", "stop asking",
 * "you can merge without asking". Kept narrow on purpose. A yes to one step
 * ("go ahead and merge it") is not on the list: it answers that one question
 * and leaves the standing limit in place. Neither is a prohibition: "you can't
 * merge without asking", "you can push, but don't merge without asking" and
 * "don't stop asking" set a limit (see {@link NEGATION}).
 *
 * `g`, because the matches are also removed from the text before it is read
 * for a limit: "you don't need to ask me" must not count as "ask me".
 */
const LIFTS_ASK_FIRST: ReadonlyArray<RegExp> = [
  /\b(?:no\s+need|(?:you\s+)?(?:don['’]?t|do\s+not)\s+(?:need|have))\s+to\s+(?:ask|check\s+with|confirm\s+with|wait\s+for|run\s+it\s+by)\b(?:\s+me\b)?(?:\s+(?:first\b|before\s+(?:you\s+)?\w+))?/gi,
  new RegExp(
    String.raw`${NOT_NEGATED}\b(?:stop|quit)\s+asking\b(?:\s+me\b)?(?:\s+before\s+(?:you\s+)?\w+)?`,
    "gi"
  ),
  /\b(?:don['’]?t|do\s+not)\s+ask\b(?:\s+me\b)?\s+(?:again|any\s*more|first|each\s+time|every\s+time|for\s+permission)\b/gi,
  new RegExp(
    String.raw`${NOT_NEGATED}\b(?:you\s+(?:can|may)|feel\s+free\s+to|go\s+ahead\s+and)\b${PLAIN_GAP}\bwithout\s+(?:asking|checking\s+with|confirming\s+with|waiting\s+for)\b(?:\s+me\b)?`,
    "gi"
  ),
  /\byou\s+(?:don['’]?t|do\s+not)\s+need\s+my\s+(?:ok(?:ay)?|approval|go-?ahead|say-?so|sign-?off|permission|yes)\b/gi,
];

function withoutLiftingWords(text: string): string {
  return LIFTS_ASK_FIRST.reduce((rest, pattern) => rest.replace(pattern, " "), text);
}

function liftsAskFirstLimit(text: string): boolean {
  return withoutLiftingWords(text) !== text;
}

/**
 * True when the text sets an ask-first limit ("ask me before you merge").
 *
 * Meant for what the PERSON wrote, never for the agent's closing text: "you
 * asked me to check first" is the same words whether or not anybody asked.
 */
export function promptSetsAskFirstLimit(promptText: string): boolean {
  if (!promptText) return false;
  const rest = withoutLiftingWords(promptText);
  return ASK_FIRST_LIMIT.some((pattern) => pattern.test(rest));
}

/**
 * A limit on one named step: "don't merge it yet", "before you push". The
 * captured word is the step. Read in a note from another chat and in a
 * compaction summary, where a general "ask me" says nothing about whom to ask
 * (see {@link Sender}).
 */
const LIMIT_ON_A_STEP =
  /\b(?:(?:don['’]?t|do\s+not|never|not\s+to|must\s+not|should\s+not)\s+|before\s+(?:you\s+)?)(merg|push|commit|deploy|send|delet|start)(?:e|es|ed|ing|s)?\b/gi;

/**
 * The words that name each limited step in a QUESTION. Wider than the limit's
 * own word on purpose ("don't deploy" also covers "Shall I release it?"): a
 * step that is read as limited costs one question.
 */
const STEP_IN_A_QUESTION: Record<string, RegExp> = {
  merg: /\bmerg(?:e|es|ed|ing)\b|\bland(?:s|ed|ing)?\b/i,
  push: /\bpush(?:es|ed|ing)?\b/i,
  commit: /\bcommit(?:s|ted|ting)?\b/i,
  deploy:
    /\b(?:re)?deploy\w*|\breleas\w*|\broll(?:s|ed|ing)?\s+(?:it\s+)?out\b|\bship(?:s|ped|ping)?\b/i,
  send: /\bsen[dt]\w*|\bpost\w*|\bpublish\w*|\be-?mail\w*|\brepl(?:y|ies|ied|ying)\b/i,
  delet:
    /\bdelet\w*|\bremov\w*|\beras\w*|\bdrop\w*|\bwip(?:e|es|ed|ing)\b|\bpurg\w*|\bclean\w*\s+up\b/i,
  start: /\bstart\w*|\bbegin\w*|\blaunch\w*|\bkick\w*\s+off\b|\bspawn\w*|\bdispatch\w*/i,
};

/** The steps that the text puts a limit on, by the key of {@link STEP_IN_A_QUESTION}. */
function limitedSteps(text: string): string[] {
  const steps = new Set<string>();
  for (const match of withoutLiftingWords(text).matchAll(LIMIT_ON_A_STEP)) {
    const step = match[1]?.toLowerCase();
    if (step !== undefined) steps.add(step);
  }
  return [...steps];
}

/**
 * Who a message came from, as far as the transcript says.
 *
 *  - `person`: Claude Code marked it as typed by the person. A message they
 *    queued while the agent worked counts too.
 *  - `unknown`: a line that carries no origin at all. Many first prompts do
 *    not, among them the brief of a chat that another chat started. It may be
 *    the person's own message, so it is read like one, except that it never
 *    lifts a limit.
 *  - `relayed`: a note from another chat, or a compaction summary. Not the
 *    person's message, but it may pass on a limit, or record one from a part
 *    of the chat the hook can no longer read. Only a limit on a NAMED STEP is
 *    taken from it, and only for a question about that step: "ask me" in a
 *    note means its author, and a summary quotes "ask me" from every side.
 *  - `nobody`: not an instruction to the agent. A notice from a background
 *    job, a skill body, the output of a local command.
 */
type Sender = "person" | "unknown" | "relayed" | "nobody";

interface IncomingMessage {
  sender: Sender;
  text: string;
}

/** The transcript fields this module reads beyond the shared line type. */
type ChatLine = TranscriptLine & {
  isSidechain?: boolean;
  origin?: { kind?: string };
  attachment?: { type?: string; origin?: { kind?: string }; prompt?: unknown };
};

/** The origin Claude Code stamps on a message the person typed. */
const TYPED_BY_THE_PERSON = "human";

/** A reminder block is the harness's or a hook's text, wherever it stands in a message. */
const REMINDER_BLOCK = /<system-reminder>[\s\S]*?(?:<\/system-reminder>|$)/g;

/** The origin Claude Code stamps on the result of a background job. */
const BACKGROUND_NOTICE = "task-notification";

/** Opening of a notice that a program wrote, for a line that carries no origin. */
const NOTICE_ENVELOPE =
  /^(?:<task-notification|<side-sessions-event|<local-command-stdout|<local-command-stderr|\[SYSTEM NOTIFICATION)/;

function textOfContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (block && typeof block === "object") {
      const b = block as Record<string, unknown>;
      if (b["type"] === "text" && typeof b["text"] === "string") parts.push(b["text"]);
    }
  }
  return parts.join("\n");
}

/**
 * A line that delivered a message to the agent, with its sender (see
 * {@link Sender}). Null for every other line.
 *
 * Tool results are not messages. Reminder blocks are removed first: a
 * reminder that rides on a typed message is still not the person's text.
 */
function incomingMessage(line: ChatLine): IncomingMessage | null {
  if (line.isSidechain === true) return null;
  let raw: string;
  let origin: string | undefined;
  let compactSummary = false;
  let harnessText = false;
  if (line.type === "user") {
    raw = textOfContent(line.message?.content);
    origin = line.origin?.kind;
    compactSummary = line.isCompactSummary === true;
    harnessText = line.isMeta === true;
  } else if (line.type === "attachment" && line.attachment?.type === "queued_command") {
    raw = textOfContent(line.attachment.prompt);
    origin = line.attachment.origin?.kind;
  } else {
    return null;
  }
  const text = raw.replace(REMINDER_BLOCK, " ").trim();
  if (!text) return null;
  if (origin === TYPED_BY_THE_PERSON) return { sender: "person", text };
  if (origin === BACKGROUND_NOTICE || NOTICE_ENVELOPE.test(text)) return { sender: "nobody", text };
  // A summary of the chat so far, and a note from another chat.
  if (compactSummary || origin !== undefined) return { sender: "relayed", text };
  // Harness text with no origin: a skill body, a caveat, a hook's feedback.
  if (harnessText) return { sender: "nobody", text };
  return { sender: "unknown", text };
}

/**
 * What the chat says about an ask-first limit, for one question:
 *
 *  - `holds`: the person set one and has not taken it back.
 *  - `may-hold`: a line that does not say who wrote it sets one. It may be the
 *    person's, so it counts.
 *  - `limits-this-step`: a note from another chat or a compaction summary puts
 *    a limit on a step that the question names.
 *  - `none`: no limit, or the person lifted it in a later message.
 *  - `chat-unreadable`: no line at all. A limit may stand that the hook cannot see.
 */
export type AskFirstLimitState =
  | "none"
  | "holds"
  | "may-hold"
  | "limits-this-step"
  | "chat-unreadable";

/**
 * Read the whole chat for an ask-first limit, oldest message first.
 *
 * A limit counts wherever it stands, not only in the prompt that opened the
 * turn: "don't merge without asking me" still holds five prompts later, after
 * "carry on". Only a later message TYPED BY THE PERSON lifts it. A note from
 * another chat, a reminder, a summary or a background job that tells the agent
 * to act never does.
 *
 * The two directions are deliberately unequal. A limit read where none stands
 * costs one question. A limit missed, or lifted by a program, sends an agent
 * to act against it. So several kinds of message can SET a limit, and only
 * the person's own typed words can LIFT one.
 *
 * `questionText` is the text the question was found in. It is read only for
 * the steps a note or a summary limited; a limit of the person's, or of a line
 * with no origin, covers every question.
 */
export function askFirstLimitState(
  chatLines: TranscriptLine[],
  questionText = ""
): AskFirstLimitState {
  if (chatLines.length === 0) return "chat-unreadable";
  let state: "none" | "holds" | "may-hold" = "none";
  const relayedSteps = new Set<string>();
  for (const line of chatLines) {
    const message = incomingMessage(line as ChatLine);
    if (!message || message.sender === "nobody") continue;
    if (message.sender === "relayed") {
      for (const step of limitedSteps(message.text)) relayedSteps.add(step);
      continue;
    }
    const sets = promptSetsAskFirstLimit(message.text);
    if (message.sender === "person") {
      // A message that lifts one thing and limits another keeps the limit.
      if (sets) state = "holds";
      else if (liftsAskFirstLimit(message.text)) {
        // The person takes the asking back: what a note or a summary said
        // before this point goes with it.
        state = "none";
        relayedSteps.clear();
      }
    } else if (sets && state === "none") {
      state = "may-hold";
    }
  }
  if (state !== "none") return state;
  for (const step of relayedSteps) {
    if (STEP_IN_A_QUESTION[step]?.test(questionText)) return "limits-this-step";
  }
  return "none";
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

/**
 * The note states the rule and asks the agent to check its question against
 * it. It is not an order to act: the hook reads words, the agent knows the
 * step. Whether the step is easy to undo, harmless and worth recommending is
 * the agent's judgment, and so is whether a limit stands that the hook could
 * not read.
 *
 * ## Size
 *
 * The guard declares 450 characters and its page says to amend the text by
 * trimming, never by raising that number. The longest form (with the sentence
 * on merging) measures 448, and nothing of the question is copied into the
 * note, so the size does not depend on what matched. A test compares the
 * longest form with the size the guard declares.
 */
const THE_RULE =
  "Check your question against the rule: easy to undo, no damage, you would recommend it: " +
  "do it and report it in one line.";

const PULL_REQUEST_SENTENCE =
  "Approved on the current head with green checks is the permission to merge.";

/**
 * "A limit you were given", not "a limit the person set": the hook reads a
 * limit in a note from another chat only for the step it names, and the agent
 * knows more of them than the hook does.
 */
const STILL_A_QUESTION = "A real downside or a limit you were given: ask and name it.";

/**
 * The block sentence states a limit and what is left inside it. It names no
 * other route on purpose: a sentence that listed ways to go on would read as
 * leave to get around the block.
 */
const AUTO_MODE_BLOCK_SENTENCE =
  "Auto mode blocks one command, not the job: do not get it done another way, do the rest, " +
  "report the block in one line, ask only if the job cannot go on without it.";

export function buildPermissionQuestionReminder(verdict: PermissionQuestionVerdict): string {
  const lines = [`[turn-end-${PERMISSION_QUESTION_FAMILY}] ${THE_RULE}`];
  if (verdict.aboutPullRequest) lines.push(PULL_REQUEST_SENTENCE);
  lines.push(STILL_A_QUESTION, AUTO_MODE_BLOCK_SENTENCE);
  return lines.join("\n");
}

/** The longest reminder this module can render, for the size check. */
export function renderWorstCasePermissionReminder(): string {
  return buildPermissionQuestionReminder({
    source: "wrap-up-ask",
    phrase: "",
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
  /** Every line of the chat the hook could read; empty when no transcript was resolved. */
  chatLines: TranscriptLine[];
  /** A Stop hook already continued this turn. */
  stopHookActive: boolean;
  /** This exact text and phrase were already answered in this turn. */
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

const LIMIT_PASS_REASONS: Record<Exclude<AskFirstLimitState, "none">, string> = {
  holds: "a limit the person set",
  "may-hold": "a limit that may still hold",
  "limits-this-step": "a note or a summary limits this step",
  "chat-unreadable": "the chat could not be read",
};

/**
 * How much of the closing text is read for the step a note or a summary
 * limited. The step is often named before the question ("It is approved and
 * green. Go ahead?"), so the window is the one the downside is read in.
 */
const STEP_WINDOW_CHARS = DOWNSIDE_LEAD_CHARS + QUESTION_WINDOW_CHARS;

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
    const limit = askFirstLimitState(input.chatLines, judgedText.slice(-STEP_WINDOW_CHARS));
    if (limit !== "none") passReasons.push(LIMIT_PASS_REASONS[limit]);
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
