/**
 * Does a text hold a list of any kind, or a question?
 *
 * Used only to refuse. A person's numbered reply is tied to a numbered list
 * shown to him before it (`ask/numbered-reply`). When a later text may have
 * asked him something, his numbers may answer that text instead. So this reader
 * is wide on purpose: a list seen where there is none costs him one more line,
 * a list not seen could store an approval he never gave. It never says where
 * the items of a list start.
 *
 * A list is two markers of one style, the second with the next number or
 * letter. A marker closed by a mark ("1.", "1)", "(1)", "[1]", "a)", "Q1:")
 * counts wherever it stands free. An open one ("#1", "1 -", "Q1", "Question 1",
 * "Option A", "First") and a letter before a full stop or a colon count at the
 * start of a line or after the end of a sentence.
 *
 * Not seen: a list without markers that count (bullets, table rows, lines of
 * their own) and one that counts in other words ("one: ... two: ...").
 */

/** One or two digits: the ids of asks, tasks and pull requests are longer. */
const NUMBER = String.raw`(?<number>\d{1,2})`;
const LETTER = String.raw`(?<letter>[a-z])`;
const ROMAN_NUMBERS = "i ii iii iv v vi vii viii ix x".split(" ");
const ROMAN = String.raw`(?<roman>i{1,3}|iv|vi{0,3}|ix|x)`;
const ORDINALS = "first second third fourth fifth sixth seventh eighth ninth tenth".split(" ");
/** Words that name an item together with its number or letter. */
const LABEL = String.raw`(?<label>questions?|q|items?|points?|options?|choices?|decisions?|topics?|parts?|steps?|no\.?|nr\.?|number)`;
const LABELLED = String.raw`${LABEL}[ \t]*#?(?:${NUMBER}(?!\d)|(?<=[ \t])${LETTER}(?![\p{L}\p{N}'\u2019]))`;

/** No letter, digit or mark before it that would make it a part of a word, a number or a path. */
const FREE = String.raw`(?<![\p{L}\p{N}#.:/_-])`;
/** At the start of a line, behind list, quote, table, heading and bold marks, or after a sentence. */
const START = String.raw`(?<=(?:^|\n)(?:[ \t>|*+_-]|#{1,6}[ \t])*|[.!?\u2026:;]["')\]*_]*\s+[*_]*)`;

/** Each style of marker. The look forward comes first: it is cheap, the look back is not. */
const STYLES: readonly (readonly [style: string, marker: RegExp])[] = [
  ["(1)", String.raw`(?=\()${FREE}\(${NUMBER}\)`],
  ["[1]", String.raw`(?=\[)${FREE}\[${NUMBER}\]`],
  ["1.", String.raw`(?=\d)(?<![(\[])${FREE}${NUMBER}\.(?!\d)`],
  ["1)", String.raw`(?=\d)(?<![(\[])${FREE}${NUMBER}\)`],
  ["1:", String.raw`(?=\d)(?<![(\[])${FREE}${NUMBER}:(?!\d)`],
  ["(a)", String.raw`(?=\()${FREE}\(${LETTER}\)`],
  ["a)", String.raw`(?=[a-z])(?<!\()${FREE}${LETTER}\)`],
  ["(i)", String.raw`(?=\()${FREE}\(${ROMAN}\)`],
  ["i)", String.raw`(?=[ivx])(?<!\()${FREE}${ROMAN}\)`],
  ["Q1:", String.raw`(?=[a-z])${FREE}${LABELLED}(?=[*_]*[.):])`],
  ["Q1", String.raw`(?=[a-z])${START}${LABELLED}`],
  ["#1", String.raw`(?=#)${START}#${NUMBER}(?!\d)`],
  ["1 -", String.raw`(?=\d)${START}${NUMBER}[*_]*[ \t]*[-\u2013\u2014][ \t]`],
  ["a.", String.raw`(?=[a-z])${START}${LETTER}[.:](?=[\s*_])`],
  ["i.", String.raw`(?=[ivx])${START}${ROMAN}[.:](?=[\s*_])`],
  [
    "first",
    String.raw`(?=[a-z])${START}(?:the[ \t]+)?(?<ordinal>${ORDINALS.join("|")})(?:ly)?(?![\p{L}\p{N}])`,
  ],
].map(([style = "", source = ""]) => [style, new RegExp(source, "giu")] as const);

/** The place a marker counts: 1 for "1", "a", "i" and "first". */
function placeOf(groups: Record<string, string | undefined>): number {
  const { number, letter, roman, ordinal } = groups;
  if (number !== undefined) return Number(number);
  if (letter !== undefined) return letter.toLowerCase().charCodeAt(0) - "a".charCodeAt(0) + 1;
  if (roman !== undefined) return ROMAN_NUMBERS.indexOf(roman.toLowerCase()) + 1;
  return ORDINALS.indexOf((ordinal ?? "").toLowerCase()) + 1;
}

/** Digits in a circle or on a key, written like the others. */
const plainDigits = (text: string): string =>
  text
    .replace(/[\u2460-\u2473]/g, (digit) => ` (${digit.charCodeAt(0) - 0x2460 + 1}) `)
    .replace(/(\d)\uFE0F?\u20E3/g, " ($1) ");

/** The styles in which a text counts at least two items, each style once. */
export function enumerationsIn(text: string): string[] {
  const plain = plainDigits(text);
  return STYLES.filter(([, marker]) => {
    const seen = new Set<string>();
    for (const match of plain.matchAll(marker)) {
      const groups = match.groups ?? {};
      const label = (groups["label"] ?? "").toLowerCase();
      const kind = `${label} ${groups["letter"] === undefined ? "number" : "letter"}`;
      const place = placeOf(groups);
      if (seen.has(`${kind} ${place - 1}`)) return true;
      seen.add(`${kind} ${place}`);
    }
    return false;
  }).map(([style]) => style);
}

/** A question mark, also in its other written forms. */
const QUESTION_MARK = /[?\uFF1F\u061F\u037E\u203D\u2047-\u2049]/;

/** May this text have asked him something: does it hold a question mark or a list of any kind? */
export function mayAskSomething(text: string): boolean {
  return QUESTION_MARK.test(text) || enumerationsIn(text).length > 0;
}
