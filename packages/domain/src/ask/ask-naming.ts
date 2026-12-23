/**
 * How a text names an ask: by a link to it, by its short number, or by its title.
 *
 * The one place for it, with two readers. The record of an answer notes whether
 * the chat had named the ask before he answered (`namesTheAsk`); that decides
 * only about a message that the chat went on before being handed (`typed-answer`). A reply with numbered parts is tied to an ask only through the
 * question that names it (`namingOf`), and there a wrong name would store an
 * approval he never gave. So there a name must be certain:
 *
 * - A link (`ask/<id>`) or a short number (`ask#N`) names its ask.
 * - A title names its ask only as a whole, between characters that are no
 *   letters or digits: "Merge PR #45" is not in "Merge PR #451".
 * - A title alone names its ask only when no other ask that could be meant has
 *   a title that holds it or stands in it. The asks that could be meant are
 *   those still open, read from the store. An ask that was closed before is not
 *   among them. When they could not be read, a title alone names nothing.
 * - A question that names a second ask, by any mix of these, names none.
 */
import { safeTruncate } from "@minsky/shared/safe-truncate";

import { holdsWords, normalizeWords } from "../principal-words/typed-messages";
import type { Ask } from "./types";

/** A title shorter than this is too common a phrase to show that the ask was named. */
export const TITLE_LONG_ENOUGH = 12;

/** What is read of an ask to tell whether a text names it. */
export type NamedAsk = Pick<Ask, "id" | "shortId" | "title">;

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const ASK_LINK = new RegExp(`\\basks?/(${UUID})`, "g");
const ASK_NUMBER = /\bask#(\d+)(?!\d)/g;

/** The asks a text names by a link or by a short number, each once, in lower case. */
export function asksNamedIn(text: string): string[] {
  const said = text.toLowerCase();
  const linked = [...said.matchAll(ASK_LINK)].map((match) => match[1] ?? "");
  const numbered = [...said.matchAll(ASK_NUMBER)].map((match) => `ask#${match[1]}`);
  return [...new Set([...linked, ...numbered])];
}

/** Is this ask among those a text names by a link or a short number? */
const isAmong = (named: readonly string[], ask: NamedAsk): boolean =>
  named.includes(ask.id.toLowerCase()) ||
  (ask.shortId !== undefined && named.includes(ask.shortId.toLowerCase()));

/** The title as it is compared, or "" when it is too short to name anything. */
function titleOf(ask: NamedAsk): string {
  // A row written before titles were required may hold none; it then names nothing by title.
  const title = normalizeWords(typeof ask.title === "string" ? ask.title : "");
  return title.length >= TITLE_LONG_ENOUGH ? title : "";
}

/** Does a text hold the ask's whole title, between characters that are no letters or digits? */
export function holdsTheTitle(text: string, ask: NamedAsk): boolean {
  const title = titleOf(ask);
  return title !== "" && holdsWords(text, title);
}

/**
 * Did the chat name this ask in what it had said to him: a link, its short
 * number or its whole title? Recorded beside an answer. It refuses a message
 * that waited while the chat went on before it was handed over, and ties nothing.
 */
export function namesTheAsk(ask: NamedAsk, saidBefore: readonly string[]): boolean {
  const said = saidBefore.join("\n");
  return isAmong(asksNamedIn(said), ask) || holdsTheTitle(said, ask);
}

export type QuestionNaming =
  | { names: false }
  | { names: true; certain: true }
  /** It names this ask, and not for certain this ask alone. `why` goes on a sentence that starts "Question N". */
  | { names: true; certain: false; why: string };

/**
 * Does one numbered question name this ask, and for certain this ask alone?
 *
 * @param couldBeMeant the asks that are still open, this one among them or not; undefined when
 *   they could not be read
 */
export function namingOf(
  ask: NamedAsk,
  question: string,
  couldBeMeant: readonly NamedAsk[] | undefined
): QuestionNaming {
  const named = asksNamedIn(question);
  const byLink = isAmong(named, ask);
  const title = titleOf(ask);
  const byTitle = title !== "" && holdsWords(question, title);
  if (!byLink && !byTitle) return { names: false };

  const unsure = (why: string): QuestionNaming => ({ names: true, certain: false, why });
  if (named.some((each) => !isAmong([each], ask))) {
    return unsure("also names another ask by a link or a short number");
  }
  const others = (couldBeMeant ?? []).filter(
    (other) => other.id !== ask.id && titleOf(other) !== ""
  );
  const quoted = (other: NamedAsk): string => `"${safeTruncate(titleOf(other), 60, "head")}"`;
  // A title that is a part of this ask's own title stands wherever this one stands. It counts
  // as another name only where it stands outside of it.
  const outside = byTitle ? normalizeWords(question).split(title).join("\u0000") : question;
  const alsoThere = others.find((other) => {
    const theirs = titleOf(other);
    return holdsWords(title.includes(theirs) ? outside : question, theirs);
  });
  if (alsoThere) return unsure(`also holds the title of another open ask (${quoted(alsoThere)})`);
  if (byLink) return { names: true, certain: true };

  if (couldBeMeant === undefined) {
    return unsure("names this ask by its title alone, and the other open asks could not be read");
  }
  const alike = others.find((other) => {
    const theirs = titleOf(other);
    return theirs.includes(title) || title.includes(theirs);
  });
  if (alike) {
    return unsure(
      `names this ask by its title alone, and the title of another open ask (${quoted(alike)}) ` +
        "holds that title or stands in it"
    );
  }
  return { names: true, certain: true };
}
