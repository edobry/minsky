/**
 * Reads a direction list out of a task text (mt#6168).
 *
 * A direction list is the Direction section of a task that holds what the principal wants,
 * in the principal's own words. This module finds such a section and turns it into lines. It
 * chooses nothing and prints nothing: `direction-lines.ts` does that.
 *
 * Three shapes are read. The plan's format has a heading `### D<n>. <title>` per line, the
 * words in `> ` lines, a source line starting with a dash, and `Key: value` lines. The lists
 * written before it are list items `1. **Title.** text` with the words in double quotes in
 * running text, or plain paragraphs that quote the words and say that the principal said them.
 *
 * A quote is only ever taken as the principal's when the text says so. A list of which no
 * line could be read is reported as such (`unread`), never as an empty list.
 */

export interface DirectionLine {
  /** "D4"; for a list without numbers of its own, the item's position as "D<n>". */
  id: string;
  title: string;
  /** The principal's words, as written. The newest statement is first. */
  quotes: string[];
  /** Day of the newest statement, `YYYY-MM-DD`. */
  date?: string;
  state?: string;
  covers?: string;
  seenBy?: string;
  reading?: string;
  /** "nobody" is a value. */
  carriedBy?: string;
}

/** What a task text holds for a reader of direction lists. */
export interface DirectionReading {
  lines: DirectionLine[];
  /**
   * True when the text has a list of the principal's wishes that quotes words and no line of
   * it could be read. A section that quotes nothing (one that only points to another task's
   * list) is not a list, and is not counted here.
   */
  unread: boolean;
}

const HEADING = /^(#{1,6})\s+(.*)$/;
const FENCE = /^\s*(```|~~~)/;
const D_HEADING = /^#{2,6}\s+D(\d+)\.\s+(.*)$/;
const ITEM_START = /^\s{0,3}(?:(\d+)\.|[-*])\s+\*\*(.+?)\*\*(.*)$/;
export const ISO_DAY = /\b(20\d\d)-(\d\d)-(\d\d)\b/;
/** Headings that start with "Direction" and mean a choice made in the task, not a list. */
const OTHER_MEANING = /^directions?\W+(?:chosen|changed?|changes|decision|decided|settled)\b/i;
const NAMES_PRINCIPAL = /\beugene\b|\btheir (?:own )?words\b/i;
/** How much of a section is read to see whether it names the principal. */
const NAMING_WINDOW = 400;

const KEYS = {
  State: "state",
  Covers: "covers",
  "Seen by": "seenBy",
  "Carried by": "carriedBy",
  "Served by": "carriedBy",
  "Reading (agent)": "reading",
} as const;
type KeyName = keyof typeof KEYS;
/** Keys of the format that end a value and are not kept. */
const OTHER_KEYS = ["Corrected (agent)", "Changes", "Asked"];
const KEY_PATTERN = new RegExp(
  `(?:^|[\\s.;(])(${[...Object.keys(KEYS), ...OTHER_KEYS]
    .map((key) => key.replace(/[()]/g, "\\$&"))
    .join("|")}):`,
  "g"
);
/** Keys whose value is a word or a name, so it ends with its sentence. */
const SHORT_VALUE: ReadonlySet<string> = new Set(["State", "Covers", "Carried by", "Served by"]);

export const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

/**
 * "nobody" as a carrier, with or without a note after it ("nobody (since Mar 9)", "nobody
 * yet", "nobody, the chat is closed"). "nobody but the net loft" names a carrier.
 */
const NOBODY = /^nobody(?![\w'’-])(?!\s+(?:but|except|else|other than)\b)/i;

/** True when a line's carrier says that nobody carries it. One reading for all that ask. */
export function nobodyCarries(line: Pick<DirectionLine, "carriedBy">): boolean {
  return line.carriedBy !== undefined && NOBODY.test(line.carriedBy.trim());
}

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

/** The Direction sections of a text that are lists of the principal's wishes. */
function directionListSections(spec: string): string[] {
  const sections: { heading: string; lines: string[] }[] = [];
  let open: { heading: string; lines: string[] } | null = null;
  /** Level of the Direction heading being read, or 0 outside one. */
  let inside = 0;
  let fenced = false;
  for (const line of spec.split("\n")) {
    if (FENCE.test(line)) fenced = !fenced;
    const [, hashes = "", title = ""] = fenced ? [] : (HEADING.exec(line) ?? []);
    const endsSection = hashes !== "" && (inside === 0 || hashes.length <= inside);
    if (endsSection && !(inside > 0 && D_HEADING.test(line))) {
      const isDirection = /^directions?\b/i.test(title.trim());
      inside = isDirection ? hashes.length : 0;
      open = isDirection ? { heading: title.trim(), lines: [] } : null;
      if (open) sections.push(open);
      continue;
    }
    open?.lines.push(line);
  }
  return sections
    .filter(({ heading, lines }) => {
      if (OTHER_MEANING.test(heading)) return false;
      return (
        NAMES_PRINCIPAL.test(heading) ||
        NAMES_PRINCIPAL.test(lines.join("\n").slice(0, NAMING_WINDOW))
      );
    })
    .map(({ lines }) => lines.join("\n"));
}

/** The `Key: value` pairs in a text, wherever on a line they stand. */
function readKeys(text: string): Partial<Record<(typeof KEYS)[KeyName], string>> {
  const found: Partial<Record<(typeof KEYS)[KeyName], string>> = {};
  for (const line of text.split("\n")) {
    const hits = [...line.matchAll(KEY_PATTERN)];
    hits.forEach((hit, index) => {
      const key = hit[1] ?? "";
      if (!(key in KEYS)) return;
      const from = (hit.index ?? 0) + hit[0].length;
      const next = hits[index + 1];
      let value = line.slice(from, next ? next.index : undefined);
      if (SHORT_VALUE.has(key)) value = value.split(/[.;](?:\s|$)/)[0] ?? "";
      value = oneLine(value.replace(/\*\*/g, "")).replace(/[.;,)]+$/, "");
      const name = KEYS[key as KeyName];
      // Read once, here: the choice and the printed line then agree on who carries a line.
      if (name === "carriedBy" && NOBODY.test(value)) value = "nobody";
      if (value) found[name] ??= value;
    });
  }
  return found;
}

function parseBlock(id: string, title: string, body: string[]): DirectionLine {
  /** Statements in the order written: the words and the day from their source line. */
  const statements: { quote: string[]; day?: string }[] = [];
  let quoting = false;
  for (const line of body) {
    if (line.startsWith(">")) {
      if (!quoting) statements.push({ quote: [] });
      quoting = true;
      statements[statements.length - 1]?.quote.push(line.replace(/^>\s?/, ""));
      continue;
    }
    quoting = false;
    const last = statements[statements.length - 1];
    if (/^\s*(?:—|–|--)\s/.test(line) && last && last.day === undefined) {
      last.day = ISO_DAY.exec(line)?.[0];
    }
  }
  const stated = statements
    .map((statement, written) => ({
      ...statement,
      written,
      text: oneLine(statement.quote.join(" ")),
    }))
    .filter((statement) => statement.text !== "")
    // Newest first: by day when both have one, else the one written later.
    .sort((a, b) =>
      a.day && b.day && a.day !== b.day ? b.day.localeCompare(a.day) : b.written - a.written
    );
  const keyText = body.filter((line) => !line.startsWith(">")).join("\n");
  return {
    id,
    title: oneLine(title),
    quotes: stated.map((statement) => statement.text),
    ...(stated[0]?.day ? { date: stated[0].day } : {}),
    ...readKeys(keyText),
  };
}

interface QuoteSpan {
  from: number;
  /** One past the closing mark. */
  to: number;
  words: string;
}

/**
 * Every passage in double quotes, with where it stands. A text whose plain quote marks do
 * not pair up gives none from them: pairing them anyway would take the text between two
 * quotes for a quote.
 */
function quoteSpans(text: string): QuoteSpan[] {
  const found: QuoteSpan[] = [];
  for (const match of text.matchAll(/“([^“”]*)”/g)) {
    const from = match.index ?? 0;
    found.push({ from, to: from + match[0].length, words: oneLine(match[1] ?? "") });
  }
  const plain = [...text.matchAll(/"/g)].map((match) => match.index ?? 0);
  if (plain.length % 2 === 0) {
    for (let i = 0; i < plain.length; i += 2) {
      const [from = 0, to = 0] = [plain[i], plain[i + 1]];
      found.push({ from, to: to + 1, words: oneLine(text.slice(from + 1, to)) });
    }
  }
  return found.sort((a, b) => a.from - b.from);
}

/** A passage of four words or more: shorter ones are names and labels, not statements. */
const isStatement = (words: string): boolean => words.split(" ").length >= 4;

/** Passages in double quotes of four words or more. */
function quotedPassages(text: string): string[] {
  return quoteSpans(text)
    .map((span) => span.words)
    .filter(isStatement);
}

function parseItem(id: string, title: string, rest: string): DirectionLine {
  const keys = readKeys(rest);
  const nobody = /\*\*nobody\*\*/i.test(rest) ? { carriedBy: "nobody" } : {};
  const day = dayIn(rest);
  return {
    id,
    title: oneLine(title).replace(/[.:]$/, ""),
    quotes: quotedPassages(rest),
    ...(day ? { date: day } : {}),
    ...keys,
    ...nobody,
  };
}

/** A month as it is written out: "Mar", "Mar.", "March". Not "Market" and not "Marina". */
const MONTH_WORD = `(${MONTHS.join("|")})(?:uary|ruary|ch|il|e|y|ust|t|tember|ober|ember)?\\.?`;
const WRITTEN_DAY = new RegExp(`\\b${MONTH_WORD} (\\d{1,2}), (20\\d\\d)\\b`);

/** The day a text names: `2026-03-02`, or `Mar 2, 2026` as the same. */
function dayIn(text: string): string | undefined {
  const iso = ISO_DAY.exec(text)?.[0];
  if (iso) return iso;
  const [, month = "", day = "", year = ""] = WRITTEN_DAY.exec(text) ?? [];
  if (!month) return undefined;
  const number = String(MONTHS.indexOf(month) + 1).padStart(2, "0");
  return `${year}-${number}-${day.padStart(2, "0")}`;
}

/**
 * A source line before a quote: the day the words were said, with the principal's name
 * before it or not ("2026-03-02, 10:15 EST, harbour chat:", "Eugene, Mar 2, 10:15 EST:").
 */
const SOURCE_LEAD = new RegExp(
  `^(?:eugene\\b[\\s,:—–-]*)?(?:on\\s+)?(?:20\\d\\d-\\d\\d-\\d\\d|${MONTH_WORD} \\d{1,2}\\b)`,
  "i"
);
/** The principal's name before a colon: "Eugene:", "Eugene, in the harbour chat:". */
const NAMED = /^eugene\b(?!['’])[^.!?"“”]*:[\s*_>]*$/i;
const SAYING = "typed|said|wrote|asked|answered|replied|added";
/** The principal as the one who says the words: "Eugene typed", "he asked for it on …". */
const PRINCIPAL_SAYS = new RegExp(
  `\\b(?:eugene|he|she)\\b[,;]?(?:\\s+[^\\s.!?]+){0,8}?\\s+(?:${SAYING})\\b`,
  "i"
);
/** The same after the words: `"…", Eugene said`, `"…", wrote Eugene`. */
const SAID_AFTER = new RegExp(
  `^[\\s,—–-]*(?:(?:eugene|he|she)\\s+(?:${SAYING})|(?:${SAYING})\\s+eugene)\\b`,
  "i"
);
/**
 * Words that give a quote to somebody else, or mark it as a rewording: "the agent's note",
 * "the reviewer then wrote", "option B", "Reading (agent)". "Typed in the supervisor chat"
 * is none of these: there the chat is where the words were said, not who said them.
 */
const OTHERS = "agent|claude|codex|supervisor|reviewer|bot|assistant|worker|model";
const SOMEONE_ELSE = new RegExp(
  `\\b(?:${OTHERS})(?:['’]s|s['’])` +
    `|\\b(?:${OTHERS})s?\\b(?:\\s+[^\\s.!?]+){0,2}?\\s+` +
    `(?:proposed|suggested|offered|said|wrote|typed|answered|replied|asked|noted)\\b` +
    `|\\b(?:reading|option|proposal|paraphrase|reworded)\\b|\\(agent\\)`,
  "i"
);
/** "Codex:" labels a speaker, while "typed in Codex:" gives a location. */
const AGENT_LABEL = new RegExp(`\\b(?:${OTHERS})s?\\b[\\s*_]*:[\\s*_>]*$`, "i");
const LOCATION_OR_RECIPIENT = /\b(?:in|on|to|with|via|using)\s+(?:the\s+)?[\s*_]*$/i;

/** How far a second quote may stand from one that was taken and still be joined to it. */
const JOINED_MAX_CHARS = 40;
/** What joins two quotes in one sentence starts small: ", with", ") and on", " or ". */
const JOINS = /^[\s,;:()—–-]*(?:[a-z(]|$)/;

const withoutLead = (text: string): string => text.replace(/^[\s>*_.,;()[\]—–-]+/, "");

/** A full stop that a new sentence follows. The one in "Mar. 2" is none: a digit follows it. */
const SENTENCE_END = /[.!?]["”)\]]*\s+(?=[A-Z“"(])/g;

/** What stands in the last sentence of a text: the words that lead up to its end. */
function lastSentence(text: string): string {
  let start = 0;
  for (const match of text.matchAll(SENTENCE_END)) start = (match.index ?? 0) + match[0].length;
  return text.slice(start);
}

/**
 * The quotes of a paragraph that the text around them gives to the principal. A quote is
 * taken when it follows a colon after a source line or after the principal's name, when
 * its sentence says that the principal typed, said, wrote, asked, answered, replied or added
 * it, or when it is joined to such a quote in the same sentence. Any other quote may be an
 * agent's, an option's or a title's, and is left out: a missing line is better than a
 * made-up one.
 */
function attributedQuotes(paragraph: string): string[] {
  const sourceLed = SOURCE_LEAD.test(withoutLead(paragraph));
  const taken: string[] = [];
  let previousEnd = 0;
  let previousTaken = false;
  for (const span of quoteSpans(paragraph)) {
    const before = paragraph.slice(previousEnd, span.from);
    const theirs = givenToPrincipal(paragraph, span, before, sourceLed, previousTaken);
    if (theirs && isStatement(span.words)) taken.push(span.words);
    previousTaken = theirs;
    previousEnd = span.to;
  }
  return taken;
}

/**
 * Whether the text around one quote gives it to the principal. `before` is what stands
 * between the quote before it (or the start of the paragraph) and this one.
 */
function givenToPrincipal(
  paragraph: string,
  span: QuoteSpan,
  before: string,
  sourceLed: boolean,
  afterTakenQuote: boolean
): boolean {
  /** What stands before the quote in its own sentence. */
  const sentence = lastSentence(before);
  if (SOMEONE_ELSE.test(sentence)) return false;
  const label = AGENT_LABEL.exec(sentence);
  if (label && !LOCATION_OR_RECIPIENT.test(sentence.slice(0, label.index))) return false;
  const lead = withoutLead(sentence);
  const afterColon = /:[\s*_>]*$/.test(before);
  const sourced =
    afterColon &&
    (SOURCE_LEAD.test(lead) ||
      NAMED.test(lead) ||
      (sourceLed && /^[\s*_>]*:[\s*_>]*$/.test(before)));
  const joined =
    afterTakenQuote &&
    before.length <= JOINED_MAX_CHARS &&
    JOINS.test(before) &&
    sentence === before;
  const said = PRINCIPAL_SAYS.test(sentence) || SAID_AFTER.test(paragraph.slice(span.to));
  return sourced || joined || said;
}

/**
 * A list written as plain paragraphs: each paragraph that quotes the principal with four
 * words or more is a line, and what stands before the quote (the day, the chat) is its title.
 */
function parseParagraphs(section: string, startAt: number): DirectionLine[] {
  const parsed: DirectionLine[] = [];
  for (const paragraph of section.split(/\n\s*\n/)) {
    if (/^\s*(?:[-*]|\d+\.|#{1,6})\s/.test(paragraph)) continue;
    const quotes = attributedQuotes(paragraph);
    const [first] = quotes;
    if (first === undefined) continue;
    const before = oneLine(paragraph.slice(0, paragraph.search(/["“]/))).replace(/[:,]$/, "");
    const day = dayIn(paragraph);
    parsed.push({
      id: `D${startAt + parsed.length + 1}`,
      title: before || first,
      quotes,
      ...(day ? { date: day } : {}),
      ...readKeys(paragraph),
    });
  }
  return parsed;
}

function parseSection(section: string, startAt: number): DirectionLine[] {
  const lines = section.split("\n");
  const parsed: DirectionLine[] = [];
  if (lines.some((line) => D_HEADING.test(line))) {
    let open: { id: string; title: string; body: string[] } | null = null;
    const close = () => open && parsed.push(parseBlock(open.id, open.title, open.body));
    for (const line of lines) {
      const [, number, title = ""] = D_HEADING.exec(line) ?? [];
      if (number !== undefined) {
        close();
        open = { id: `D${number}`, title, body: [] };
      } else open?.body.push(line);
    }
    close();
    return parsed;
  }
  if (!lines.some((line) => ITEM_START.test(line))) return parseParagraphs(section, startAt);
  let open: { number?: string; title: string; rest: string[] } | null = null;
  const close = () => {
    if (!open) return;
    const id = `D${open.number ?? startAt + parsed.length + 1}`;
    parsed.push(parseItem(id, open.title, open.rest.join("\n")));
    open = null;
  };
  let blankBefore = false;
  for (const line of lines) {
    const [, number, title = "", rest = ""] = ITEM_START.exec(line) ?? [];
    if (title) {
      close();
      open = { number, title, rest: [rest] };
    } else if (HEADING.test(line) || (blankBefore && /^\S/.test(line))) {
      // A heading or a new paragraph at the margin ends the item.
      close();
    } else open?.rest.push(line);
    blankBefore = line.trim() === "";
  }
  close();
  return parsed;
}

/** True when a section quotes words: a `> ` line, a statement in quotes, or a mark left open. */
function quotesWords(section: string): boolean {
  if (/^>/m.test(section)) return true;
  return section.split(/\n\s*\n/).some((paragraph) => {
    const plainMarks = paragraph.match(/"/g)?.length ?? 0;
    return plainMarks % 2 === 1 || quotedPassages(paragraph).length > 0;
  });
}

/**
 * The lines of a task text's direction list, in both formats, and whether a list is there
 * that could not be read. A caller that walks from a task to its ancestors needs the second:
 * a list that cannot be read must be named, not passed over for a more distant one.
 */
export function readDirections(spec: string): DirectionReading {
  const lines: DirectionLine[] = [];
  let quoted = false;
  for (const section of directionListSections(spec)) {
    lines.push(...parseSection(section, lines.length));
    quoted ||= quotesWords(section);
  }
  return { lines, unread: lines.length === 0 && quoted };
}

/** The lines of a task text's direction list, in both formats. `[]` when it has no list. */
export function parseDirections(spec: string): DirectionLine[] {
  return readDirections(spec).lines;
}
