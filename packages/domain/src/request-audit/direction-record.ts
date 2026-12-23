/**
 * Is a direction of the principal's on record?
 *
 * A direction is a goal, a strategy, a principle or an approved proposal. Work
 * ends and a direction does not, so a merged PR, an answer or an open task
 * about the topic is no record of it. A record is one of two things, and in
 * both the principal's own words must stand:
 *
 * - a line in the Direction section of a task, or
 * - a memory, for a direction that applies to all work.
 *
 * Whether a message states a direction is a judgement and is not made here.
 */

/** Text made comparable: one kind of quote mark, single spaces, lower case. */
export const plainWords = (text: string): string =>
  text
    .normalize("NFKC")
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

/** Does a text hold the quoted words, whatever the line breaks and quote marks? */
export function holdsWords(text: string, quote: string): boolean {
  const wanted = plainWords(quote);
  return wanted.length > 0 && plainWords(text).includes(wanted);
}

export const wordCount = (text: string): number =>
  plainWords(text).split(" ").filter(Boolean).length;

const HEADING = /^(#{1,6})\s+(.*)$/;
const FENCE = /^\s*(```|~~~)/;

/**
 * The text below every heading that starts with "Direction", up to the next
 * heading of the same or a higher level. "" when a spec has no such section.
 */
export function directionSection(spec: string): string {
  const kept: string[] = [];
  /** Level of the Direction heading being read, or 0 outside one. */
  let inside = 0;
  let fenced = false;
  for (const line of spec.split("\n")) {
    if (FENCE.test(line)) fenced = !fenced;
    const [, hashes = "", title = ""] = fenced ? [] : (HEADING.exec(line) ?? []);
    if (hashes && (inside === 0 || hashes.length <= inside)) {
      inside = /^directions?\b/i.test(title.trim()) ? hashes.length : 0;
      continue;
    }
    if (inside > 0) kept.push(line);
  }
  return kept.join("\n").trim();
}

/** A record as it is stored: a task's whole spec, or a memory's content. */
export type DirectionSource = { kind: "task"; spec: string } | { kind: "memory"; content: string };

/**
 * Does this record hold the direction, in every one of the quoted wordings? For
 * an approval that is his words and the proposal they approved. A task counts
 * only through its Direction section.
 */
export function recordsDirection(source: DirectionSource, quotes: readonly string[]): boolean {
  const text = source.kind === "task" ? directionSection(source.spec) : source.content;
  return quotes.length > 0 && quotes.every((quote) => holdsWords(text, quote));
}
