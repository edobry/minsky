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
 *      `direction.decide` whose options are only a yes and a no.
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
 * large enough. A sentence that describes any consequence passes. The field
 * makes the author answer the question; the rule text decides the rest
 * (`.minsky/rules/humility.mdc` §Stakes filter).
 *
 * Callers that build their asks in code (credential, app-grant and ACP
 * permission requests) do not go through `asks.create` and are not checked.
 */
import { ValidationError } from "@minsky/domain/errors/index";
import { APPROVAL_TOKEN } from "@minsky/shared/ask-approval";
import type { AskKind } from "@minsky/domain/ask/types";

/** Parameter name on `asks.create`, and the name every refusal uses. */
export const DOWNSIDE_PARAM = "downsideIfWrong";

/** Metadata key the downside is stored under on the ask row. */
export const DOWNSIDE_METADATA_KEY = "downsideIfWrong";

export const DOWNSIDE_PARAM_DESCRIPTION =
  "Required for a permission question (kind authorization.approve, or direction.decide whose " +
  "options are only yes and no): one sentence on what goes wrong if the answer is yes and that " +
  "turns out to be a mistake, for example 'the old key stops working at once and every client " +
  "is locked out until the new one is entered'. 'None', 'reversible' or 'can be undone' is " +
  "refused: when nothing can go wrong, do not ask. Do the step and report it in one line.";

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

const DECLINE_TOKEN = /^(no|den(y|ied)|declined?|reject(ed)?|refused?|hold|not now|don'?t)$/i;

function isYesOrNo(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const token = value.trim();
  return APPROVAL_TOKEN.test(token) || DECLINE_TOKEN.test(token);
}

/**
 * True for `authorization.approve`, and for `direction.decide` whose options
 * are nothing but a yes and a no. A decision with a real alternative among its
 * options is a choice, not a permission, and is left alone.
 */
export function isPermissionQuestion(
  params: Pick<PermissionQuestionInput, "kind" | "options">
): boolean {
  if (params.kind === "authorization.approve") return true;
  if (params.kind !== "direction.decide") return false;
  const options = params.options ?? [];
  if (options.length === 0) return false;
  const hasYes = options.some(
    (option) => typeof option.value === "string" && APPROVAL_TOKEN.test(option.value.trim())
  );
  return hasYes && options.every((option) => isYesOrNo(option.value));
}

// ---------------------------------------------------------------------------
// Does the downside name anything?
// ---------------------------------------------------------------------------

/** Says outright that the step cannot be taken back. Always a downside. */
const IRREVERSIBLE =
  /\b(cannot|can't|can not|could not|couldn't|won't|will not|not) be (undone|reverted|restored|recovered|rolled back)\b|\birreversibl|\bfor good\b|\bpermanent/i;

/** "nothing permanent", "not irreversible": the opposite of the above. */
const NEGATED_IRREVERSIBLE =
  /\b(nothing|not|no|never|isn't|is not|aren't)\s+(\w+\s+){0,2}(permanent|irreversibl|for good)/i;

/** A placeholder in place of an answer. */
const PLACEHOLDER =
  /^\W*(tbd|todo|unknown|unclear|not sure|n\/?a|see (the )?(question|above|title|ask))\W*$/i;

/**
 * Phrases that deny a downside or only say the step can be taken back. Each is
 * removed before the remaining words are counted, and finding one means the
 * text must go on to name something after a "but".
 */
const DENIALS: RegExp[] = [
  /^\W*(none|nothing|nil|nope|no)\b/i,
  /\bno (real |actual |meaningful |known |significant |serious |practical |lasting |obvious |particular )?(downsides?|risks?|harm|damage|drawbacks?|problems?|issues?|consequences?|impact|costs?)\b/gi,
  /\bnothing (goes|can go|will go|would go|could go) wrong\b/gi,
  /\bnothing (breaks|changes|happens|is lost|is deleted|is removed|bad)\b/gi,
  /\b(fully |easily |completely |entirely |trivially )?(reversible|revertible|undoable|harmless|risk-free|riskless)\b/gi,
  /\b(is|it's|its|are|perfectly|completely|totally|quite) safe\b/gi,
  /^\W*safe\b/i,
  /\b(low|minimal|negligible|no|little|zero)[- ]risk\b/gi,
  /(^|[.;,:]\s*)(minimal|negligible|trivial|minor|tiny|small|low|not much)\s*(?=[.;,:]|$)/gi,
  /\b(can|could|may) (easily |always |simply |just )?be (undone|reverted|removed|restored|rolled back|taken out|taken back|changed back|deleted again)( again| later| at any time| any time| easily)?/gi,
  /\b(i|we|you) can (easily |always |simply |just )?(undo|revert|remove|restore|roll back|take) (it|this|that|them)( out| back)?( again| later| at any time| any time| easily)?/gi,
  /\beas(y|ily) to (undo|revert|reverse|remove)\b/gi,
  /\b(easily|simply|quickly) (reverted|undone|removed|restored)\b/gi,
];

/** Where a sentence turns from "no harm" to the harm it does name. */
const CONTRAST = /\b(but|however|except|although|though|yet|apart from|other than)\b/i;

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

/** Fewest distinct content words that can describe a consequence ("deletes the backup folder"). */
const MIN_CONTENT_WORDS = 3;

/**
 * True when `text` names no downside: empty, a placeholder, a denial ("none",
 * "no real downside"), or only the statement that the step can be undone.
 *
 * A denial followed by a contrast still passes when what follows the contrast
 * names something: "no risk to data, but the service is down for a minute".
 */
export function isEmptyDownside(text: string | undefined): boolean {
  const trimmed = (text ?? "").trim();
  if (trimmed.length === 0) return true;
  if (PLACEHOLDER.test(trimmed)) return true;
  if (IRREVERSIBLE.test(trimmed) && !NEGATED_IRREVERSIBLE.test(trimmed)) {
    return contentWordCount(trimmed) < 2;
  }

  let denied = false;
  let rest = trimmed;
  for (const pattern of DENIALS) {
    const stripped = rest.replace(pattern, " ");
    if (stripped !== rest) denied = true;
    rest = stripped;
  }
  if (!denied) return contentWordCount(rest) < MIN_CONTENT_WORDS;

  const turn = CONTRAST.exec(rest);
  if (!turn) return true;
  return contentWordCount(rest.slice(turn.index + turn[0].length)) < MIN_CONTENT_WORDS;
}

// ---------------------------------------------------------------------------
// Subjects that still need a question
// ---------------------------------------------------------------------------

const RESERVED_SUBJECTS: Array<{ label: string; pattern: RegExp }> = [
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

/** "nothing is deleted", "no production change": the clause says the subject is NOT touched. */
const NEGATED_CLAUSE = /\b(nothing|not|no|never)\b[^.;,:\n]{0,25}/gi;

/**
 * Labels of the still-a-question subjects the text mentions.
 *
 * Used only to choose the refusal's wording, so it errs toward naming a
 * subject: a wrong label costs a more careful message, a missed one could read
 * as leave to go ahead with a deletion.
 */
export function reservedSubjects(text: string): string[] {
  const cleaned = text.replace(LINK_TARGET, " ").replace(NEGATED_CLAUSE, " ");
  return RESERVED_SUBJECTS.filter(({ pattern }) => pattern.test(cleaned)).map(({ label }) => label);
}

// ---------------------------------------------------------------------------
// The check
// ---------------------------------------------------------------------------

const STILL_A_QUESTION =
  "Still a question: deleting something for good, damage to live data, spending money or a " +
  "usage reset, a new account or vendor commitment, a change of scope, weakening a protection, " +
  "GitHub settings and anything else people outside can see, and a choice of taste or naming " +
  "that is the principal's. A step that your tools' own permission check refused also needs " +
  "the yes: say that in the field.";

const WHAT_A_DOWNSIDE_IS =
  `\`${DOWNSIDE_PARAM}\` must say in one sentence what goes wrong if the answer is yes and that ` +
  "turns out to be a mistake (for example: 'the old key stops working at once and every " +
  "client is locked out until the new one is entered'). 'None', 'reversible' and 'can be " +
  "undone' name no downside.";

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

  const subjects = reservedSubjects(
    [params.title, params.question, params.downsideIfWrong].filter(Boolean).join("\n")
  );
  if (subjects.length > 0) {
    throw new ValidationError(
      `asks.create refused: this permission question names no downside. It mentions ` +
        `${subjects.join(", ")}, which still needs asking, so keep the question and fill in ` +
        `the field. ${WHAT_A_DOWNSIDE_IS} ${STILL_A_QUESTION} Only if the step itself does ` +
        `none of these and nothing can go wrong: do not ask, do it and report it in one ` +
        `line, what you did and how to undo it.`
    );
  }

  throw new ValidationError(
    `asks.create refused: this permission question names no downside. ${WHAT_A_DOWNSIDE_IS} ` +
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
