// Does a text give the person a step to carry out? (mt#5635)
//
// Library for `handed-back-work-check`. It reads the REQUEST ("click Generate key and copy the key",
// "please open Terminal yourself", "the restart is yours to run"), not a reason given for it.
// Earlier checks of this family looked for a claim ("requires access", "I can't", "shall I") and
// stayed silent on a plain request.
//
// A bare imperative is not enough: agents also write their own plans that way ("Restart the
// service"). A step counts when the text is addressed to the reader: a heading or lead line that
// names the reader's part, "you" or "your" in the step itself, a request beside it, or an answer
// wanted in this chat.
//
// Whether the step was avoidable is not decided here. Only the agent can judge that.
//
// Pure: no I/O, no clock, no state.
//
// @see docs/architecture/hooks/handed-back-work-check.md: what it misses, and the measurements

import { elideQuotedAndCodeContexts } from "./elision";
import { blankSameLength } from "../../packages/domain/src/text/prose-elision";

/** Why a request that gives a step is left alone. */
export type StepPassReason = "approval" | "person-only" | "money-or-usage";

/** One thing to do. "Approve the card and restart the service" has two. */
export interface Act {
  verb: string;
  /** Its own words, with the place it is done in: "In the settings, add the key". */
  words: string;
}

export interface HandedOverStep {
  /** `asked`: "please open …", "you'll need to …". `told`: "Open …". `owned`: "yours to run". */
  kind: "asked" | "told" | "owned";
  /** What is to be done, in order. */
  acts: Act[];
  /** The clause that gives the step, with quotes and code blanked: what was judged. */
  clause: string;
  /** The same clause as the writer wrote it, without markup. */
  quote: string;
}

export interface HandedOverSteps {
  steps: HandedOverStep[];
  /** Set when every act is one of these; the request is then left alone. */
  pass?: StepPassReason;
}

// ---------------------------------------------------------------------------
// Words
// ---------------------------------------------------------------------------

/** Operating something with one's own hands. */
const LABOUR =
  "open|click|press|tap|go\\s+to|visit|navigate|sign\\s+(?:in|out|up)|log\\s+(?:in|out)|create|generate|add|" +
  "paste|copy|enter|type|fill|run|execute|re-?run|restart|relaunch|reopen|reload|refresh|quit|install|" +
  "uninstall|enable|disable|turn\\s+(?:on|off|it|them|the)|switch|toggle|flip|set|change|edit|save|upload|" +
  "download|connect|reconnect|disconnect|unlock|plug|unplug|scan|select|close|remove|delete|revoke|rotate|" +
  "rename|move|drag|start|stop|kill|finish|complete|register|pay|buy|top\\s+up|merge|push|deploy|share|" +
  "export|import|attach|record|put|bring|launch|reboot|update|upgrade|cancel|check|look\\s+up|find\\s+out|" +
  "try|send|clear|point|give|pass\\s+on|forward";
/** A yes in the person's own hands: a card, a prompt, a permission. */
const APPROVAL = "accept|approve|allow|grant|authorize|confirm";
const DO = `(?:${LABOUR}|${APPROVAL})`;

const FROM_HERE_ON = "(?=([\\s\\S]*))";
/** "In the same place, …", "Once it is open, …". A dot inside a site name does not end it. */
const COMMA_LEAD =
  "(?:(?:once|when|after|before|if|in|at|on|under|from|to|there|next\\s+time|while)\\b" +
  "(?:[^,.\\n]|\\.(?=\\S)){0,140},\\s*)";
const WORD_LEAD =
  "(?:(?:then|now|first|next|finally|also|and|or|please|just|simply|second|third|after\\s+that),?\\s+)";
const IMPERATIVE = new RegExp(`^(?:${COMMA_LEAD}|${WORD_LEAD}){0,3}(${DO})${FROM_HERE_ON}`, "i");

/** "please open", "you'll only have to open", "can you open", "you'd open". */
const ASKED = new RegExp(
  "\\b(?:you(?:'ll|\\s+will)?\\s+(?:(?:only|just|still|also|then)\\s+)?(?:need|have)\\s+to|you\\s+must|you(?:'(?:ll|d)|\\s+(?:will|would))|" +
    "I\\s+need\\s+you\\s+to|(?:can|could|would|will)\\s+you|please)\\s+" +
    `(?:also\\s+|first\\s+|then\\s+|just\\s+|now\\s+)?(${DO}|do)${FROM_HERE_ON}`,
  "i"
);

/**
 * "needs you to run", "yours to run", "only you can do", "for you to paste", "needs a key from
 * you". What is "yours to set" (or change, move, give) is a decision.
 */
const OWNED_ACT = new RegExp(
  `\\b(?:(?:needs?|need|waiting\\s+(?:on|for))\\s+you\\s+to\\s+(?:\\w+\\s+)?(${DO})\\b|` +
    `yours\\s+to\\s+(?!(?:set|change|move|give)\\b)(${DO})\\b|` +
    `only\\s+you\\s+can\\s+(${DO}|do|make|give)\\b|for\\s+you\\s+to\\s+(${DO})\\b|` +
    `(needs?)\\s+(?:a|an|the|your)\\b[^.?!\\n]{0,50}?\\bfrom\\s+you\\b)`,
  "i"
);

/** The next act of the same clause: "…, copy it", "… and then restart the service". */
const NEXT_ACT = new RegExp(
  "(?:,\\s*(?:(?:and|then|&)\\s+)*|\\s+\\(?(?:(?:and|then|&)\\s+)+)" +
    `(?:(?:also|just|please|next|finally|afterwards|after\\s+that),?\\s+)?(${DO}|do)\\b`,
  "gi"
);
/** What one opens to look at, or by its name: "open the app", "open Safari". */
const OPENS_A_VIEW =
  /\bopen\s+(?:\S+\s+){0,2}?(?:app|application|page|tab|site|website|settings|preferences|menu|link|browser|window|panel|pane|dialog|dashboard|console|screen|list|chat|message|e?mail|inbox|card|prompt|form|file|folder|document)\b/i;
const OPENS_BY_NAME = /\b[Oo]pen\s+(?:the\s+)?[A-Z][a-z]/;
/**
 * The way to the next act is no act of its own: "open the app and tap Allow". To open a port, a
 * ticket or an account is work.
 */
const isTheWay = ({ verb, words }: Act): boolean =>
  /^(?:go\s+to|visit|navigate)$/i.test(verb) ||
  (/^open$/i.test(verb) && (OPENS_A_VIEW.test(words) || OPENS_BY_NAME.test(words)));
/** "In the settings, …" says where the acts of a clause are done. "Once it is open, …" says when. */
const PLACE = /^\s*(?:in|at|on|under|from|to|there)\b/i;

/** A heading or lead line that names the reader's part. */
const READERS_PART =
  /\b(?:what\s+i\s+need\s+from\s+you|waiting\s+(?:on|for)\s+you|needs?\s+you\b|needed\s+from\s+you|(?:things?|steps?|items?|jobs?)\b[^.\n]{0,30}\b(?:for|from)\s+you|(?:one|two|three|four|\d+)\s+(?:small\s+)?(?:steps?|things?)\s+left|(?:both|all|is|are|still|that\s+one's)\s+yours\b|yours\s+to\s+\w+|only\s+you\s+can|left\s+for\s+you)\b/i;
/** The heading of the writer's own plan, of a choice, or of what a program does ("It will:"). */
const WRITERS_PLAN =
  /\b(?:I'll|I\s+will|I'd|I\s+would|my\s+(?:plan|next|recommendation)|next\s+steps?|the\s+plan|plan\s+is|proposal|proposed|recommend\w*|options?|what\s+(?:changes|it\s+does|I))\b|\b(?!you\b)\w+\s+(?:will|would)\s*:$/i;
/** "a. Restart it", "**Restart it** (my recommendation)": what the writer does once it is chosen. */
const OPTION_ITEM =
  /^\s*(?:(?:[-*•]|\d+[.)])\s+)?(?:\*\*)?[a-e][.)]\s|\((?:my\s+)?recommend(?:ed|ation)\)/i;

/** "your settings", and not "your pick": that names a choice beside a step of the writer's. */
const YOU = /\b(?:you|yours|yourself|your(?!\s+(?:pick|decision|call|choice|ok|okay|word)\b))\b/i;
/**
 * The reader is to report back in this chat, so the step before it is the reader's. "Tell me and
 * I'll do it" asks for a yes to the writer's own plan and does not count.
 */
const ANSWER_HERE =
  /\b(?:then\s+tell\s+me\b|(?:tell\s+me|let\s+me\s+know)\s+(?:when|once|as\s+soon|whether|what|which|where|the|if\s+(?!you\b))|paste\b[^.\n]{0,60}\bhere\b|(?:write|say|reply|answer)\s+[\u00b7\w]+\s*(?:here|when|once|after)|(?:send|give|show)\s+me\s+(?:the|an?|what|its|another)\b)/i;

/** An offer, or how to undo something. */
const OPTIONAL =
  /\b(?:if|when(?:ever)?)\s+you(?:'d|\s+would|\s+don't|\s+do\s+not)?\s+(?:want|like|prefer|rather|ever|care)\b|\b(?:to|if\s+you)\s+(?:undo|revert|restore|bring\s+(?:it|them)\s+back|roll\s+(?:it\s+)?back|turn\s+(?:it|this)\s+(?:(?:back\s+)?off|back\s+on))\b|^\W*to\s+turn\s+(?:it|this)\s+on\b|\boptional(?:ly)?\b/i;
/** A pointer to a result: "Open the preview to see it". */
const LOOKS = "(?:open|visit|go\\s+to|try|refresh|reload|check)";
const A_RESULT = "(?:preview|prototype|page|report|artifact|demo|video|screenshot|result)s?";
const LOOK_VERB = new RegExp(`^${LOOKS}$`, "i");
const LOOK_ONLY = new RegExp(
  "\\b(?:to\\s+(?:see|look|read|view|watch|try|compare|play)|and\\s+(?:look|see|read|compare)|" +
    `${LOOKS}\\s+(?:\\S+\\s+){0,2}?${A_RESULT})\\b`,
  "i"
);
const isALook = ({ verb, words }: Act): boolean => LOOK_VERB.test(verb) && LOOK_ONLY.test(words);
/** The writer is the subject: "Once it finishes, I'll …". */
const WRITER = /\b(?:I|we)\b/;
/** What is left to the reader is a judgement or a yes, not a step. */
const JUDGEMENT =
  /\b(?:decision|decide|answer\w*|question|choice|choose|call|pick|ruling|say|preference|opinion|judg\w+|review|reading|look|permission|approval|consent|authori[sz]ation|yes)\b/i;
/** "Nothing is needed from you", "you don't need to …". */
const DENIED_BEFORE =
  /\b(?:no|nothing|none|never|not|isn't|aren't|doesn't|don't|without)\b[^.!?\n]{0,60}$/i;
/** "Should I …?" and "which one would you change?" ask for an answer. */
const ASKS_FOR_AN_ANSWER =
  /^(?:should|shall|do\s+you)\b|\b(?:which|what|how|where|when|why)\b[^.?!]*\b(?:would|will|could|can)\s+you\b/i;

/** Only the person's body or device can do it. */
const PERSON_ONLY =
  /\b(?:passkey|captcha|touch\s*id|face\s*id|fingerprint|(?:one-time|verification|2fa|two-factor|sms|six-digit)\s+codes?|your\s+phone|cable|lid|power\s+button)\b/i;
/** Spending is the person's, whoever does the click. */
const MONEY_OR_USAGE =
  /\b(?:pay|payment|buy|purchase|billing|invoice|subscri\w+|credit\s+card|spending\s+limit|(?:to|upgrade)\s+(?:GitHub\s+)?Pro\b|(?:usage|quota|limit|Fable|Opus|weekly)\s+resets?|resets?\s+(?:is|are)\s+yours|top\s+up)\b/i;
/** "tap Allow": a yes given on a button. */
const PRESSES = /^(?:tap|click|press|select)$/i;
const YES_BUTTON =
  /\b(?:tap|click|press|select)\s+(?:on\s+)?(?:the\s+)?(?:allow|approve|accept|confirm|ok|yes)\b/i;
/** Beside the act, so no reason to pass it: "… so that your phone reconnects". */
const ASIDE = "(?:so(?:\\s+that)?|because|since|until|before|after|once|when|while)\\b";
const SIDE_CLAUSE = new RegExp(`[,;]?\\s${ASIDE}[^,;]*`, "gi");
const OPENS_ASIDE = new RegExp(`^\\s*${ASIDE}`, "i");

/** After the verb: a small word that opens an object or a place … */
const OBJECT_WORD =
  /^\s+(?:the|a|an|your|my|its|it|them|this|that|these|those|both|each|all|any|one|two|in|into|on|at|to|with|for|here|there|out|up|off|back|again|and|or|from|as|whether|if)\b/i;
/** … or a name, a link or code. "Test helpers", "Stop behaves" and the label "Deploy:" have none. */
const NAMED_OBJECT = /^\s+(?:[A-Z(<*\u00b7]|\w+\s+(?:in|on|at|to|from|into)\b)/;
/** "Set for Monday", "Open for you", "open from last week": how things are, not what to do. */
const IS_A_STATE = /^(?:set\s+(?:to|for)|open\s+(?:for|from|on|since|until|with|and|or))\b/i;

const ONLY_APPROVAL = new RegExp(`^(?:${APPROVAL})$`, "i");
/** More than a yes: "confirm whether it still runs", "approve it by running the command". */
const MORE_THAN_A_YES =
  /\bconfirm\s+(?:whether|if)\b|\bby\s+(?:running|executing|typing|entering|pasting|adding|creating|editing|setting|changing|installing|uploading)\b/i;
const TO_APPROVE = new RegExp(
  `\\b(?:${APPROVAL})\\s+(?:the|this|that|these|my)\\s+(?:next\\s+)?\\w+`,
  "gi"
);
/** What a yes is given to: "allow it to read and change the files" is one act. */
const YES_TO = new RegExp(
  `\\bto\\s+(?:${DO}|read|write|use|see|access|do|make|keep|let|help)\\b`,
  "i"
);
/** "…, then restart it" comes after the yes and is not what the yes is given to. */
const COMES_NEXT = /\b(?:then|next|finally|afterwards|after\s+that)\b/i;
/**
 * From here on somebody else acts, to the end of the clause: "… so I can deploy it and restart the
 * service", "…, and the installer will finish and close the window".
 */
const MODAL = "(?:(?:can|could|will|would|may|might)|\\S+'ll)\\b";
const OTHERS_ACT = new RegExp(
  "(?:,\\s*|\\s)(?:which\\b|(?:so(?:\\s+that)?|and|then|but)\\s+(?:then\\s+)?(?:I|we)\\b|" +
    `that\\s+(?:I|we)\\s+${MODAL}|` +
    `so(?:\\s+that)?\\s+(?!you\\b)(?:\\S+\\s+){0,4}?${MODAL}|` +
    `(?:and|then|but)\\s+(?:then\\s+)?(?=(?:the|this|that|it|they|everything)\\b)(?:\\S+\\s+){0,4}?${MODAL})` +
    "[\\s\\S]*$|,\\s*(?:I|we)\\b[\\s\\S]*$",
  "i"
);
/** The writer acts up to the comma: "after I deploy and restart, …". */
const WRITERS_ASIDE =
  /(?:,\s*|\s)(?:because|since|until|before|after|once|when|while)\s+(?:I|we)\b[^,;]*/gi;
/** After a verb that needs no object: "…, then reboot.", "… and log in, then wait". */
const COMPLETE = new RegExp(`^\\s*(?:$|[,.;:!)])|^\\s+(?:(?:now|again|yourself)\\b|${ASIDE})`, "i");
const objectFollows = (rest: string): boolean => OBJECT_WORD.test(rest) || NAMED_OBJECT.test(rest);
const deniedBefore = (clause: string, index: number): boolean =>
  DENIED_BEFORE.test(clause.slice(0, index));

// ---------------------------------------------------------------------------
// Structure
// ---------------------------------------------------------------------------

const LIST_ITEM = /^\s*(?:[-*•]|\d+[.)])\s+/;
const isItem = (line: string): boolean => LIST_ITEM.test(line);
const isHeading = (line: string): boolean =>
  /^\s*#+\s/.test(line) || /^\s*\*\*[^*]+\*\*[^.]{0,60}$/.test(line);
const introduces = (line: string): boolean => line.endsWith(":") || isHeading(line);

/** Without heading marks, bold marks and link targets. */
const plain = (line: string): string =>
  line
    .replace(/^\s*#+\s*/, "")
    .replace(/\*\*|__/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1");

/** Paragraphs and lists. A heading or lead line belongs to what it introduces. */
function blocksOf(text: string): string[][] {
  const blocks: string[][] = [];
  let current: string[] = [];
  let afterGap = false;
  for (const raw of text.split("\n")) {
    const line = raw.trimEnd();
    if (!line.trim()) {
      afterGap = true;
      continue;
    }
    const previous = current[current.length - 1];
    if (previous !== undefined) {
      const joins =
        (!afterGap && !isHeading(line)) ||
        introduces(previous) ||
        (isItem(line) && current.some(isItem));
      if (!joins) {
        blocks.push(current);
        current = [];
      }
    }
    current.push(line);
    afterGap = false;
  }
  if (current.length > 0) blocks.push(current);
  return blocks;
}

/** Where one clause ends, bold marks included: "**Before that:** open …" is two clauses. */
const CLAUSE_END = /(?<=[.!?](?:\*\*|__)?)\s+|:(?:\*\*|__)?\s+|;\s+|\s[–—]\s/;

/** The clauses of a line, still with their markup. Each is a piece of the line as it stands. */
function clausesOf(line: string): string[] {
  return line
    .replace(LIST_ITEM, "")
    .split(CLAUSE_END)
    .map((clause) => clause.trim())
    .filter((clause) => clause.length > 0);
}

const indentOf = (line: string): number => line.length - line.trimStart().length;

/**
 * How deep the choices of a block stand: the items that are options, and the items right under a
 * question. A step listed below an option is deeper, so it is still read.
 */
function choiceIndents(block: string[]): Set<number> {
  const indents = new Set(block.filter((line) => OPTION_ITEM.test(line)).map(indentOf));
  block.forEach((line, index) => {
    const next = block[index + 1];
    if (next === undefined || !isItem(next) || !/\?[\s*_)]*$/.test(line)) return;
    if (!isItem(line) || indentOf(next) > indentOf(line)) indents.add(indentOf(next));
  });
  return indents;
}

function namesReadersPart(text: string): boolean {
  const match = READERS_PART.exec(text);
  return match !== null && !deniedBefore(text, match.index);
}

/** Quotes, code and tables are blanked: they show or name something, they ask for nothing. */
function readable(text: string): string {
  return elideQuotedAndCodeContexts(text.replace(/’/g, "'")).replace(/^\s*\|.*$/gm, (row) =>
    blankSameLength(row)
  );
}

// ---------------------------------------------------------------------------
// Recognition
// ---------------------------------------------------------------------------

/** A step before its quote is looked up. */
type FoundStep = Omit<HandedOverStep, "quote">;

function isAYes({ verb, words }: Act): boolean {
  const own = words.replace(SIDE_CLAUSE, " ");
  if (ONLY_APPROVAL.test(verb)) return !MORE_THAN_A_YES.test(own);
  return PRESSES.test(verb) && YES_BUTTON.test(own);
}

/**
 * What a request consists of. Each act gets its own words, so that a yes or a look does not cover
 * the work beside it. Left out are the way to the next act and a mere look at a result.
 */
function actsOf(first: Act, text: string, before: string): Act[] {
  const rest = text.replace(OTHERS_ACT, "").replace(WRITERS_ASIDE, "");
  let current = { ...first };
  const acts = [current];
  let from = 0;
  for (const next of rest.matchAll(NEXT_ACT)) {
    const verb = next[1] ?? "";
    const end = next.index + next[0].length;
    const after = rest.slice(end);
    const between = rest.slice(from, next.index);
    // "Turn on notifications": a verb of two words needs no article to be told from a noun.
    if (!/\s/.test(verb) && !objectFollows(after) && !COMPLETE.test(after)) continue;
    const soFar = { verb: current.verb, words: current.words + between };
    if (isAYes(soFar) && YES_TO.test(between) && !COMES_NEXT.test(next[0])) continue;
    current.words += between;
    current = { verb, words: verb };
    acts.push(current);
    from = end;
  }
  current.words += rest.slice(from);
  const last = current;
  const place = PLACE.test(before) ? before : "";
  return acts
    .filter((act) => !(act !== last && isTheWay(act)) && !isALook(act))
    .map(({ verb, words }) => ({ verb, words: `${place}${words}` }));
}

/** "Please open …" and "yours to run": addressed by their own wording. A mere look has no acts. */
function addressedStep(clause: string): FoundStep | undefined {
  const asked = ASKED.exec(clause);
  const rest = asked?.[2] ?? "";
  // "Please send me …" is plain enough. "You said you would upgrade later" shows why the rest needs
  // an object.
  const isPlain = /^(?:please|(?:can|could|would|will)\s+you|I\s+need\s+you)\b/i.test(
    asked?.[0] ?? ""
  );
  if (
    asked?.[1] &&
    (objectFollows(rest) || /^\W*$/.test(rest) || (isPlain && /^\s+\w/.test(rest))) &&
    !deniedBefore(clause, asked.index) &&
    !ASKS_FOR_AN_ANSWER.test(clause)
  ) {
    const first = { verb: asked[1], words: asked[1] };
    const acts = actsOf(first, rest, clause.slice(0, asked.index));
    // A walkthrough describes why the reader would open the view. Retain any later work.
    if (/^you(?:'d|\s+would)\s+/i.test(clause) && DESCRIBES_VIEW.test(acts[0]?.words ?? "")) {
      acts.shift();
    }
    return { kind: "asked", clause, acts };
  }
  const owned = OWNED_ACT.exec(clause);
  const verb = owned?.slice(1).find((group) => group !== undefined);
  if (owned && verb && !deniedBefore(clause, owned.index) && !JUDGEMENT.test(clause)) {
    // What it is done to may stand before the verb: "At 95%, the reset is yours to press."
    const from = clause.lastIndexOf(",", owned.index) + 1;
    const end = owned.index + owned[0].length;
    const first = { verb, words: clause.slice(from, end).replace(OPENS_ASIDE, "") };
    return {
      kind: "owned",
      clause,
      acts: actsOf(first, clause.slice(end), clause.slice(0, from)),
    };
  }
  return undefined;
}

// Read the subject of this instruction, not the whole paragraph. A request in
// the next sentence is still a request, even on the same list item.
const WORK_LEFT = /\bstill\s+to\s+do\s*:?\s*$/i;
const REPORTED_JOB =
  /\b(?:hand(?:ed|ing)?\s+me\s+(?:a|the)\s+(?:job|task)|asked\s+me\s+to)\b[^.!?]*:\s*$/i;
const WAITING_CHOICE =
  /\b(?:waiting\s+(?:on|for)|awaiting)\s+your\s+(?:choice|decision|pick|call)\s*:\s*$/i;
const CONDITIONAL_NOTICE =
  /^(?:if\b[^,.;!?]{0,90}\b(?:pop-?up|dialog|notice|warning|prompt|alert|window)\b[^,.;!?]{0,60}\b(?:appears?|returns?|comes?\s+back|shows?\s+up|pops?\s+up|still\s+there)\b[^,.;!?]*,|(?:press|click|tap|select|dismiss|close)\b[^,.;!?]{0,60}\bif\s+you\s+(?:ever\s+)?(?:see|get|encounter)\s+(?:one|it|another|a|the)\b)/i;
// A walkthrough of a view is different from "You'd open Settings and paste the key".
const DESCRIBES_VIEW =
  /^open\s+(?:the\s+)?(?:log|page|view|report|dashboard)\s+to\s+(?:trust|understand|inspect|read|review|see|check)\b/i;

function describedWork(lead: string, clause: string, listOfWork: boolean): boolean {
  if (CONDITIONAL_NOTICE.test(clause)) return true;
  if (WAITING_CHOICE.test(lead) && /\bor\b/i.test(clause)) return true;
  if (REPORTED_JOB.test(lead)) return true;
  return (
    (WORK_LEFT.test(lead) || listOfWork) &&
    /\b(?:bring|show|give|tell|send|report\s+to)\s+you\b/i.test(clause)
  );
}

/** "Open …": an imperative, which the block has to address to the reader. */
function toldStep(clause: string): FoundStep | undefined {
  if (clause.endsWith("?")) return undefined;
  const match = IMPERATIVE.exec(clause);
  const verb = match?.[1];
  const rest = match?.[2] ?? "";
  if (!verb) return undefined;
  const before = clause.slice(0, clause.length - rest.length - verb.length);
  // "Then reboot." is a command. "Reboot" alone may be a label or the name of what is planned.
  const isCommand = objectFollows(rest) || (before.trim() !== "" && COMPLETE.test(rest));
  if (!isCommand || IS_A_STATE.test(`${verb}${rest}`)) return undefined;
  // "STOP holds on all five": a name in capitals.
  if (verb === verb.toUpperCase()) return undefined;
  if (WRITER.test(before)) return undefined;
  return { kind: "told", clause, acts: actsOf({ verb, words: verb }, rest, before) };
}

function reasonToPass(act: Act): StepPassReason | undefined {
  if (isAYes(act)) return "approval";
  const own = act.words.replace(SIDE_CLAUSE, " ");
  if (PERSON_ONLY.test(own)) return "person-only";
  if (
    /^(?:plug|unplug|connect|disconnect)$/i.test(act.verb) &&
    /\b(?:plug(?: in)?|unplug|connect|disconnect) (?:your |the |a )?physical (?:token|key|switch)\b/i.test(
      own
    )
  ) {
    return "person-only";
  }
  if (MONEY_OR_USAGE.test(own)) return "money-or-usage";
  return undefined;
}

/** Why the whole request is left alone: every act has a reason. The heaviest one is named. */
function passReason(steps: HandedOverStep[]): StepPassReason | undefined {
  const reasons = steps.flatMap((step) => step.acts.map(reasonToPass));
  if (reasons.includes(undefined)) return undefined;
  const heaviestFirst: StepPassReason[] = ["money-or-usage", "person-only", "approval"];
  return heaviestFirst.find((reason) => reasons.includes(reason));
}

/** The steps the text gives its reader, or null when it gives none. */
export function findHandedOverSteps(text: string): HandedOverSteps | null {
  const steps: HandedOverStep[] = [];
  let heading = "";
  let readersSection = false;
  const scanned = readable(text);
  // Blanking keeps every position, so a clause stands at the same place in both texts.
  const quoted = (step: FoundStep, piece: string): HandedOverStep => {
    const at = scanned.indexOf(piece);
    return { ...step, quote: plain(text.slice(at, at + piece.length)).trim() };
  };
  for (const block of blocksOf(scanned)) {
    const first = block[0] ?? "";
    if (isHeading(first)) {
      heading = plain(first);
      readersSection = namesReadersPart(heading);
    }
    const joined = plain(block.join(" "));
    const readersPart = readersSection || namesReadersPart(joined);
    const choices = choiceIndents(block);
    const told: HandedOverStep[] = [];
    let asksReader = false;
    // "Please approve these steps:" says what a yes is wanted for: the items below it …
    let approvedBelow = Infinity;
    for (const line of block) {
      const depth = isItem(line) ? indentOf(line) : -1;
      if (depth <= approvedBelow) approvedBelow = Infinity;
      const isChoice = choices.has(depth);
      const listOfWork = depth >= 0 && WORK_LEFT.test(plain(first));
      // … or the rest of its sentence.
      let approvedFrom = Infinity;
      for (const piece of clausesOf(line)) {
        const clause = plain(piece).trim();
        if (OPTIONAL.test(clause)) continue;
        const at = line.indexOf(piece);
        const end = at + piece.length;
        const isApproved =
          depth > approvedBelow ||
          (at >= approvedFrom && !/[.!?]\S*\s/.test(line.slice(approvedFrom, at)));
        if (isApproved) continue;
        const addressed = addressedStep(clause);
        if (addressed?.kind === "asked") {
          asksReader = true;
          const introducesIt = /:(?:\*\*|__)?$/.test(piece) || line[end] === ":";
          // A mere look has no acts, and asks for no yes.
          const isOnlyAYes = addressed.acts.length > 0 && addressed.acts.every(isAYes);
          if (introducesIt && isOnlyAYes) {
            if (/^[:*_\s]*$/.test(line.slice(end))) approvedBelow = depth;
            else approvedFrom = end;
          }
        }
        if (addressed) {
          if (addressed.acts.length > 0) steps.push(quoted(addressed, piece));
          continue;
        }
        if (isChoice || describedWork(plain(line.slice(0, at)), clause, listOfWork)) continue;
        const step = toldStep(clause);
        if (step?.acts.length) told.push(quoted(step, piece));
      }
    }
    // Who is asked for one thing is meant by the next: "Please approve it. Then restart it."
    // No writer pastes in their own plan: "Paste this into the box" is always the reader's.
    const addressesReader =
      asksReader ||
      readersPart ||
      ANSWER_HERE.test(joined) ||
      told.some(
        (step) => YOU.test(step.clause) || step.acts.some((act) => /^paste$/i.test(act.verb))
      );
    // "…, then tell me and I'll watch": what the writer does after it is not the writer's plan.
    // "Approve the plan": what a yes is asked for is not the plan that is written here.
    const lead = plain(first)
      .replace(/\bthen\s+tell\s+me\b.*$/i, "")
      .replace(TO_APPROVE, "");
    const writersPlan = WRITERS_PLAN.test(`${heading} ${lead}`) && !readersPart;
    if (addressesReader && !writersPlan) steps.push(...told);
  }
  if (steps.length === 0) return null;
  const pass = passReason(steps);
  return { steps, ...(pass ? { pass } : {}) };
}
