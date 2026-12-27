/**
 * The title of one offer in the part "Limit resets" of the Claude usage page.
 *
 * No row with an offer has been seen on the real page, so the forms here are a closed list and a
 * title counts only when every word of it is accounted for. A count in a form that is not
 * listed, a model with no name here, another window or any extra word gives null, and the
 * caller reports the whole reading as `unrecognized-layout`. A wrong "one whole-week reset
 * left" would be acted on; an unknown is not.
 *
 * @see ./reset-offer-reading.ts
 */

export interface OfferTitle {
  /** The model family the offer is for; null when it is for the whole week. */
  readonly model: string | null;
  readonly count: number;
}

const MAX_COUNT_PER_ROW = 20;
/** What the page may put between the parts of a row. */
const SEPARATORS = /[\s·•|,;:–—-]+/g;
const NUMBER = "(\\d{1,2})";
/** "2 weekly limit resets", "2 × Fable weekly limit reset". */
const COUNT_BEFORE = new RegExp(`^${NUMBER} ?[x×]? (.+)$`);
/** "Weekly limit reset × 2". */
const COUNT_AFTER = new RegExp(`^(.+) [x×] ?${NUMBER}$`);
/** "Weekly limit reset · 2 available". */
const COUNT_LEFT = new RegExp(`^(.+) ${NUMBER} (?:available|left|remaining|unused)$`);
const WORDS_AFTER_SCOPE = "(?: usage)?(?: limit)? (resets?)$";
/** The whole week. It names no model, so a model with no name here is not read as the week. */
const WEEK_TITLE = new RegExp(`^(?:all models )?weekly${WORDS_AFTER_SCOPE}`);
/** One model, with or without its version. The version is not a count. */
const MODEL_TITLE = new RegExp(
  `^(?:claude )?(fable|opus|sonnet|haiku)(?: \\d{1,2}(?:\\.\\d{1,2})?)?(?: weekly)?${WORDS_AFTER_SCOPE}`
);
const BUTTON_LABEL =
  /^(?:(?:use|redeem|apply|activate|claim)(?: (?:this |your |the )?(?:limit )?reset)?|reset)(?: now)?$/i;

const wordsOf = (text: string): string => text.toLowerCase().replace(SEPARATORS, " ").trim();

/** The label of the button beside an offer: read past, never activated. Other wording is not. */
export const isButtonLabel = (line: string): boolean => BUTTON_LABEL.test(line);

/** The scope and count a title states, or null when any part of it has no rule here. */
export function parseOfferTitle(text: string): OfferTitle | null {
  const words = wordsOf(text);
  const before = COUNT_BEFORE.exec(words);
  const after = COUNT_AFTER.exec(words) ?? COUNT_LEFT.exec(words);
  // A count on both sides is two statements of it.
  if (before && after) return null;
  const [countText, title] = before
    ? [before[1], before[2]]
    : after
      ? [after[2], after[1]]
      : [undefined, words];
  if (title === undefined) return null;
  const week = WEEK_TITLE.exec(title);
  const model = week ? null : MODEL_TITLE.exec(title);
  const noun = week ? week[1] : model?.[2];
  const family = model?.[1] ?? null;
  if (noun === undefined || (week === null && family === null)) return null;
  // More than one reset with no number beside it has no count.
  if (countText === undefined) return noun === "resets" ? null : { model: family, count: 1 };
  const count = Number(countText);
  return count >= 1 && count <= MAX_COUNT_PER_ROW ? { model: family, count } : null;
}

/**
 * The title of the offer an expiry belongs to: the line above the expiry, or the words in front
 * of it on its own line. Both at once, or neither, is not a layout with a rule here.
 */
export function rowTitle(above: OfferTitle | null, beside: string): OfferTitle | null {
  if (above === null) return parseOfferTitle(beside);
  return wordsOf(beside) === "" ? above : null;
}
