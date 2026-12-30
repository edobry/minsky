// Does an answer leave the person's question open? (mt#5635)
//
// Library for `handed-back-work-check`. The person asked something, and the answer says that a part
// of it was not looked at, or that the writer could not settle it. Both are honest, and both hand the
// question back. They differ in what excuses them:
//
//   - `not-checked` ("I haven't checked older exports") names work that was left out. Other tool
//     calls do not excuse it: a thorough answer to one half is how the other half gets dropped.
//   - `not-settled` ("I haven't established whether …", "I can't tell") is excused once something
//     was looked up since the question. It may then be the honest end of a real check.
//
// Pure: no I/O, no clock, no state.
//
// @see docs/architecture/hooks/handed-back-work-check.md

import { elideQuotedAndCodeContexts } from "./elision";
import {
  couldHaveLookedUp,
  findUncertaintyPhrases,
  findUnexcusedPhrases,
  isAboutThePrincipalsWish,
  liesInTheFuture,
  saysWhatWasChecked,
  withQuotesBlanked,
} from "./unchecked-unknown";
import type { ToolCall } from "./unchecked-unknown";

export type OpenAnswerKind = "not-checked" | "not-settled";

export interface OpenAnswer {
  kind: OpenAnswerKind;
  /** What the answer says about it, with quotes and code blanked: what was judged. */
  phrase: string;
  /** The same words as the writer wrote them. */
  quote: string;
}

const REST_OF_THE_CLAUSE = "[^.!?;\\n]*";
const I_HAVE_NOT =
  "\\bI(?:\\s+have)?\\s*(?:haven't|not|didn't|did\\s+not)\\s+(?:yet\\s+|actually\\s+)?";

const NOT_CHECKED = [
  {
    kind: "not-checked" as const,
    pattern: new RegExp(
      `${I_HAVE_NOT}(?:check(?:ed)?|look(?:ed)?\\s+(?:at|into|up|for)|investigat(?:e|ed))\\b${REST_OF_THE_CLAUSE}`,
      "i"
    ),
  },
];

const NOT_SETTLED = [
  {
    kind: "not-settled" as const,
    pattern: new RegExp(
      `(?:${I_HAVE_NOT}|\\bI\\s+(?:couldn't|could\\s+not)\\s+)(?:been\\s+able\\s+to\\s+)?` +
        "(?:establish(?:ed)?|determined?|verif(?:y|ied)|confirm(?:ed)?|test(?:ed)?|f(?:ind|ound)\\s+out|" +
        `work(?:ed)?\\s+out|figured?\\s+out)\\b${REST_OF_THE_CLAUSE}`,
      "i"
    ),
  },
];

/** "Why …", "What happens if …" at the start of a sentence, for a question typed without its mark. */
const OPENS_A_QUESTION =
  /(?:^|[.!?\n]\s*)(?:(?:and|but|so|ok(?:ay)?|wait|hm+|well),?\s+)*(?:why|what|how|who)\b/i;

/** Whether the person's message asks something. A question it only quotes does not count. */
export function asksAQuestion(typed: string): boolean {
  const own = elideQuotedAndCodeContexts(typed);
  return /\?(?:\W|$)/.test(own) || OPENS_A_QUESTION.test(own);
}

/** The first thing the answer leaves open, or null. `calls` are the tool calls since the question. */
export function findOpenAnswer(answer: string, calls: readonly ToolCall[]): OpenAnswer | null {
  const open = (kind: OpenAnswerKind, phrase: string): OpenAnswer => {
    const at = withQuotesBlanked(answer).indexOf(phrase);
    return { kind, phrase, quote: answer.slice(at, at + phrase.length) };
  };

  const [notChecked] = findUnexcusedPhrases(answer, NOT_CHECKED, [isAboutThePrincipalsWish]);
  if (notChecked) return open(notChecked.kind, notChecked.phrase);

  const lookedUp = calls.some((call) => couldHaveLookedUp(call, "unknown"));
  const [notSettled] = findUnexcusedPhrases(answer, NOT_SETTLED, [
    liesInTheFuture,
    isAboutThePrincipalsWish,
    saysWhatWasChecked,
  ]);
  if (notSettled && !lookedUp) return open(notSettled.kind, notSettled.phrase);

  const unknown = findUncertaintyPhrases(answer).find(
    ({ kind }) => !calls.some((call) => couldHaveLookedUp(call, kind))
  );
  return unknown ? open("not-settled", unknown.phrase) : null;
}
