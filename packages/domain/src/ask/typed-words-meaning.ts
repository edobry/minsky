/**
 * What does a message the operator typed say to an ask?
 *
 * Read from the WHOLE message Minsky found, never from the part an agent
 * quoted: a quote can leave out the "no", the "but" or the question mark of the
 * same sentence. The rules are word lists, not understanding, and they are
 * built to refuse when unsure. A refused answer costs one more line to him. A
 * wrong yes opens a guard he never opened.
 *
 * - A message that asks something answers nothing.
 * - An option that allows something (an approval, a yes) needs a message that
 *   clearly agrees and holds no refusal and no condition. A "no" can never be
 *   read as one.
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
  | { ok: false; refusal: MeaningRefusal; why: string };

const ASK_AGAIN = "Ask him once more, in one line.";
const refuse = (refusal: MeaningRefusal, why: string): Reading => ({
  ok: false,
  refusal,
  why: `${why} ${ASK_AGAIN}`,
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
/** Words that agree without saying to what. */
const AGREEING = new Set([
  ...YES_WORDS,
  ...set("continue go ahead do it please then good great sounds thanks and of course"),
]);
const POINTING = set("it this that the them now go ahead do please then and so just");
const COMMON = set("the a an it its this that to of for in on at with by from as be is are or one");

/** The words of a text: letters and digits, with an apostrophe inside a word kept. */
const wordsOf = (text: string): string[] =>
  normalizeWords(text).match(/[\p{L}\p{N}]+(?:'\p{L}+)*/gu) ?? [];

const sentencesOf = (text: string): string[] =>
  text
    .replace(/```[\s\S]*?```/g, " ")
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
  if (endsOnQuestion(sentence) || /\?["'\u201d\u2019]?$/.test(sentence)) return true;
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
const depends = (words: string[]): boolean =>
  words.some((word) => IFS.has(word)) || words.join(" ").includes("as long as");

/** True for an answer like "ok, go ahead": it agrees, and names nothing it agrees to. */
export function onlyAgrees(text: string): boolean {
  const words = wordsOf(text);
  return words.length > 0 && words.every((word) => AGREEING.has(word));
}

const START_OF_A_YES = /^(yes|approved?|ok|okay|proceed|go ahead|confirm(ed)?|allow|accept)\b/i;
const START_OF_A_NO =
  /^(no|do not|don't|decline[ds]?|deny|denied|reject(ed)?|refuse[ds]?|block)\b/i;

/** Is picking this option the same as saying no to the question? */
function isANo(option: AskOption): boolean {
  return START_OF_A_NO.test(String(option.value).trim()) || START_OF_A_NO.test(option.label.trim());
}

/** Is picking this option the same as saying yes to the question? */
function isAYes(option: AskOption): boolean {
  const value = String(option.value).trim();
  return (
    isApproveShapedToken(value) ||
    START_OF_A_YES.test(value) ||
    START_OF_A_YES.test(option.label.trim())
  );
}

/** Does picking this option allow something? On an approval, every option that is not a no does. */
function allows(ask: Ask, option: AskOption): boolean {
  if (isANo(option)) return false;
  return isAYes(option) || ask.kind === "authorization.approve";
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
}

/** A label without what stands in brackets: "(recommended)" is a remark, not the option's name. */
const nameOf = (label: string): string => label.replace(/\([^)]*\)/g, " ");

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
  const general = [AGREEING, NO_WORDS, IFS, FILLER, COMMON, POINTING];
  return new Set(
    wordsAt(place).filter(
      (word) =>
        word.length >= 3 &&
        !/^\d+$/.test(word) &&
        !others.has(word) &&
        !general.some((list) => list.has(word))
    )
  );
}

const TAKEN = "\u0000";

/** Which options a sentence names: by label or value, by number, or by a word only it has. */
function namesIn(options: readonly AskOption[], sentence: string): Naming {
  const named = new Set<number>();
  let text = ` ${wordsOf(sentence).join(" ")} `;
  const phrases = options
    .flatMap((option, place) => phrasesOf(option).map((phrase) => ({ phrase, place })))
    // The longest first, so "do not merge" is not read as "merge".
    .sort((a, b) => b.phrase.length - a.phrase.length);
  for (const { phrase, place } of phrases) {
    while (text.includes(` ${phrase} `)) {
      named.add(place);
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
  return { named, rest };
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
      if (agrees && !refuses(all) && !depends(all))
        return { ok: true, payload: { approved: true } };
      return refuse(
        "words-are-no-clear-yes",
        "This ask is a yes-or-no approval, and his message is not a clear yes without a no, " +
          "a condition or a question."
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

  if (allows(ask, option)) {
    if (refuses(rest) || depends(rest)) {
      return refuse(
        "words-are-no-clear-yes",
        `${label} allows something, and his message holds a no or a condition.`
      );
    }
    const theOnlyYes =
      options.length <= 2 && options.filter((each) => allows(ask, each)).length === 1;
    if (agrees && (named.has(chosen) || theOnlyYes)) return accepted;
    const own = new Set([...wordsOf(nameOf(option.label)), ...wordsOf(String(option.value))]);
    const justNamesIt = wordsOf(text).every((word) => own.has(word) || POINTING.has(word));
    if (!agrees && named.has(chosen) && justNamesIt) return accepted;
    return agrees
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
    if (!agrees && !depends(rest) && (named.has(chosen) || (saysNo && theOnlyNo))) return accepted;
    return refuse("words-pick-no-option", `His message is not a clear pick of ${label}.`);
  }

  if (!named.has(chosen)) {
    return refuse(
      "words-pick-no-option",
      `His message does not name ${label}: not by its label, its number or a word only it has.`
    );
  }
  const naming = readings.filter((reading) => reading.named.has(chosen));
  if (naming.some((reading) => refuses(reading.rest) || depends(reading.rest))) {
    return refuse(
      "words-pick-no-option",
      `The sentence that names ${label} also holds a no or a condition.`
    );
  }
  return accepted;
}
