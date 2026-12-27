/**
 * What does a message the operator typed say to an ask?
 *
 * Read from the WHOLE message Minsky found, never from the part an agent
 * quoted: a quote can leave out the "no", the "but" or the question mark of the
 * same sentence. The rules are word lists, not understanding, and they are
 * built to refuse when unsure. A refused answer costs one more line to him. A
 * wrong yes opens a guard he never opened.
 *
 * - Nothing is taken out of a message before it is read. Text in a code block
 *   or in quote marks is read like the rest of it.
 * - A message that asks something answers nothing.
 * - An answer that allows something counts only if EVERY part of the message
 *   is known to be harmless there: a word of agreement, a word of the chosen
 *   option's label or of the ask's title, one of a short list of fillers, or a
 *   plain mark between words. One part that is on no list and nothing is
 *   stored: a word, an emoji, a symbol, a quote mark, the marks of a code
 *   block. A longer list of refusals would not do: there is always another way
 *   to say no. Words that say no, later or only-if stop it also when the title
 *   or the label holds them.
 * - That rule holds for one set of answers, read by one function
 *   (`partInTheWay`): an approval without options, every option of an approval
 *   that is not a no, and on any ask every option whose value OR label says
 *   yes. A yes in either wins over a label or a value that starts like a
 *   refusal, because a guard reads the value and he reads the label.
 * - On an approval, the option that says no is stored only from a message in
 *   which every part is known beside a no.
 * - Any other option must be named by the message: its label, its number or a
 *   word only it has. A message that names another option is refused.
 */
import { isApproveShapedToken } from "@minsky/shared/ask-approval";

import { normalizeWords } from "../principal-words/typed-messages";
import { endsOnQuestion } from "../request-audit/messages";
import type { Ask, AskOption } from "./types";

export type MeaningRefusal =
  | "words-are-a-question"
  | "words-are-no-clear-yes"
  | "words-name-another-option"
  | "words-pick-no-option";

export type Reading =
  | { ok: true; payload: Record<string, string | boolean> }
  | {
      ok: false;
      refusal: MeaningRefusal;
      why: string;
      /** The part of his message that kept it from allowing something, when one part did. */
      blockedBy?: string;
    };

/** What every refusal of his typed words ends on. */
export const ASK_AGAIN = "Ask him once more, in one line.";
const refuse = (refusal: MeaningRefusal, why: string, blockedBy?: string): Reading => ({
  ok: false,
  refusal,
  why: `${why} ${ASK_AGAIN}`,
  ...(blockedBy === undefined ? {} : { blockedBy }),
});

const set = (words: string): Set<string> => new Set(words.split(" "));

/** Words that open a sentence without saying anything. */
const FILLER = set("oh ah well so hm hmm um uh right alright and then please just i");
const YES_WORDS = set(
  "yes yeah yep yup ya ok okay sure approve approved agreed agree proceed confirm confirmed " +
    "lgtm absolutely definitely certainly fine affirmative accepted accept granted allowed correct"
);
const YES_PHRASES = [
  "go ahead",
  "go for it",
  "do it",
  "ship it",
  "sounds good",
  "looks good",
  "that works",
  "that's fine",
  "thats fine",
  "all good",
  "please do",
  "let's do it",
  "lets do it",
  "of course",
  "works for me",
  "good to go",
];
const NO_WORDS = set(
  "no nope nah not never stop wait hold cancel abort decline declined deny denied reject " +
    "rejected neither nor instead rather skip pause nevermind cannot dont wont cant"
);
const NO_STARTS = set(
  "no nope nah don't dont stop decline declined deny denied reject rejected cancel never wait"
);
const NO_PHRASES = ["do not", "not yet", "hold off", "hold on"];
/** Words that make an answer depend on something, or cover only a part. */
const IFS = set(
  "but if unless only except however though although until once after before when provided " +
    "assuming depends maybe perhaps unsure first partly partially part later tomorrow otherwise"
);
/**
 * Words that take an answer back or put it off. Where an answer allows
 * something they always stop it, also when the ask's title or the option's
 * label holds them. The list is closed and need not be complete: there, a word
 * that is on no list stops the answer as well.
 */
const TAKES_BACK = set(
  "leave drop forget scrap disagree refuse refused against none nothing off back undo revert " +
    "keep think doubt doubts actually soon eventually someday minute moment sec"
);
const blocks = (word: string): boolean =>
  NO_WORDS.has(word) ||
  NO_STARTS.has(word) ||
  IFS.has(word) ||
  TAKES_BACK.has(word) ||
  word.endsWith("n't");

/** Words beside a yes that change nothing about it. Short on purpose. */
const HARMLESS = set(
  "please thanks then the it that this them and so just now i oh ah alright with one ones " +
    "good great do go ahead"
);
const HARMLESS_PHRASES = [
  "for me",
  "thank you",
  "as recommended",
  "as you recommended",
  "as suggested",
  "as you suggested",
  "as proposed",
  "as you proposed",
];
/** The longest first, so "as you recommended" is taken before any shorter phrase. */
const KNOWN_PHRASES = [...YES_PHRASES, ...HARMLESS_PHRASES].sort((a, b) => b.length - a.length);

/** Is this single word, standing alone, known where an answer allows something? */
export const isKnownBesideAYes = (word: string): boolean =>
  !blocks(word) && (YES_WORDS.has(word) || HARMLESS.has(word));

/** Does the message hold a word or a phrase of agreement? */
function holdsAYes(words: string[]): boolean {
  const text = ` ${words.join(" ")} `;
  return (
    words.some((word) => YES_WORDS.has(word)) ||
    YES_PHRASES.some((phrase) => text.includes(` ${phrase} `))
  );
}

/** A word: letters and digits, with an apostrophe inside it kept. */
const WORD = /[\p{L}\p{N}]+(?:'\p{L}+)*/gu;

/** The words of a text. */
export const wordsOf = (text: string): string[] => normalizeWords(text).match(WORD) ?? [];

/**
 * Marks between words that change nothing: full stops, exclamation marks, one
 * comma, colon or semicolon, a dash. Closed on purpose. A bracket, a quote
 * mark, a question mark that ended no sentence and marks put together into a
 * face (":(", ";-;") are not in it.
 */
const PLAIN_MARK = /^(?:[.!]+|\u2026|[,;:]|-{1,2}|[\u2013\u2014])$/;

/**
 * What a message holds besides words and plain marks: an emoji, a symbol, a
 * quote mark, the marks of a code block or of a quoted passage. Nobody has
 * read such a part, so it counts like a word that is on no list.
 */
export function partsNotRead(text: string): string[] {
  return normalizeWords(text)
    .replace(WORD, " ")
    .split(" ")
    .filter((part) => part && !PLAIN_MARK.test(part));
}

/**
 * The first part that keeps a message from allowing something, or undefined
 * when every part of it is known to be harmless there. The one reader for
 * every answer that allows something.
 *
 * @param text the whole message, with nothing taken out
 * @param words its words, without those that named an option
 * @param own words that are known for this ask: those of its title and of the chosen option
 * @param named the words of an option's label that the message used to name it
 */
function partInTheWay(
  text: string,
  words: string[],
  own: ReadonlySet<string>,
  named: string[] = []
): { part: string; saysNo: boolean } | undefined {
  const no = [...named, ...words].find(blocks);
  if (no !== undefined) return { part: no, saysNo: true };
  const mark = partsNotRead(text)[0];
  if (mark !== undefined) return { part: mark, saysNo: false };
  let rest = ` ${words.join(" ")} `;
  for (const phrase of KNOWN_PHRASES) rest = rest.split(` ${phrase} `).join("  ");
  const unknown = rest
    .split(" ")
    .find((word) => word && !YES_WORDS.has(word) && !HARMLESS.has(word) && !own.has(word));
  return unknown === undefined ? undefined : { part: unknown, saysNo: false };
}

const inTheWay = (stop: { part: string; saysNo: boolean }): Reading =>
  refuse(
    "words-are-no-clear-yes",
    stop.saysNo
      ? `His message holds "${stop.part}", a word that says no, later or only if, and this ` +
          "answer would allow something."
      : `His message holds "${stop.part}", which is not known to be harmless beside a yes, and ` +
          "this answer would allow something.",
    stop.part
  );

/** Words beside a no that change nothing about it. Short on purpose. */
const BESIDE_A_NO = set(
  "please thanks thank you it that this them the and so just now i oh ah well do yet off on"
);

/** The first part of a message that is not known beside a no, or undefined. */
function partNotKnownBesideANo(
  text: string,
  words: string[],
  own: ReadonlySet<string>
): string | undefined {
  const known = (word: string): boolean =>
    NO_WORDS.has(word) ||
    NO_STARTS.has(word) ||
    word.endsWith("n't") ||
    BESIDE_A_NO.has(word) ||
    own.has(word);
  return partsNotRead(text)[0] ?? words.find((word) => !known(word));
}

/** Words that agree without saying to what. */
const AGREEING = new Set([
  ...YES_WORDS,
  ...set("continue go ahead do it please then good great sounds thanks and of course"),
]);
const POINTING = set("it this that the them now go ahead do please then and so just");
const COMMON = set("the a an it its this that to of for in on at with by from as be is are or one");

/** The sentences of a message. All of it: a code block is read line by line like the rest. */
const sentencesOf = (text: string): string[] =>
  text
    .split(/(?<=[.!?])\s+|\n+|;\s*/)
    .map((sentence) => sentence.trim())
    .filter(Boolean);

const clausesOf = (sentence: string): string[][] =>
  sentence
    .split(/[,:\u2014\u2013]|\s--?\s/)
    .map(wordsOf)
    .filter((clause) => clause.length > 0);

/** A verb in front of its subject asks, whether or not a question mark follows. */
const ASKS_OF: Record<string, Set<string>> = {
  ...Object.fromEntries(
    "can could should shall would will is are was were does may might"
      .split(" ")
      .map((verb) => [verb, set("we you i it this that they there he she")])
  ),
  do: set("we you i they"),
  did: set("we you i they"),
};
const ASKING_WORDS = set("what why how where which who whose whom");

function asks(sentence: string): boolean {
  // A question mark anywhere: "ok?!" ends on "!" and still asks.
  if (endsOnQuestion(sentence) || sentence.includes("?")) return true;
  const words = wordsOf(sentence);
  if (ASKING_WORDS.has(words[0] ?? "")) return true;
  return words.some((word, at) => ASKS_OF[word]?.has(words[at + 1] ?? "") === true);
}

/** Does a clause open with one of the given words or phrases, fillers aside? */
function opensWith(clause: string[], words: Set<string>, phrases: string[]): boolean {
  for (let at = 0; at < clause.length; at++) {
    const rest = `${clause.slice(at).join(" ")} `;
    if (words.has(clause[at] ?? "") || phrases.some((phrase) => rest.startsWith(`${phrase} `))) {
      return true;
    }
    if (!FILLER.has(clause[at] ?? "")) return false;
  }
  return false;
}

const refuses = (words: string[]): boolean =>
  words.some((word) => NO_WORDS.has(word) || word.endsWith("n't"));
const AS_LONG_AS = "as long as";
const depends = (words: string[]): boolean =>
  words.some((word) => IFS.has(word)) || words.join(" ").includes(AS_LONG_AS);
/** The words that make `depends` true, for the notice of a refusal. Decides nothing. */
const conditionIn = (words: string[]): string | undefined =>
  words.find((word) => IFS.has(word)) ??
  (words.join(" ").includes(AS_LONG_AS) ? AS_LONG_AS : undefined);
/** The word that makes `refuses` or `depends` true, for the notice of a refusal. Decides nothing. */
const noOrConditionIn = (words: string[]): string | undefined =>
  words.find((word) => NO_WORDS.has(word) || word.endsWith("n't")) ?? conditionIn(words);

/** True for an answer like "ok, go ahead": it agrees, and names nothing it agrees to. */
export function onlyAgrees(text: string): boolean {
  const words = wordsOf(text);
  return words.length > 0 && words.every((word) => AGREEING.has(word));
}

const START_OF_A_YES = /^(yes|approved?|ok|okay|proceed|go ahead|confirm(ed)?|allow|accept)\b/i;
const START_OF_A_NO =
  /^(no|do not|don't|decline[ds]?|deny|denied|reject(ed)?|refuse[ds]?|block)\b/i;

/** Does this option say yes to the question, in its value or in its label? */
function isAYes(option: AskOption): boolean {
  const value = String(option.value).trim();
  return (
    isApproveShapedToken(value) ||
    START_OF_A_YES.test(value) ||
    START_OF_A_YES.test(option.label.trim())
  );
}

/**
 * Is picking this option the same as saying no to the question? Only when
 * nothing about it says yes. A guard reads the value, so the value "approve"
 * under the label "No objection, merge" is a yes, and a typed "no" must never
 * pick it.
 */
function isANo(option: AskOption): boolean {
  if (isAYes(option)) return false;
  return START_OF_A_NO.test(String(option.value).trim()) || START_OF_A_NO.test(option.label.trim());
}

/**
 * Does picking this option allow something? Every option that says yes does,
 * and on an approval every option that is not a no.
 */
function allows(ask: Ask, option: AskOption): boolean {
  return isAYes(option) || (ask.kind === "authorization.approve" && !isANo(option));
}

const ORDINALS = ["first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth"];
const NUMBERS = ["one", "two", "three", "four", "five", "six", "seven", "eight"];
const ORDINAL = `${ORDINALS.join("|")}|1st|2nd|3rd|[4-8]th|last|latter|former`;
const NUMBER = `\\d+|${NUMBERS.join("|")}`;
const BY_ORDINAL = new RegExp(
  ` (?:the )?(${ORDINAL}) (?:one|option|choice) | the (${ORDINAL})(?= please | $)`,
  "g"
);
const BY_NUMBER = new RegExp(` (?:option|number|choice) (${NUMBER}) |^ (${NUMBER}) $`, "g");

/** The place in the list a number or an ordinal points at, or -1. */
function placeOf(word: string, count: number): number {
  if (word === "last") return count - 1;
  if (word === "latter") return count === 2 ? 1 : -1;
  if (word === "former") return count === 2 ? 0 : -1;
  const listed = Math.max(ORDINALS.indexOf(word), NUMBERS.indexOf(word));
  const place = listed >= 0 ? listed : Number.parseInt(word, 10) - 1;
  return place >= 0 && place < count ? place : -1;
}

interface Naming {
  /** The places of the options this sentence names. */
  named: Set<number>;
  /** The sentence's other words, with what named an option taken out. */
  rest: string[];
  /** The words of the labels and values that named an option here. */
  labelWords: string[];
}

/** A label without what stands in brackets: "(recommended)" is a remark, not the option's name. */
export const nameOf = (label: string): string => label.replace(/\([^)]*\)/g, " ");

/** What stands for an option in a sentence: its label and its value, as words. */
function phrasesOf(option: AskOption): string[] {
  const phrases = [wordsOf(nameOf(option.label)), wordsOf(String(option.value))]
    // "yes" or "approve" as a value names nothing: every agreeing message holds it.
    .filter((words) => words.length > 0 && !words.every((word) => AGREEING.has(word)))
    .map((words) => words.join(" "));
  return [...new Set(phrases)];
}

/** The words only this option has, among all options of the ask. */
function ownWords(options: readonly AskOption[], place: number): Set<string> {
  const wordsAt = (at: number) => {
    const option = options[at] as AskOption;
    return [...wordsOf(nameOf(option.label)), ...wordsOf(String(option.value))];
  };
  const others = new Set(options.flatMap((_, at) => (at === place ? [] : wordsAt(at))));
  return new Set(wordsAt(place).filter((word) => canNameAlone(word) && !others.has(word)));
}

const GENERAL = [AGREEING, NO_WORDS, IFS, FILLER, COMMON, POINTING];

/** Can this word alone stand for the one thing that has it? Not a short, general or number word. */
export const canNameAlone = (word: string): boolean =>
  word.length >= 3 && !/^\d+$/.test(word) && !GENERAL.some((list) => list.has(word));

const TAKEN = "\u0000";

/** Which options a sentence names: by label or value, by number, or by a word only it has. */
function namesIn(options: readonly AskOption[], sentence: string): Naming {
  const named = new Set<number>();
  const labelWords: string[] = [];
  let text = ` ${wordsOf(sentence).join(" ")} `;
  const phrases = options
    .flatMap((option, place) => phrasesOf(option).map((phrase) => ({ phrase, place })))
    // The longest first, so "do not merge" is not read as "merge".
    .sort((a, b) => b.phrase.length - a.phrase.length);
  for (const { phrase, place } of phrases) {
    while (text.includes(` ${phrase} `)) {
      named.add(place);
      labelWords.push(...phrase.split(" "));
      text = text.replace(` ${phrase} `, ` ${TAKEN} `);
    }
  }
  for (const pattern of [BY_ORDINAL, BY_NUMBER]) {
    text = text.replace(pattern, (whole: string, first?: string, second?: string) => {
      const place = placeOf(first ?? second ?? "", options.length);
      if (place < 0) return whole;
      named.add(place);
      return ` ${TAKEN} `;
    });
  }
  const rest = text.split(" ").filter((word) => word && word !== TAKEN);
  options.forEach((_, place) => {
    const own = ownWords(options, place);
    if (rest.some((word) => own.has(word))) named.add(place);
  });
  return { named, rest, labelWords };
}

/**
 * Read a whole message as an answer to an ask.
 *
 * @param option the option the recorder says it picks; undefined for an ask without options
 */
export function readTheMessage(ask: Ask, option: AskOption | undefined, text: string): Reading {
  const sentences = sentencesOf(text);
  if (sentences.some(asks)) {
    return refuse("words-are-a-question", "His message asks something, so it is not an answer.");
  }
  const clauses = sentences.flatMap(clausesOf);
  const agrees = clauses.some((clause) => opensWith(clause, YES_WORDS, YES_PHRASES));
  const saysNo = clauses.some((clause) => opensWith(clause, NO_STARTS, NO_PHRASES));
  const options = ask.options ?? [];

  if (!option || options.length === 0) {
    const all = wordsOf(text);
    if (ask.kind === "authorization.approve") {
      const stop = partInTheWay(text, all, new Set(wordsOf(ask.title)));
      if (stop) return inTheWay(stop);
      if (holdsAYes(all)) return { ok: true, payload: { approved: true } };
      return refuse(
        "words-are-no-clear-yes",
        "This ask is a yes-or-no approval, and his message holds no word of agreement."
      );
    }
    if (all.length === 0 || all.every((word) => AGREEING.has(word) || NO_STARTS.has(word))) {
      return refuse(
        "words-pick-no-option",
        "His message agrees or refuses without saying what, and this ask is not a yes-or-no approval."
      );
    }
    return { ok: true, payload: { message: text.trim() } };
  }

  const chosen = options.indexOf(option);
  const readings = sentences.map((sentence) => namesIn(options, sentence));
  const named = new Set(readings.flatMap((reading) => [...reading.named]));
  const other = [...named].find((place) => place !== chosen);
  if (other !== undefined) {
    return refuse(
      "words-name-another-option",
      `His message names "${options[other]?.label}", which is not the option you gave.`
    );
  }
  const rest = readings.flatMap((reading) => reading.rest);
  const accepted: Reading = {
    ok: true,
    // The shape a pick in the Cockpit stores, so every reader of an answer works unchanged.
    payload: { option: String(option.value), chosen: String(option.value) },
  };
  const label = `"${option.label}"`;
  const own = new Set([
    ...wordsOf(ask.title),
    ...wordsOf(nameOf(option.label)),
    ...wordsOf(String(option.value)),
  ]);

  if (allows(ask, option)) {
    // Turned around: not "no part is known to be bad" but "every part is known to be harmless".
    const stop = partInTheWay(
      text,
      rest,
      own,
      readings.flatMap((reading) => reading.labelWords)
    );
    if (stop) return inTheWay(stop);
    const yes = holdsAYes(wordsOf(text));
    const theOnlyYes =
      options.length <= 2 && options.filter((each) => allows(ask, each)).length === 1;
    if (named.has(chosen) || (yes && theOnlyYes)) return accepted;
    return yes
      ? refuse(
          "words-pick-no-option",
          `His message agrees without naming one of the ${options.length} options.`
        )
      : refuse(
          "words-are-no-clear-yes",
          `${label} allows something, and his message is not a clear yes.`
        );
  }

  if (isANo(option)) {
    const theOnlyNo = options.length <= 2 && options.filter(isANo).length === 1;
    if (agrees || depends(rest) || !(named.has(chosen) || (saysNo && theOnlyNo))) {
      return refuse(
        "words-pick-no-option",
        `His message is not a clear pick of ${label}.`,
        // The part named for the notice: a condition, or the yes that stands beside this no.
        conditionIn(rest) ??
          (agrees ? wordsOf(text).find((word) => YES_WORDS.has(word)) : undefined)
      );
    }
    // On an approval nothing is stored from a message that holds an unknown part, a no included.
    const unknown =
      ask.kind === "authorization.approve" ? partNotKnownBesideANo(text, rest, own) : undefined;
    if (unknown === undefined) return accepted;
    return refuse(
      "words-pick-no-option",
      `His message holds "${unknown}", which is not known beside a no, so it is not a clear ` +
        `pick of ${label}.`,
      unknown
    );
  }

  if (!named.has(chosen)) {
    return refuse(
      "words-pick-no-option",
      `His message does not name ${label}: not by its label, its number or a word only it has.`
    );
  }
  const naming = readings.filter((reading) => reading.named.has(chosen));
  const stopped = naming.find((reading) => refuses(reading.rest) || depends(reading.rest));
  if (stopped) {
    return refuse(
      "words-pick-no-option",
      `The sentence that names ${label} also holds a no or a condition.`,
      noOrConditionIn(stopped.rest)
    );
  }
  return accepted;
}

const BARE_NO = set("no nope nah");
const A_PLACE = new RegExp(
  `^(?:the )?(${ORDINAL})(?: (?:one|option|choice))?$|^(?:option|number|choice) (${NUMBER})$`
);
/** What may close an answer: full stops and exclamation marks. */
const CLOSING = /[\s.!\u2026]+$/u;

export type BareAnswer = "yes" | "no" | "number" | "place" | "label";

/**
 * Is a text exactly one answer and nothing more? A bare yes ("yes", "go
 * ahead"), a bare no, a bare number, the place of an option ("the second one",
 * "option 2"), or exactly the label of one option, closed by nothing but full
 * stops or exclamation marks. One more word, a comma, a question mark, a quote
 * mark or an emoji, and it is not.
 *
 * Narrower than `readTheMessage` on purpose. It is asked where more words
 * could be meant for something else than this answer: of the last part of a
 * numbered reply, and of the words before a number inside a line.
 *
 * @param options the options of the ask the text answers; without them no label counts, and a
 *   place is not checked against their number
 */
export function bareAnswerOf(text: string, options?: readonly AskOption[]): BareAnswer | undefined {
  const core = normalizeWords(text).replace(CLOSING, "");
  const said = wordsOf(core).join(" ");
  if (said === "") return undefined;
  const isALabel = (options ?? []).some((option) =>
    [option.label, nameOf(option.label)].some((label) => {
      const whole = normalizeWords(label).replace(CLOSING, "");
      return core === whole || (core === said && said === wordsOf(label).join(" "));
    })
  );
  if (isALabel) return "label";
  // Words and single spaces only: any other mark is more than the answer.
  if (core !== said) return undefined;
  if (YES_WORDS.has(said) || YES_PHRASES.includes(said)) return "yes";
  if (BARE_NO.has(said)) return "no";
  const inTheList = (word: string): boolean =>
    options === undefined || placeOf(word, options.length) >= 0;
  if (/^\d{1,3}$/.test(said)) return inTheList(said) ? "number" : undefined;
  const place = A_PLACE.exec(said);
  return place && inTheList(place[1] ?? place[2] ?? "") ? "place" : undefined;
}
