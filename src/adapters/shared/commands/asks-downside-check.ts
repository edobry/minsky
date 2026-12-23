/**
 * A permission question must name its downside (mt#6154).
 *
 * Agents asked the principal for permission to do things that harm nothing
 * and can be undone. A rule against it did not reach them at the moment they
 * wrote the question, so the question itself now has to carry the answer to
 * "what goes wrong if the yes was a mistake?". If nothing does, there is
 * nothing to ask: the agent does the step and reports it.
 *
 * The check runs in `asks.create`'s `validate` hook. It looks at three things:
 *
 *   1. Is this a permission question? Kind `authorization.approve`, or
 *      `direction.decide` with one yes option whose other options only say
 *      no, not now or cancel.
 *   2. Does an `authorization.approve` ask carry options? Without them nobody
 *      can approve it in a way the approval verifier accepts
 *      (`.minsky/hooks/ask-verification.ts`).
 *   3. Does `downsideIfWrong` name something? "None", "reversible" and "can be
 *      undone" name nothing.
 *
 * An ask with `severity: "incident"` is never refused here: an operator-only
 * incident has to reach a person whatever its form.
 *
 * What this does NOT do: it does not judge whether a named downside is true or
 * large enough. It reads words, and errs toward passing: a refused real
 * question costs more than a needless one that gets through. It can still
 * refuse a real consequence, mainly a short one with no word of harm beside an
 * undo clause ("The team gets an email. It can be undone."); the refusal then
 * says to begin with what goes wrong. The field makes the author answer the
 * question; the rule text decides the rest
 * (`.minsky/rules/humility.mdc` §Stakes filter).
 *
 * The downside is stored on the ask's metadata and shown to the person who
 * decides (`@minsky/shared/ask-downside`).
 *
 * Callers that build their asks in code (credential, app-grant and ACP
 * permission requests) do not go through `asks.create` and are not checked.
 */
import { ValidationError } from "@minsky/domain/errors/index";
import { APPROVAL_TOKEN } from "@minsky/shared/ask-approval";
import { ASK_DOWNSIDE_METADATA_KEY } from "@minsky/shared/ask-downside";
import type { AskKind } from "@minsky/domain/ask/types";

/** Parameter name on `asks.create`, and the name every refusal uses. */
export const DOWNSIDE_PARAM = "downsideIfWrong";

/** Metadata key the downside is stored under on the ask row. */
export const DOWNSIDE_METADATA_KEY = ASK_DOWNSIDE_METADATA_KEY;

export const DOWNSIDE_PARAM_DESCRIPTION =
  "Required for a permission question (kind authorization.approve, or direction.decide whose " +
  "options are only yes and no): one sentence on what goes wrong if the answer is yes and that " +
  "turns out to be a mistake, for example 'the old key stops working at once and every client " +
  "is locked out until the new one is entered'. Say it in the question too: it is shown to the " +
  "person who decides. 'None', 'reversible' or 'can be undone' is refused: when nothing can go " +
  "wrong, do not ask. Do the step and report it in one line.";

export interface PermissionQuestionInput {
  kind?: AskKind;
  title?: string;
  question?: string;
  options?: Array<{ label?: string; value?: unknown }>;
  severity?: string;
  downsideIfWrong?: string;
}

// ---------------------------------------------------------------------------
// Is it a permission question?
// ---------------------------------------------------------------------------

/**
 * A label that begins with a yes: "Yes, go ahead", "Do it now". The word must
 * end there, so "Okayed-list path" is not one.
 */
const YES_LEAD =
  /^\W*(yes|yep|yeah|yup|ok|okay|sure|approved?|allow|go ahead|do it|proceed)(?![\w-])/i;

const DECLINE_WORD =
  "(?:no thanks|no|nope|nah|den(?:y|ied)|declined?|reject(?:ed)?|refused?|hold(?: off)?|" +
  "not now|not yet|cancel|don'?t|do not|leave (?:it|this|that)|keep (?:it|this|that))";

/** Words that may follow a decline without proposing anything else. */
const RESTATEMENT =
  "(?:thanks|thank you|not now|not yet|yet|now|for now|hold off|cancel|do it|do nothing|" +
  "it|them|all|both|as (?:it is|it was|is|they are|before)|" +
  "(?:leave|keep) (?:it|this|that|them|things)|" +
  "keep the [\\w-]+(?: [\\w-]+)?)";

/** A label that says no, not now or cancel, and nothing more. */
const BARE_DECLINE = new RegExp(
  `^\\W*${DECLINE_WORD}(?![\\w'])(?:[\\s,;:.!—–-]*${RESTATEMENT}(?![\\w']))*\\W*$`,
  "i"
);

/** "Don't delete", "Do not rename it": the refused step in one word. */
const BARE_DONT = /^\W*(don'?t|do not) [a-z]+( it| this| that| them)?( yet| now)?\W*$/i;

type Option = { label?: string; value?: unknown };

function isBareDecline(text: string): boolean {
  return BARE_DECLINE.test(text) || BARE_DONT.test(text);
}

function isYesText(text: unknown): boolean {
  if (typeof text !== "string") return false;
  const token = text.trim();
  return APPROVAL_TOKEN.test(token) || YES_LEAD.test(token);
}

/**
 * The value decides when it is a boolean or a bare decline; otherwise the value
 * or the label may say yes. `asks.create` copies a missing value from the label,
 * so "Yes, go ahead" arrives in both places.
 */
function saysYes(option: Option): boolean {
  if (typeof option.value === "boolean") return option.value;
  if (typeof option.value === "string" && isBareDecline(option.value)) return false;
  return isYesText(option.value) || isYesText(option.label);
}

/**
 * Whether an option only declines. The label decides when there is one: a
 * `false` value on "No, use the other library" does not remove the alternative.
 */
function onlyDeclines(option: Option): boolean {
  if (option.value === true) return false;
  const text = option.label ?? option.value;
  if (typeof text === "string") return isBareDecline(text);
  return option.value === false;
}

/**
 * True for `authorization.approve`, and for `direction.decide` with exactly one
 * option that says yes and every other one only saying no, not now or cancel.
 * Two different yes options, or an option that names an alternative, make it a
 * choice, not a permission, and it is left alone.
 */
export function isPermissionQuestion(
  params: Pick<PermissionQuestionInput, "kind" | "options">
): boolean {
  if (params.kind === "authorization.approve") return true;
  if (params.kind !== "direction.decide") return false;
  const options = params.options ?? [];
  const others = options.filter((option) => !saysYes(option));
  return options.length - others.length === 1 && others.every(onlyDeclines);
}

// ---------------------------------------------------------------------------
// Does the downside name anything?
// ---------------------------------------------------------------------------

const UNDONE = "(?:undone|reverted|reversed|restored|recovered|rolled back|recalled|taken back)";
const UNDOABLE = "(?:reversible|revertible|undoable|recoverable|restorable)";

/**
 * Says outright that the step cannot be taken back, or only at a price:
 * "cannot be undone", "not reversible", "no backup", "undone only by hand".
 * Always a downside. Read before the denials below, so that "not reversible"
 * is never taken for "reversible".
 */
const IRREVERSIBLE = new RegExp(
  [
    `\\b(?:cannot|can't|can not|could not|couldn't|won't|will not|not|never) be (?:easily |ever |simply )?${UNDONE}\\b`,
    `(?:\\bnot|n't|\\bnever|\\bhardly|\\bbarely|\\bno longer)\\s+(?:\\w+\\s+){0,2}?${UNDOABLE}\\b`,
    `\\b(?:${UNDONE}|undo|revert|restore|recover) (?:it |this |that )?only\\b`,
    `\\bonly (?:be )?${UNDONE}\\b`,
    "\\birreversibl|\\bunrecoverabl|\\bfor good\\b|\\bpermanent",
    "\\bno way (?:back|to (?:undo|restore|recover|revert|reverse))\\b",
    "\\bno (?:backup|copy|undo)\\b",
  ].join("|"),
  "i"
);

/** "nothing permanent", "not irreversible": the opposite of the above. */
const NEGATED_IRREVERSIBLE =
  /\b(nothing|not|no|never|isn't|is not|aren't)\s+(\w+\s+){0,2}(permanent|irreversibl|for good)/i;

/** A placeholder in place of an answer. */
const PLACEHOLDER =
  /^\W*(tbd|todo|unknown|unclear|not sure|n\/?a|see (the )?(question|above|title|ask))\W*$/i;

/**
 * Phrases that deny a downside or only say the step can be taken back. Each is
 * removed before the remaining words are judged.
 *
 * The bare word at the start counts only when it stands alone ("None.", "No,
 * ..."). "No one can sign in" and "Nothing can restore the rows" are downsides
 * that happen to begin with that word.
 */
const DENIALS: RegExp[] = [
  /^\W*(none|nothing|nil|nope|nah|no|not really|not much)(\s+(really|at all|whatsoever|that i (can|could) (see|think of)|i (can|could) think of|as far as i (know|can tell)))?\s*(?=[.;:,!—–]|$)/i,
  /\bno (real |actual |meaningful |known |significant |serious |practical |lasting |obvious |particular )?(downsides?|risks?|harm|damage|drawbacks?|problems?|issues?|consequences?|impact|costs?)\b/gi,
  /\bnothing (goes|can go|will go|would go|could go) wrong\b/gi,
  /\bnothing (breaks|changes|happens|is lost|is deleted|is removed|bad)\b/gi,
  /\bno (\w+ ){1,2}(is|are|gets?|will be|would be) (lost|deleted|removed|changed|touched|affected|harmed|broken)\b/gi,
  /\b(fully |easily |completely |entirely |trivially )?(reversible|revertible|undoable|harmless|risk-free|riskless)\b/gi,
  /\b(is|it's|its|are|perfectly|completely|totally|quite) safe\b/gi,
  /^\W*safe\b/i,
  /\b(low|minimal|negligible|no|little|zero)[- ]risk\b/gi,
  /(^|[.;,:]\s*)(minimal|negligible|trivial|minor|tiny|small|low|not much)\s*(?=[.;,:]|$)/gi,
  /\b(can|could|may) (easily |always |simply |just )?be (undone|reverted|removed|restored|rolled back|taken out|taken back|changed back|deleted again)( again| later| at any time| any time| easily)?/gi,
  /\b(i|we|you) can (easily |always |simply |just )?(undo|revert|remove|restore|roll back|roll|take) (it|this|that|them)( out| back)?( again| later| at any time| any time| easily)?/gi,
  /\beas(y|ily) to (undo|revert|reverse|remove)\b/gi,
  /\b(easily|simply|quickly) (reverted|undone|removed|restored)\b/gi,
];

/** Remove every denial; report whether one was found. */
function stripDenials(text: string): { rest: string; denied: boolean } {
  let rest = text;
  for (const pattern of DENIALS) rest = rest.replace(pattern, " ");
  return { rest, denied: rest !== text };
}

/** Where a sentence turns from "no harm" to the harm it does name. */
const CONTRAST = /\b(but|however|except|although|though|yet|apart from|other than)\b/i;

/**
 * Words that name harm. Consulted only when the text also denies a downside
 * and has no "but": "No downside for you, the team loses the staging box".
 */
const HARM =
  /\b(los[te]s?|losing|loss|gone|down|downtime|outage|offline|unavailable|breaks?|breaking|broken|fail(s|ed|ing|ure)?|lock(ed|s)? out|locked|stops?|stopped|delet\w+|eras\w+|wip\w+|overwrit\w+|corrupt\w*|leak\w*|expos\w+|costs?|charg\w+|bill(ed|s|ing)?|paid|pays?|paying|dollars?|spen[dt]\w*|cannot|can't|unable|no longer|interrupt\w*|block\w*|crash\w*|unreviewed|miss(es|ed|ing)?|drop(s|ped)?|stale|wrong|stuck|expir\w+|revok\w+|duplicat\w+|visible|public|restart\w*|disconnect\w*|kill\w*|slow\w*|quota|limit|refused|errors?)\b|\$\s?\d/i;

const STOPWORDS = new Set(
  (
    "the and for are was were will would could should can may might must this that these those " +
    "with from into onto over under about than then them they their there here what when where " +
    "which while who whom whose its it's our your you yours mine his her hers ours not any all " +
    "some one two three also just only very much more most less least such each every other " +
    "have has had been being does did done get gets got goes going gone make makes made thing " +
    "things something anything everything nothing step steps change changes changed"
  ).split(" ")
);

function contentWordCount(text: string): number {
  const words = text.toLowerCase().match(/[a-z][a-z'-]{2,}/g) ?? [];
  return new Set(words.filter((word) => !STOPWORDS.has(word))).size;
}

/** Fewest distinct content words that can describe a consequence ("the service restarts"). */
const MIN_CONTENT_WORDS = 2;

/** Fewest after a "but": the denial before it has to be outweighed ("but Docker is down"). */
const MIN_CONTENT_WORDS_AFTER_CONTRAST = 3;

/** A first sentence this long, free of denials, is taken as the consequence itself. */
const MIN_LEADING_SENTENCE_WORDS = 4;

/**
 * True when `text` names no downside: empty, a placeholder, a denial ("none",
 * "no real downside"), or only the statement that the step can be undone.
 *
 * A text that also denies or mentions the way back still passes when it names
 * something, in any of three shapes:
 *
 *   - after a contrast: "no risk to data, but the service is down for a minute";
 *   - with a word of harm: "No downside for you, the team loses the staging box";
 *   - as a first sentence of its own, before the way back: "Deploys pause for
 *     the whole team. I can revert it afterwards."
 *
 * When none of the rules places the text, it passes.
 */
export function isEmptyDownside(text: string | undefined): boolean {
  const trimmed = (text ?? "").trim();
  if (trimmed.length === 0) return true;
  if (PLACEHOLDER.test(trimmed)) return true;
  if (IRREVERSIBLE.test(trimmed) && !NEGATED_IRREVERSIBLE.test(trimmed)) return false;

  const { rest, denied } = stripDenials(trimmed);
  if (!denied) return contentWordCount(rest) < MIN_CONTENT_WORDS && !HARM.test(rest);

  const turn = CONTRAST.exec(rest);
  if (
    turn &&
    contentWordCount(rest.slice(turn.index + turn[0].length)) >= MIN_CONTENT_WORDS_AFTER_CONTRAST
  ) {
    return false;
  }
  if (HARM.test(rest) && contentWordCount(rest) >= MIN_CONTENT_WORDS) return false;

  const firstSentence = trimmed.split(/[.;!?\n]/, 1)[0] ?? "";
  const lead = stripDenials(firstSentence);
  return lead.denied || contentWordCount(lead.rest) < MIN_LEADING_SENTENCE_WORDS;
}

// ---------------------------------------------------------------------------
// Subjects that still need a question
// ---------------------------------------------------------------------------

const RESERVED_SUBJECTS: Array<{ label: string; pattern: RegExp }> = [
  {
    label: "deleting for good",
    pattern:
      /\bdelet|\beras|\bwip(e|es|ed|ing)\b|\bpurg|\bremov|\btruncat|\boverwrit|\bdestroy|\bdiscard|\bforce[- ]?push|\bget(s|ting)? rid of|\bclear(s|ed|ing)? out|\bthrow(s|ing)? away|\bempt(y|ies|ied|ying) (the |my |your |a )?\w+|\brm -rf?\b|\bfor good\b|\bpermanent|\bcannot be undone|\bdrop(s|ped|ping)? (the |a )?(table|database|column|volume|bucket|index)/i,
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
      /\bgithub\b|\bpublic(ly)? (page|site|repo|repository|address|post|release|registry|profile|web)|\bpublish|\bsend(s|ing)? [^.?!]{0,60}?\b(customers?|clients?|outside|partners?|newsletter|mailing list)\b/i,
  },
  {
    label: "live data",
    pattern: /\b(live|production|prod)\b|\bmigrations?\b/i,
  },
  {
    label: "money or usage",
    // "costs" counts only next to an amount: "what work normally costs" is not a spend.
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
 * "nothing is deleted", "no production change", "does not touch the key": the
 * clause says the subject is NOT touched. A bare "not" is left alone: "Why not
 * delete the old backups?" proposes the deletion.
 */
const NEGATED_CLAUSE =
  /\b(nothing|no|never|(?:does|do|did|will|would|is|are|was|were|has|have)(?: not|n't))\b[^.;,:\n?]{0,25}/gi;

/** Opening a pull request, or merging an approved one, is normal work. */
const OPENS_PULL_REQUEST = /\bopen(s|ing)? (a |an |the |this )?(new )?(pull request|PR\b)/i;
const MERGES = /\bmerg(e|es|ed|ing)\b/i;
const PULL_REQUEST = /\b(pull request|PR)\b/i;
const APPROVED = /\bapproved\b/i;
const NOT_APPROVED = /(\bnot|n't|\bnever)( yet)?( been)? approved\b/i;

/** Where such a step happens: "on GitHub", "into the public repository". */
const PULL_REQUEST_PLACE =
  /\b(on|in|into|to) (the |our )?(public )?(github( repo(sitory)?)?|repo|repository)\b(?! settings)/gi;

function withoutNormalPullRequestWork(text: string): string {
  const approvedMerge =
    MERGES.test(text) && PULL_REQUEST.test(text) && APPROVED.test(text) && !NOT_APPROVED.test(text);
  return approvedMerge || OPENS_PULL_REQUEST.test(text)
    ? text.replace(PULL_REQUEST_PLACE, " ")
    : text;
}

/**
 * Labels of the still-a-question subjects the text mentions.
 *
 * Used only to choose the refusal's wording, so it errs toward naming a
 * subject: a wrong label costs a more careful message, a missed one gets the
 * message that says to go ahead when nothing can go wrong. It is a word list
 * and cannot be complete, which is why both messages name the full list of
 * what still needs a question.
 *
 * Statements that the step can be taken back ("can be removed again") are
 * dropped first: they are not a deletion.
 */
export function reservedSubjects(text: string): string[] {
  const cleaned = stripDenials(
    withoutNormalPullRequestWork(text.replace(LINK_TARGET, " "))
  ).rest.replace(NEGATED_CLAUSE, " ");
  return RESERVED_SUBJECTS.filter(({ pattern }) => pattern.test(cleaned)).map(({ label }) => label);
}

// ---------------------------------------------------------------------------
// The check
// ---------------------------------------------------------------------------

const STILL_A_QUESTION =
  "Still a question: deleting something for good, damage to live data, spending money or a " +
  "usage reset, keys and sign-ins, a new account or vendor commitment, a change of scope, " +
  "weakening a protection, GitHub settings, publishing or sending something to people " +
  "outside, and a choice of taste or naming that is the principal's. A step that your tools' own permission check refused also needs " +
  "the yes: say that in the field.";

const WHAT_A_DOWNSIDE_IS =
  `\`${DOWNSIDE_PARAM}\` must say in one sentence what goes wrong if the answer is yes and that ` +
  "turns out to be a mistake (for example: 'the old key stops working at once and every " +
  "client is locked out until the new one is entered'). 'None', 'reversible' and 'can be " +
  "undone' name no downside. Say the downside in the question too: the person who decides " +
  "reads the question.";

const READS_AS_DENIAL =
  "What the field holds now reads as a denial or as a statement that the step can be undone. " +
  "Begin with what goes wrong, then say how it could be undone.";

/**
 * Refuse a permission question that carries no options or names no downside.
 *
 * @throws {ValidationError} with a message that says what to do instead
 */
export function validatePermissionQuestionNamesDownside(params: PermissionQuestionInput): void {
  if (!isPermissionQuestion(params)) return;
  if (params.severity === "incident") return;

  if (params.kind === "authorization.approve" && (params.options ?? []).length === 0) {
    throw new ValidationError(
      "asks.create refused: an authorization.approve ask needs an `options` list with an " +
        "approving value ('approve') and a declining one. Without options nobody can approve " +
        "it in a way the tools can check. If this is a notice that needs no answer, use kind " +
        "coordination.notify. If it is a choice among alternatives, use kind direction.decide " +
        "with the alternatives as options. If it is an incident only the operator can fix, " +
        "set severity to 'incident'."
    );
  }

  if (!isEmptyDownside(params.downsideIfWrong)) return;
  const fieldNote = (params.downsideIfWrong ?? "").trim().length > 0 ? ` ${READS_AS_DENIAL}` : "";

  const subjects = reservedSubjects(
    [params.title, params.question, params.downsideIfWrong].filter(Boolean).join("\n")
  );
  if (subjects.length > 0) {
    throw new ValidationError(
      `asks.create refused: this permission question names no downside. It mentions ` +
        `${subjects.join(", ")}, which still needs asking, so keep the question and fill in ` +
        `the field. ${WHAT_A_DOWNSIDE_IS}${fieldNote} ${STILL_A_QUESTION} This check reads ` +
        `words and cannot see the step. Only if the step itself does none of these, the word ` +
        `came up in passing and nothing can go wrong: do not ask, do it and report it in one ` +
        `line, what you did and how to undo it.`
    );
  }

  throw new ValidationError(
    `asks.create refused: this permission question names no downside. ${WHAT_A_DOWNSIDE_IS}` +
      `${fieldNote} ` +
      "If you can name none, do not ask. Do the step, then report it in one line: what you " +
      `did and how to undo it. ${STILL_A_QUESTION} For one of those, ask and name the downside.`
  );
}

/** Put the downside on the ask's metadata so the stored row carries it. */
export function withDownsideMetadata(
  metadata: Record<string, unknown> | undefined,
  downside: string | undefined
): Record<string, unknown> | undefined {
  const trimmed = downside?.trim();
  if (!trimmed) return metadata;
  return { ...(metadata ?? {}), [DOWNSIDE_METADATA_KEY]: trimmed };
}
