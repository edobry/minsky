/**
 * The subjects that still need a question (mt#6201).
 *
 * Two checks decide whether a permission question is needless, and both read
 * this list:
 *
 *   - the ask tool: `asks.create` refuses a permission question that names no
 *     downside (`src/adapters/shared/commands/asks-downside-check.ts`). A
 *     subject named in the question decides the refusal's wording: keep the
 *     question and name the downside, or do the step and report it.
 *   - the end of a turn: a turn that ends on a permission question is sent
 *     back once (`.minsky/hooks/permission-question.ts`). A subject named
 *     beside the question makes it a real question, and it passes.
 *
 * Each check used to keep a list of its own, and the second was a copy that
 * went stale: a subject added to one was missing from the other, so the same
 * question was a real one in one place and a needless one in the other. A
 * subject is added HERE, once. `.minsky/hooks/permission-question.test.ts`
 * compares the list each check reads with this one, entry by entry.
 *
 * Lives in `packages/shared` for the reason `ask-approval.ts` does: a hook
 * does not import from `src/`, and both trees already depend on
 * `@minsky/shared`.
 *
 * What the two checks do NOT share is how they read a sentence that denies a
 * subject ("nothing is deleted"). The ask tool drops such a clause before it
 * reads the list. The hook keeps it: it cannot tell "not touched" from "not
 * touched yet", and a question that passes costs less than one sent back
 * wrongly. That difference is each check's own, and stays in its file.
 *
 * A word list cannot be complete. It errs toward naming a subject.
 */

export interface ReservedSubject {
  readonly label: string;
  readonly pattern: RegExp;
}

/** The label each subject is reported under, in refusals and in calibration records. */
export const SUBJECT_LABEL = {
  deleting: "deleting for good",
  credentials: "keys or credentials",
  accounts: "accounts or sign-ins",
  outsideVisible: "GitHub or something people outside can see",
  liveData: "live data",
  moneyOrUsage: "money or usage",
  protection: "a protection",
  scope: "scope",
} as const;

export const RESERVED_SUBJECTS: ReadonlyArray<ReservedSubject> = [
  {
    label: SUBJECT_LABEL.deleting,
    pattern:
      /\bdelet|\beras|\bwip(e|es|ed|ing)\b|\bpurg|\bremov|\btruncat|\boverwrit|\bdestroy|\bdiscard|\bforce[- ]?push|\bget(s|ting)? rid of|\bclear(s|ed|ing)? out|\bthrow(s|ing)? away|\bempt(y|ies|ied|ying) (the |my |your |a )?\w+|\brm -rf?\b|\bfor good\b|\bpermanent|\bcannot be undone|\bdrop(s|ped|ping)? (the |a )?(table|database|column|volume|bucket|index)/i,
  },
  {
    label: SUBJECT_LABEL.credentials,
    pattern:
      /\b(access|api|secret|private|recovery|signing|backup) key\b|\bkeys?\b|\btokens?\b|\bpasswords?\b|\bcredentials?\b|\bsecrets?\b/i,
  },
  {
    label: SUBJECT_LABEL.accounts,
    pattern:
      /\bsign(ing|s|ed)?[- ]?(in|up)\b|\blog(ging|s|ged)?[- ]?in\b|\baccounts?\b|\bsubscription|\bvendor/i,
  },
  {
    label: SUBJECT_LABEL.outsideVisible,
    pattern:
      /\bgithub\b|\bpublic(ly)? (page|site|repo|repository|address|post|release|registry|profile|web)|\bpublish|\bsend(s|ing)? [^.?!]{0,60}?\b(customers?|clients?|outside|partners?|newsletter|mailing list)\b/i,
  },
  {
    label: SUBJECT_LABEL.liveData,
    pattern: /\b(live|production|prod)\b|\bmigrations?\b/i,
  },
  {
    label: SUBJECT_LABEL.moneyOrUsage,
    // "costs" counts only next to an amount: "what work normally costs" is not a spend.
    pattern:
      /\$\s?\d|\bdollars?\b|\bpaid\b|\bpay(s|ing)?\b|\bcosts? (you |us )?(about |around |roughly |up to )?[$\d]|\bspend(s|ing)? |\bbill(ed|ing)\b|\bpurchase|\bmetered\b|\busage reset|\b(use|uses|using|spend|spends|spending) (a|one|the|your|my)( \w+)? reset\b/i,
  },
  {
    label: SUBJECT_LABEL.protection,
    pattern:
      /\bbypass|\boverride|\bskip\w* (the |a |its )?(review|check|guard|gate|hook|queue)|\bwithout (the |a )?(review|check|guard)|\b(disabl|weaken|switch(es|ing)? off|turn(s|ing)? off)\w* (the |a )?(guard|check|hook|protection|alert|gate)/i,
  },
  { label: SUBJECT_LABEL.scope, pattern: /\bscope\b/i },
];

/** Link targets name hosts, not subjects: a link to a commit is not a question about GitHub. */
const LINK_TARGET = /\]\([^)]*\)|\bhttps?:\/\/\S+|\b[a-z]+:\/\/\S+/gi;

// Opening a pull request, or merging an approved one, is normal work, and the
// place it happens in is no subject. The place is taken away only where it is
// that step's own; everywhere else its words stay and name a subject.

/** Where such a step happens: "on GitHub", "into the public repository". */
const STEP_PLACE = String.raw`(?:on|in|into|to)\s+(?:the\s+|our\s+)?(?:public\s+)?(?:github(?:\s+repo(?:sitory)?)?|repo|repository)\b(?!\s+settings)`;

const PULL_REQUEST_NAME = String.raw`(?:pull\s+request|PR)(?:\s+#?\d+)?`;

/**
 * "open a pull request on GitHub": the verb, its object and the place, with
 * nothing between them. Group 1 is the verb and its object.
 */
const OPEN_WITH_PLACE = new RegExp(
  String.raw`(\bopen(?:s|ed|ing)?\s+(?:(?:a|an|the|this|that|my|our)\s+)?(?:(?:new|draft)\s+)*${PULL_REQUEST_NAME})\s+${STEP_PLACE}`,
  "gi"
);

/** "merge it on GitHub", "merge the approved pull request into the repository". */
const MERGE_WITH_PLACE = new RegExp(
  String.raw`(\bmerg(?:e|es|ed|ing)\s+(?:it|this|that|them|(?:(?:the|this|that|my|our)\s+)?(?:approved\s+)?${PULL_REQUEST_NAME}))\s+${STEP_PLACE}`,
  "gi"
);

const PULL_REQUEST = /\b(?:pull\s+request|PR)\b/i;

/** The approval said as a fact: "is approved", "has been approved", "approved and green". */
const APPROVAL_STATED =
  /\b(?:is|are|was|were|been|got|it['’]s|that['’]s)\s+(?:now\s+|already\s+)?approved\b|\bapproved\s+(?:and\b|(?:pull\s+request|PR)\b)/i;

/** A word that speaks against an approval or leaves it open. */
const APPROVAL_IN_DOUBT =
  /\b(?:not|never|cannot|nobody|no\s+one|still|yet|has\s+to|have\s+to|needs?\s+to|must|should|once|until|unless|before|pending|awaiting|waiting|partly|partially)\b|n['’]t\b/i;

function withoutPullRequestStepPlace(text: string): string {
  const opened = text.replace(OPEN_WITH_PLACE, "$1 ");
  const approvedMerge =
    PULL_REQUEST.test(opened) && APPROVAL_STATED.test(opened) && !APPROVAL_IN_DOUBT.test(opened);
  return approvedMerge ? opened.replace(MERGE_WITH_PLACE, "$1 ") : opened;
}

/**
 * `text` without the words that name a place and not a subject:
 *
 *   - a link target;
 *   - the place a pull request is opened in, when it stands directly after
 *     the verb and its object ("open a pull request on GitHub");
 *   - the place of a merge, when it stands directly after the verb and its
 *     object ("merge it on GitHub") AND the text names a pull request, states
 *     its approval as a fact, and holds no word that speaks against an
 *     approval or leaves it open.
 *
 * Every other place keeps its words. One after "and" or "then" belongs to
 * another step ("open a pull request and copy the notes into the public
 * repository"). GitHub settings are a subject. A merge whose approval is
 * denied, still to come or only partly there ("still has to be approved",
 * "nobody has approved it yet", "once it is approved") is not normal work.
 *
 * The words of doubt are read in the whole text, so one that is about
 * something else keeps the place too ("Should I merge it on GitHub?"). That
 * is the intended direction: a kept place names a subject, and for both
 * checks a subject named once too often is the cheap error.
 *
 * Both checks read the list on this text. A check that also drops clauses of
 * its own does so on the result, before {@link subjectsNamedIn}.
 */
export function withoutPlaceWords(text: string): string {
  return withoutPullRequestStepPlace(text.replace(LINK_TARGET, " "));
}

/**
 * Labels of the subjects that `prepared` names, in the order of the list.
 *
 * `subjects` is the list the calling check reads. It defaults to the one list;
 * a check passes the constant it exports, so that a test can compare what each
 * check reads.
 */
export function subjectsNamedIn(
  prepared: string,
  subjects: ReadonlyArray<ReservedSubject> = RESERVED_SUBJECTS
): string[] {
  return subjects.filter(({ pattern }) => pattern.test(prepared)).map(({ label }) => label);
}
