/**
 * The direction list of a task's area, where the task's answer does not show it (mt#7007).
 *
 * A task under an umbrella that holds a direction list, or with a tag
 * `serves:<home>#D<n>`, is shown lines of that list (`direction-lines.ts`). Two
 * tasks were not: one filed with neither, also when its area keeps a list, and
 * one that is linked and holds a list in its own text, which is then the list
 * it is shown. This module finds the area's list for both, by the task's tags
 * for the first and by its link for the second. It picks lines in the same
 * order and names every line it does not show, so that a line the task's own
 * words do not reach can still be seen. It writes nothing and refuses nothing.
 *
 * The rule, with what it was measured against: `docs/direction-lines.md`.
 */
import { getLoggableErrorSummary } from "../errors/index";
import {
  cutAtWord,
  listNotRead,
  noListAt,
  parseServesTag,
  pickDirectionLines,
  readDirections,
  renderDirectionLine,
  specTexts,
  summaryOf,
  type DirectionLine,
  type DirectionLines,
} from "./direction-lines";
import type { TaskGraphService } from "./task-graph-service";
import type { TaskServiceInterface } from "./taskService";
import { isHiddenByDefaultStatus } from "./workflows";

/**
 * The kind of task an area's work hangs under. A single task that holds a list records a
 * decision about itself, and is not an area's home.
 */
const AREA_HOME_KIND = "umbrella";
/** The tag that states a task's area: `area:<key>`. */
const AREA_TAG_PREFIX = "area:";
/** The most characters of a line's title where the lines not shown are named. */
const NOT_SHOWN_TITLE_MAX_CHARS = 60;

/** What is known of a task when it is filed, without a read. */
export interface AreaTaskFacts {
  id: string;
  title: string;
  /** The task's text: its Summary is compared with the lines. */
  spec: string;
  tags: readonly string[];
  projectId?: string | null;
}

/** A task that may hold an area's list, with what the reader got out of its text. */
export interface AreaListCandidate {
  id: string;
  tags: readonly string[];
  lines: DirectionLine[];
  /** A list is there and no line of it could be read. */
  unread: boolean;
}

export interface AreaListChoice {
  home: AreaListCandidate;
  /** The tag the task shares with `home`. */
  tag: string;
  /** The other lists that share a tag, the longest first. */
  others: Array<{ home: AreaListCandidate; tag: string }>;
}

export interface OtherAreaList {
  home: string;
  tag: string;
  /** How many lines its list has; 0 with `unread` for one that could not be read. */
  total: number;
  unread?: true;
}

export interface AreaDirectionLines extends DirectionLines {
  /** The tag the task shares with `home`; null for a list the task is linked to. */
  tag: string | null;
  /**
   * Set when the task is linked to the list of `home`, by a task above it or by its tag, and
   * a list in its own text is what its answer shows.
   */
  linkedBy?: "parent" | "tag";
  /** How many lines the list of `home` has. */
  total: number;
  /** Number and title of every line that is not shown, in the list's order. */
  notShown: string[];
  /** Other open umbrellas that hold a list and share a tag with the task. */
  otherLists: OtherAreaList[];
}

export interface AreaDirectionDeps {
  taskService: Pick<
    TaskServiceInterface,
    "listTasks" | "getTasks" | "getTaskSpecContent" | "getTaskSpecTexts"
  >;
  graph: Pick<TaskGraphService, "getAncestors">;
}

const normalTag = (tag: string): string => tag.trim().toLowerCase();

/**
 * The tags of a task that can name its area: its `area:<key>` tags, and its plain tags. A
 * tag with a colon that is not an area tag (`family:…`, `serves:…`) names something else.
 */
export function areaTagsOf(tags: readonly string[]): { area: string[]; plain: string[] } {
  const all = tags.map(normalTag);
  return {
    area: all.filter(
      (tag) => tag.startsWith(AREA_TAG_PREFIX) && tag.length > AREA_TAG_PREFIX.length
    ),
    plain: all.filter((tag) => tag !== "" && !tag.includes(":")),
  };
}

const taskNumber = (id: string): number => Number(/(\d+)\s*$/.exec(id)?.[1] ?? Infinity);

/**
 * Which of the candidates holds the list of a task's area: one that carries the task's area
 * tag, else one that carries one of its plain tags. Of several, the one with the most lines,
 * then the lowest task number; the rest are returned as `others`. A candidate without a list
 * is passed over, and one whose list could not be read counts as a list of no lines.
 */
export function chooseAreaList(
  taskTags: readonly string[],
  candidates: readonly AreaListCandidate[]
): AreaListChoice | null {
  const holders = candidates.filter((candidate) => candidate.lines.length > 0 || candidate.unread);
  const sharing = (tags: string[]): Array<{ home: AreaListCandidate; tag: string }> =>
    holders.flatMap((home) => {
      const carried = new Set(home.tags.map(normalTag));
      const tag = tags.find((candidate) => carried.has(candidate));
      return tag === undefined ? [] : [{ home, tag }];
    });
  const { area, plain } = areaTagsOf(taskTags);
  const byArea = sharing(area);
  const [first, ...others] = (byArea.length > 0 ? byArea : sharing(plain)).sort(
    (a, b) =>
      b.home.lines.length - a.home.lines.length ||
      taskNumber(a.home.id) - taskNumber(b.home.id) ||
      a.home.id.localeCompare(b.home.id)
  );
  return first ? { ...first, others } : null;
}

function holdsList(spec: string): boolean {
  const reading = readDirections(spec);
  return reading.unread || reading.lines.length > 0;
}

const nameOf = (line: DirectionLine): string =>
  `${line.id} ${cutAtWord(line.title, NOT_SHOWN_TITLE_MAX_CHARS)}`.trim();

type Shown = Pick<AreaDirectionLines, "home" | "total" | "lines" | "more" | "notShown">;

/** Up to `max` lines of one list in the order of `pickDirectionLines`, and the rest by name. */
function shownOf(
  home: string,
  list: DirectionLine[],
  task: AreaTaskFacts,
  ancestorTags: string[],
  opts: { max?: number; now?: Date }
): Shown {
  const { shown, more } = pickDirectionLines(
    list,
    {
      title: task.title,
      summary: summaryOf(task.spec),
      tags: [...task.tags],
      ancestorTags,
      home,
    },
    opts.max
  );
  return {
    home,
    total: list.length,
    lines: shown.map((line) => renderDirectionLine(line, opts.now)),
    more,
    notShown: list.filter((line) => !shown.includes(line)).map(nameOf),
  };
}

/**
 * Lines of the direction list of a task's area, where the answer for the task does not show
 * that list already.
 *
 * A task is linked when a task above it holds a list, or it carries a tag
 * `serves:<home>#D<n>`; the nearest such task above comes before the tag, as in
 * `directionLinesFor`. A list in the task's own text does not link it.
 *
 * - Linked, no list of its own: `null`. Its answer shows the list it serves.
 * - Linked, with a list of its own: that own list is what its answer shows, so the list it
 *   serves is given here, with `linkedBy`.
 * - Not linked: the list of an open umbrella of the same project that carries the task's area
 *   tag, else one of its plain tags; `null` when the task carries no such tag or no such
 *   umbrella holds a list. A task without a project is compared with umbrellas without one.
 *
 * A task without a list of its own that is linked by tag, or carries no usable tag, costs no
 * read. Any other costs the tasks above it and their texts, then the umbrellas of the project
 * and the texts of those that share a tag.
 *
 * A read that fails gives `couldNotLook` and `home: null`; a list that is there and could
 * not be read gives `couldNotLook` with its `home`. It never throws.
 */
export async function areaDirectionLinesFor(
  task: AreaTaskFacts,
  deps: AreaDirectionDeps,
  opts: { max?: number; now?: Date } = {}
): Promise<AreaDirectionLines | null> {
  const own = holdsList(task.spec);
  const served = task.tags.map(parseServesTag).find((tag) => tag !== null) ?? null;
  const { area, plain } = areaTagsOf(task.tags);
  const usable = new Set([...area, ...plain]);
  if (!own && (served !== null || usable.size === 0)) return null;
  try {
    const { taskService, graph } = deps;
    const ancestors = await graph.getAncestors(task.id);
    const above = ancestors.length > 0 ? await specTexts(taskService, ancestors) : {};
    const holder = ancestors.find((id) => holdsList(above[id] ?? ""));
    const home = holder ?? served?.home;
    if (home !== undefined) {
      if (!own) return null;
      const linked = {
        tag: null,
        linkedBy: holder === undefined ? ("tag" as const) : ("parent" as const),
        otherLists: [],
      };
      const text =
        holder === undefined ? (await specTexts(taskService, [home]))[home] : above[home];
      const reading = readDirections(text ?? "");
      if (reading.lines.length === 0) {
        const none = reading.unread ? listNotRead(home) : noListAt(home);
        return { ...none, ...linked, total: 0, notShown: [] };
      }
      const ancestorTags =
        ancestors.length > 0
          ? (await taskService.getTasks(ancestors)).flatMap((candidate) => candidate.tags ?? [])
          : [];
      return { ...shownOf(home, reading.lines, task, ancestorTags, opts), ...linked };
    }
    if (usable.size === 0) return null;

    const project = task.projectId ?? null;
    const umbrellas = await taskService.listTasks({
      kind: AREA_HOME_KIND,
      ...(project ? { projectScope: project } : {}),
    });
    const chain = new Set([task.id, ...ancestors].map((id) => id.toLowerCase()));
    // Checked here as well as asked for: a service may not filter by kind, state or project,
    // and no scope asks for the umbrellas that have no project.
    const sharing = umbrellas.filter(
      (candidate) =>
        candidate.kind === AREA_HOME_KIND &&
        !isHiddenByDefaultStatus(candidate.status) &&
        !chain.has(candidate.id.toLowerCase()) &&
        (candidate.projectId ?? null) === project &&
        (candidate.tags ?? []).some((tag) => usable.has(normalTag(tag)))
    );
    if (sharing.length === 0) return null;

    const texts = await specTexts(
      taskService,
      sharing.map((candidate) => candidate.id)
    );
    const choice = chooseAreaList(
      task.tags,
      sharing.map((candidate) => ({
        id: candidate.id,
        tags: candidate.tags ?? [],
        ...readDirections(texts[candidate.id] ?? ""),
      }))
    );
    if (!choice) return null;

    const { home: umbrella, tag } = choice;
    const otherLists = choice.others.map((other) => ({
      home: other.home.id,
      tag: other.tag,
      total: other.home.lines.length,
      ...(other.home.unread ? { unread: true as const } : {}),
    }));
    if (umbrella.lines.length === 0) {
      return { ...listNotRead(umbrella.id), tag, total: 0, notShown: [], otherLists };
    }
    return { ...shownOf(umbrella.id, umbrella.lines, task, [], opts), tag, otherLists };
  } catch (error) {
    return {
      home: null,
      tag: null,
      total: 0,
      lines: [],
      more: 0,
      notShown: [],
      otherLists: [],
      couldNotLook: getLoggableErrorSummary(error),
    };
  }
}
