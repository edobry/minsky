/**
 * The lines of a direction list that an agent is shown (mt#6168).
 *
 * An area keeps one list of what the principal wants, in the principal's own
 * words, in the Direction section of one task: the area's home task. This
 * module reads such a list, picks the few lines that matter most to one task
 * and prints each as one short line. It writes nothing.
 *
 * Two formats are read. The plan's format has a heading `### D<n>. <title>`
 * per line, the words in `> ` lines, a source line starting with a dash, and
 * `Key: value` lines. The lists written before it are list items
 * `1. **Title.** text` with the words in double quotes in running text, or
 * plain paragraphs that quote the words.
 */
import { getLoggableErrorSummary } from "../errors/index";
import { safeTruncate } from "@minsky/shared/safe-truncate";
import type { TaskGraphService } from "./task-graph-service";
import type { TaskServiceInterface } from "./taskService";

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

export interface DirectionLines {
  /** The task whose Direction section the lines come from. */
  home: string | null;
  /** Ready to print, at most `max`, each at most 160 characters. */
  lines: string[];
  /** Lines of the list that are not shown. */
  more: number;
  /** Set when the list could not be read; never an empty list instead. */
  couldNotLook?: string;
}

export const DIRECTION_LINE_MAX_CHARS = 160;
export const DIRECTION_LINES_DEFAULT_MAX = 5;

const HEADING = /^(#{1,6})\s+(.*)$/;
const FENCE = /^\s*(```|~~~)/;
const D_HEADING = /^#{2,6}\s+D(\d+)\.\s+(.*)$/;
const ITEM_START = /^\s{0,3}(?:(\d+)\.|[-*])\s+\*\*(.+?)\*\*(.*)$/;
const ISO_DAY = /\b(20\d\d)-(\d\d)-(\d\d)\b/;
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

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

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
      if (value) found[KEYS[key as KeyName]] ??= value;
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

/**
 * Passages in double quotes of four words or more. A text whose plain quote
 * marks do not pair up gives none from them: pairing them anyway would take
 * the text between two quotes for a quote.
 */
function quotedPassages(text: string): string[] {
  const found: { at: number; words: string }[] = [];
  for (const match of text.matchAll(/“([^“”]*)”/g)) {
    found.push({ at: match.index ?? 0, words: match[1] ?? "" });
  }
  const plain = [...text.matchAll(/"/g)].map((match) => match.index ?? 0);
  if (plain.length % 2 === 0) {
    for (let i = 0; i < plain.length; i += 2) {
      const [from = 0, to = 0] = [plain[i], plain[i + 1]];
      found.push({ at: from, words: text.slice(from + 1, to) });
    }
  }
  return found
    .sort((a, b) => a.at - b.at)
    .map(({ words }) => oneLine(words))
    .filter((words) => words.split(" ").length >= 4);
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

const WRITTEN_DAY = new RegExp(`\\b(${MONTHS.join("|")})[a-z]*\\.? (\\d{1,2}), (20\\d\\d)\\b`);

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
 * A list written as plain paragraphs: each paragraph that quotes four words or
 * more is a line, and what stands before the quote (the day, the chat) is its title.
 */
function parseParagraphs(section: string, startAt: number): DirectionLine[] {
  const parsed: DirectionLine[] = [];
  for (const paragraph of section.split(/\n\s*\n/)) {
    if (/^\s*(?:[-*]|\d+\.|#{1,6})\s/.test(paragraph)) continue;
    const quotes = quotedPassages(paragraph);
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

/** The lines of a task text's direction list, in both formats. `[]` when it has no list. */
export function parseDirections(spec: string): DirectionLine[] {
  const all: DirectionLine[] = [];
  for (const section of directionListSections(spec)) all.push(...parseSection(section, all.length));
  return all;
}

/** "2026-12-20" as "Dec 20"; with the year when it is not `thisYear`. */
function shortDay(day: string, thisYear?: number): string {
  const [, year = "", month = "", date = ""] = ISO_DAY.exec(day) ?? [];
  const name = MONTHS[Number(month) - 1];
  if (!name) return day;
  const short = `${name} ${Number(date)}`;
  return thisYear !== undefined && Number(year) !== thisYear ? `${short}, ${year}` : short;
}

/** The text cut at a word so that it fits, with " …" where something was left out. */
function cutAtWord(text: string, room: number): string {
  if (text.length <= room) return text;
  const kept = safeTruncate(text, Math.max(0, room - 2), "head");
  const atWord = kept.slice(0, kept.lastIndexOf(" "));
  return `${atWord || kept} …`;
}

const CARRIER_MAX_CHARS = 40;

/**
 * One line of the list as one printed line of at most 160 characters:
 * `D4 [leaning] "first words of the quote …" — Dec 20 · nobody carries it`.
 * A part that is unknown is left out; a line without a quote shows its title.
 */
export function renderDirectionLine(line: DirectionLine): string {
  return renderLine(line);
}

/** The same, with the year on a day that is not in the year of `now`. */
function renderLine(line: DirectionLine, now?: Date): string {
  const head = `${line.id}${line.state ? ` [${line.state}]` : ""} `;
  const day = line.date ? ` — ${shortDay(line.date, now?.getFullYear())}` : "";
  const carrier =
    line.carriedBy === undefined
      ? ""
      : /^nobody$/i.test(line.carriedBy)
        ? " · nobody carries it"
        : ` · carried by ${cutAtWord(line.carriedBy, CARRIER_MAX_CHARS)}`;
  const tail = `${day}${carrier}`;
  const quote = line.quotes[0];
  const room = DIRECTION_LINE_MAX_CHARS - head.length - tail.length;
  const body = quote ? `"${cutAtWord(quote, room - 2)}"` : cutAtWord(line.title, room);
  return `${head}${body}${tail}`;
}

/** `serves:<home>#D<n>` as its two parts, or null for any other tag. */
export function parseServesTag(tag: string): { home: string; line: string } | null {
  const [, home, line] = /^serves:(.+)#(D\d+)$/i.exec(tag.trim()) ?? [];
  return home && line ? { home, line: line.toUpperCase() } : null;
}

const sameTask = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

function servedLines(tags: readonly string[], home: string): string[] {
  return tags
    .map(parseServesTag)
    .filter((tag): tag is { home: string; line: string } => tag !== null)
    .filter((tag) => sameTask(tag.home, home))
    .map((tag) => tag.line);
}

/**
 * Words of four letters or more that say nothing about a subject. Without this
 * list two texts "share" mostly these, and a line about something else outranks
 * the line the task is about.
 */
const EMPTY_WORDS: ReadonlySet<string> = new Set(
  (
    "about after again also always because been before being both could does doing done down " +
    "each else even ever every from have having here into just like made make many maybe more " +
    "most much must need never only other over same should since some such than that their them " +
    "then there these they this those through until very want were what when where which while " +
    "will with without would your"
  ).split(" ")
);

/**
 * Words of four letters or more, lower case, without the empty ones: the same
 * idea as `similarity` in `plan-loss.ts`.
 */
function longWords(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .replace(/[^a-z0-9#]+/g, " ")
      .split(" ")
      .filter((word) => word.length >= 4 && !EMPTY_WORDS.has(word))
  );
}

const numberOf = (line: DirectionLine): number => Number(line.id.slice(1)) || 0;

/**
 * Which lines of a list a task is shown, without a model, in this order until
 * `max` is reached: lines the task is tagged with; lines its parent or umbrella
 * is tagged with; lines nobody carries; the rest by the words the task's title
 * and summary share with the line's title and words, the newest first on a tie,
 * then by number.
 */
export function pickDirectionLines(
  all: DirectionLine[],
  task: { title: string; summary: string; tags: string[]; ancestorTags: string[]; home: string },
  max: number = DIRECTION_LINES_DEFAULT_MAX
): { shown: DirectionLine[]; more: number } {
  const own = servedLines(task.tags, task.home);
  const inherited = servedLines(task.ancestorTags, task.home);
  const taskWords = longWords(`${task.title} ${task.summary}`);
  const shared = new Map<DirectionLine, number>();
  for (const line of all) {
    let count = 0;
    for (const word of longWords(`${line.title} ${line.quotes.join(" ")}`)) {
      if (taskWords.has(word)) count++;
    }
    shared.set(line, count);
  }
  const rank = (line: DirectionLine): number => {
    if (own.includes(line.id)) return 0;
    if (inherited.includes(line.id)) return 1;
    if (line.carriedBy !== undefined && /^nobody$/i.test(line.carriedBy)) return 2;
    return 3;
  };
  const ordered = [...all].sort((a, b) => {
    const byRank = rank(a) - rank(b);
    if (byRank !== 0) return byRank;
    if (rank(a) === 3) {
      const byWords = (shared.get(b) ?? 0) - (shared.get(a) ?? 0);
      if (byWords !== 0) return byWords;
      const byDay = (b.date ?? "").localeCompare(a.date ?? "");
      if (byDay !== 0) return byDay;
    }
    return numberOf(a) - numberOf(b);
  });
  const shown = ordered.slice(0, Math.max(0, max));
  return { shown, more: all.length - shown.length };
}

/** The text under `## Summary`, or "" when a task text has none. */
function summaryOf(spec: string): string {
  const [, summary = ""] = /^##\s+Summary\s*\n([\s\S]*?)(?=^#{1,2}\s|(?![\s\S]))/m.exec(spec) ?? [];
  return summary.trim();
}

type DirectionTaskService = Pick<
  TaskServiceInterface,
  "getTask" | "getTasks" | "getTaskSpecContent" | "getTaskSpecTexts"
>;

/** The texts of several tasks: one read where the service has one for it. */
async function specTexts(
  service: DirectionTaskService,
  ids: string[]
): Promise<Record<string, string>> {
  if (typeof service.getTaskSpecTexts === "function") return service.getTaskSpecTexts(ids);
  const texts: Record<string, string> = {};
  // A service without the bulk read (a file or issue backend, a test double) is read task by
  // task. The ids are one task and its ancestors, ten at most.
  for (const id of ids) texts[id] = (await service.getTaskSpecContent(id)).content;
  return texts;
}

/**
 * The lines of the direction list that a task serves, ready to print.
 *
 * The home of a task is the task itself if it holds a list, else its nearest
 * ancestor that holds one, else the task named in its tag `serves:<home>#D<n>`.
 * A task without a home gets `{ home: null, lines: [], more: 0 }`. A read that
 * fails gives `couldNotLook` with the reason and no lines; it never throws.
 */
export async function directionLinesFor(
  taskId: string,
  deps: {
    taskService: DirectionTaskService;
    graph: Pick<TaskGraphService, "getAncestors" | "listChildren">;
  },
  opts: { max?: number; now?: Date } = {}
): Promise<DirectionLines> {
  let home: string | null = null;
  try {
    const { taskService, graph } = deps;
    const ancestors = await graph.getAncestors(taskId);
    const chain = [taskId, ...ancestors];
    const [tasks, texts] = await Promise.all([
      taskService.getTasks(chain),
      specTexts(taskService, chain),
    ]);
    const task = tasks.find((candidate) => sameTask(candidate.id, taskId));
    if (!task) return { home: null, lines: [], more: 0, couldNotLook: `no task ${taskId}` };

    let list: DirectionLine[] = [];
    for (const id of chain) {
      list = parseDirections(texts[id] ?? "");
      if (list.length > 0) {
        home = id;
        break;
      }
    }
    if (home === null) {
      const tagged = (task.tags ?? []).map(parseServesTag).find((tag) => tag !== null);
      if (!tagged) return { home: null, lines: [], more: 0 };
      home = tagged.home;
      list = parseDirections((await specTexts(taskService, [home]))[home] ?? "");
      if (list.length === 0) {
        return {
          home,
          lines: [],
          more: 0,
          couldNotLook: `${home} holds no direction list that could be read`,
        };
      }
    }

    const ancestorTags = tasks
      .filter((candidate) => !sameTask(candidate.id, taskId))
      .flatMap((candidate) => candidate.tags ?? []);
    const { shown, more } = pickDirectionLines(
      list,
      {
        title: task.title,
        summary: summaryOf(texts[taskId] ?? ""),
        tags: task.tags ?? [],
        ancestorTags,
        home,
      },
      opts.max
    );
    return { home, lines: shown.map((line) => renderLine(line, opts.now)), more };
  } catch (error) {
    return { home, lines: [], more: 0, couldNotLook: getLoggableErrorSummary(error) };
  }
}
