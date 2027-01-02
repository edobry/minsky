/**
 * The lines of a direction list that an agent is shown (mt#6168).
 *
 * An area keeps one list of what the principal wants, in the principal's own
 * words, in the Direction section of one task: the area's home task. This
 * module finds the list a task serves, picks the few lines that matter most to
 * that task and prints each as one short line. It writes nothing.
 *
 * Reading a list out of a task text is `direction-list-reader.ts`.
 */
import { getLoggableErrorSummary } from "../errors/index";
import { safeTruncate } from "@minsky/shared/safe-truncate";
import {
  ISO_DAY,
  MONTHS,
  nobodyCarries,
  readDirections,
  type DirectionLine,
} from "./direction-list-reader";
import type { TaskGraphService } from "./task-graph-service";
import type { TaskServiceInterface } from "./taskService";

export {
  nobodyCarries,
  parseDirections,
  readDirections,
  type DirectionLine,
  type DirectionReading,
} from "./direction-list-reader";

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

/**
 * "2026-12-20" as "Dec 20" when `now` is in the same year, else "Dec 20, 2026". Without a
 * clock the year is always printed: a day without its year reads as this year's.
 */
function shortDay(day: string, now?: Date): string {
  const [, year = "", month = "", date = ""] = ISO_DAY.exec(day) ?? [];
  const name = MONTHS[Number(month) - 1];
  if (!name) return day;
  const short = `${name} ${Number(date)}`;
  return now !== undefined && Number(year) === now.getFullYear() ? short : `${short}, ${year}`;
}

/** The text cut at a word so that it fits, with " …" where something was left out. */
export function cutAtWord(text: string, room: number): string {
  if (text.length <= room) return text;
  const kept = safeTruncate(text, Math.max(0, room - 2), "head");
  // The cut falls between two words when the next character is a space.
  const lastSpace = kept.lastIndexOf(" ");
  const atWord =
    /\s/.test(text.charAt(kept.length)) || lastSpace <= 0 ? kept : kept.slice(0, lastSpace);
  return `${atWord.trimEnd()} …`;
}

/** The fewest characters a state and a carrier are cut down to: a word or two of each. */
const STATE_LEAST_CHARS = 14;
const CARRIER_LEAST_CHARS = 20;

/** `text` cut at a word so that it gives up `over` characters, but never below `least`. */
function giveWay(text: string, over: number, least: number): string {
  return over <= 0 ? text : cutAtWord(text, Math.max(least, text.length - over));
}

/**
 * One line of the list as one printed line of at most 160 characters:
 * `D4 [leaning] "first words of the quote …" — Dec 20 · nobody carries it`.
 * A part that is unknown is left out; a line without a quote shows its title.
 *
 * When a line is too long, what stands around the principal's words gives way first: the
 * carrier, then the state, each cut at a word and marked with "…". Only when both are at
 * their shortest are the words themselves cut, at a word, and marked the same way, so that
 * nobody takes the cut text for the whole sentence. The day keeps its one form: a shorter
 * one would name another day or hide the year.
 *
 * The year is left out only when `now` is in the same year.
 */
export function renderDirectionLine(line: DirectionLine, now?: Date): string {
  const words = line.quotes[0];
  const body = words ?? line.title;
  const day = line.date ? ` — ${shortDay(line.date, now)}` : "";
  const nobody = nobodyCarries(line);
  let state = line.state ?? "";
  let carrier = nobody ? "" : (line.carriedBy ?? "");
  const whole = (shown: string): string => {
    const head = `${line.id}${state ? ` [${state}]` : ""} `;
    const carried = nobody ? " · nobody carries it" : carrier ? ` · carried by ${carrier}` : "";
    return `${head}${words === undefined ? shown : `"${shown}"`}${day}${carried}`;
  };
  const over = (): number => whole(body).length - DIRECTION_LINE_MAX_CHARS;
  carrier = giveWay(carrier, over(), CARRIER_LEAST_CHARS);
  state = giveWay(state, over(), STATE_LEAST_CHARS);
  const shown = over() > 0 ? whole(cutAtWord(body, body.length - over())) : whole(body);
  // An id of any length cannot break the limit either.
  return shown.length <= DIRECTION_LINE_MAX_CHARS
    ? shown
    : `${safeTruncate(shown, DIRECTION_LINE_MAX_CHARS - 2, "head")} …`;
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
    if (nobodyCarries(line)) return 2;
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
export function summaryOf(spec: string): string {
  const [, summary = ""] = /^##\s+Summary\s*\n([\s\S]*?)(?=^#{1,2}\s|(?![\s\S]))/m.exec(spec) ?? [];
  return summary.trim();
}

type DirectionTaskService = Pick<
  TaskServiceInterface,
  "getTask" | "getTasks" | "getTaskSpecContent" | "getTaskSpecTexts"
>;

/** The texts of several tasks: one read where the service has one for it. */
export async function specTexts(
  service: Pick<TaskServiceInterface, "getTaskSpecContent" | "getTaskSpecTexts">,
  ids: string[]
): Promise<Record<string, string>> {
  if (typeof service.getTaskSpecTexts === "function") return service.getTaskSpecTexts(ids);
  const texts: Record<string, string> = {};
  // A service without the bulk read (a file or issue backend, a test double) is read task by
  // task. The ids are one task and its ancestors, ten at most, or the few umbrellas that
  // share a tag with one task.
  for (const id of ids) texts[id] = (await service.getTaskSpecContent(id)).content;
  return texts;
}

/** The answer for a task whose nearest list is there and gave no line. */
export function listNotRead(home: string): DirectionLines {
  return {
    home,
    lines: [],
    more: 0,
    couldNotLook:
      `${home} holds a direction list that could not be read: no line of it gives words to ` +
      `the principal in a form the reader knows (docs/direction-lines.md)`,
  };
}

/** The answer for a task whose tag names a task where no list is found. */
export function noListAt(home: string): DirectionLines {
  return {
    home,
    lines: [],
    more: 0,
    couldNotLook: `${home} holds no direction list that could be read`,
  };
}

/**
 * The lines of the direction list that a task serves, ready to print.
 *
 * The home of a task is the task itself if it holds a list, else its nearest
 * ancestor that holds one, else the task named in its tag `serves:<home>#D<n>`.
 * A task without a home gets `{ home: null, lines: [], more: 0 }`. A read that
 * fails gives `couldNotLook` with the reason and no lines; it never throws.
 *
 * A list that is there and gave no line is `couldNotLook` as well, with the task that holds
 * it as `home`: the walk stops at it, so that a more distant ancestor's list is never shown
 * as if it were the nearest.
 *
 * Pass `now` to print this year's days without the year.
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
      const reading = readDirections(texts[id] ?? "");
      if (reading.unread) return listNotRead(id);
      if (reading.lines.length > 0) {
        home = id;
        list = reading.lines;
        break;
      }
    }
    if (home === null) {
      const tagged = (task.tags ?? []).map(parseServesTag).find((tag) => tag !== null);
      if (!tagged) return { home: null, lines: [], more: 0 };
      home = tagged.home;
      const reading = readDirections((await specTexts(taskService, [home]))[home] ?? "");
      if (reading.unread) return listNotRead(home);
      list = reading.lines;
      if (list.length === 0) return noListAt(home);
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
    return { home, lines: shown.map((line) => renderDirectionLine(line, opts.now)), more };
  } catch (error) {
    // A lookup failure says nothing about the list. A non-null home suppresses
    // the next opening as if its contents had been read and found unusable.
    return { home: null, lines: [], more: 0, couldNotLook: getLoggableErrorSummary(error) };
  }
}
