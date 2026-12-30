/**
 * The direction list of a task's area, for a task that is linked to none (mt#7007).
 *
 * A task under an umbrella that holds a direction list, or with a tag
 * `serves:<home>#D<n>`, is shown lines of that list (`direction-lines.ts`). A
 * task filed with neither was shown nothing, also when its area keeps a list.
 * This module finds that list by the task's tags, picks lines in the same order
 * and names every line it does not show, so that a line the task's own words do
 * not reach can still be seen. It writes nothing and refuses nothing.
 *
 * The rule, with what it was measured against: `docs/direction-lines.md`.
 */
import { getLoggableErrorSummary } from "../errors/index";
import {
  cutAtWord,
  listNotRead,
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
  /** The tag the task shares with `home`. */
  tag: string | null;
  /** How many lines the list of `home` has. */
  total: number;
  /** Number and title of every line that is not shown, in the list's order. */
  notShown: string[];
  /** Other open umbrellas that hold a list and share a tag with the task. */
  otherLists: OtherAreaList[];
}

export interface AreaDirectionDeps {
  taskService: Pick<TaskServiceInterface, "listTasks" | "getTaskSpecContent" | "getTaskSpecTexts">;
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

/**
 * Lines of the direction list of a task's area, for a task that is linked to no list.
 *
 * `null` when there is nothing to add: the task is linked (a task above it holds a list, or
 * it carries a tag `serves:<home>#D<n>`), it carries no tag that can name an area, or no open
 * umbrella of its project that carries such a tag holds a list. A list of its own does not
 * link a task.
 *
 * A task without a usable tag costs no read. Any other costs the parents, the umbrellas of
 * the project, and the texts of those that share a tag.
 *
 * A read that fails gives `couldNotLook` and `home: null`; a list that is there and could
 * not be read gives `couldNotLook` with its `home`. It never throws.
 */
export async function areaDirectionLinesFor(
  task: AreaTaskFacts,
  deps: AreaDirectionDeps,
  opts: { max?: number; now?: Date } = {}
): Promise<AreaDirectionLines | null> {
  if (task.tags.some((tag) => parseServesTag(tag) !== null)) return null;
  const { area, plain } = areaTagsOf(task.tags);
  const usable = new Set([...area, ...plain]);
  if (usable.size === 0) return null;
  try {
    const { taskService, graph } = deps;
    const ancestors = await graph.getAncestors(task.id);
    if (ancestors.length > 0) {
      const above = await specTexts(taskService, ancestors);
      if (ancestors.some((id) => holdsList(above[id] ?? ""))) return null;
    }

    const umbrellas = await taskService.listTasks({
      kind: AREA_HOME_KIND,
      ...(task.projectId ? { projectScope: task.projectId } : {}),
    });
    const chain = new Set([task.id, ...ancestors].map((id) => id.toLowerCase()));
    // Checked here as well as asked for: a service may not filter by kind, state or project.
    const sharing = umbrellas.filter(
      (candidate) =>
        candidate.kind === AREA_HOME_KIND &&
        !isHiddenByDefaultStatus(candidate.status) &&
        !chain.has(candidate.id.toLowerCase()) &&
        (!task.projectId || candidate.projectId === task.projectId) &&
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

    const { home, tag } = choice;
    const otherLists = choice.others.map((other) => ({
      home: other.home.id,
      tag: other.tag,
      total: other.home.lines.length,
      ...(other.home.unread ? { unread: true as const } : {}),
    }));
    if (home.lines.length === 0) {
      return { ...listNotRead(home.id), tag, total: 0, notShown: [], otherLists };
    }
    const { shown, more } = pickDirectionLines(
      home.lines,
      {
        title: task.title,
        summary: summaryOf(task.spec),
        tags: [...task.tags],
        ancestorTags: [],
        home: home.id,
      },
      opts.max
    );
    return {
      home: home.id,
      tag,
      total: home.lines.length,
      lines: shown.map((line) => renderDirectionLine(line, opts.now)),
      more,
      notShown: home.lines.filter((line) => !shown.includes(line)).map(nameOf),
      otherLists,
    };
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
