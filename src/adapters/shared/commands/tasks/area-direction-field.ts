/**
 * The field `areaDirections` in the answer of `tasks.create` (mt#7007).
 *
 * A new task that is linked to no direction list is shown up to five lines of
 * the list its area keeps, the lines that are not shown by number and title,
 * and the parent and the tag that would link the task. A new task that is
 * linked, and is shown the list in its own text, gets the list it serves the
 * same way. The lookup is in `@minsky/domain/tasks/area-direction-lines`; this
 * module decides when it runs, prints the result, and never lets a failed
 * lookup fail the create.
 */
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import {
  areaDirectionLinesFor,
  type AreaDirectionDeps,
  type AreaDirectionLines,
  type AreaTaskFacts,
} from "@minsky/domain/tasks/area-direction-lines";
import { DIRECTION_LINE_MAX_CHARS } from "@minsky/domain/tasks/direction-lines";
import type { DirectionsField } from "./direction-field";

/**
 * How the command reaches its services. Each is resolved inside the lookup: a service that
 * is not there, or fails to resolve, is a reason the lines could not be read.
 */
export interface AreaDirectionServices {
  getTaskService?: () => AreaDirectionDeps["taskService"];
  getTaskGraphService?: () => AreaDirectionDeps["graph"];
}

export interface AreaDirectionsField extends AreaDirectionLines {
  /** What would link the task to the list: its parent, and the tag where a line can be named. */
  link?: string;
}

export interface AreaDirectionFieldOptions {
  /** What the same answer already shows of a list the task is linked to, if anything. */
  directions?: DirectionsField;
  max?: number;
  now?: Date;
}

const INDENT = "  ";
const SEPARATOR = " · ";

function resolved<T>(get: (() => T) | undefined): T {
  if (!get) throw new Error("the task services are not available");
  return get();
}

/**
 * The field for a task that was just created, or `undefined` when there is nothing to add:
 * the answer already shows the list of another task (the task is linked, and is shown that
 * list once), the lookup for it already failed and said so, or the task's area keeps no
 * list. A list of the task's own does not count as a link, and where the answer shows that
 * one, the list the task serves is given here. Never throws.
 */
export async function areaDirectionsField(
  task: AreaTaskFacts,
  services: AreaDirectionServices,
  options: AreaDirectionFieldOptions = {}
): Promise<AreaDirectionsField | undefined> {
  // Read here and not passed down from the command, as in `directionsField`.
  const { directions, max, now = new Date() } = options;
  if (directions) {
    if (directions.home === null) return undefined;
    if (directions.home.toLowerCase() !== task.id.toLowerCase()) return undefined;
  }
  try {
    const found = await areaDirectionLinesFor(
      task,
      {
        // Getters: a task without a usable tag reads nothing and resolves no service.
        get taskService() {
          return resolved(services.getTaskService);
        },
        get graph() {
          return resolved(services.getTaskGraphService);
        },
      },
      { max, now }
    );
    if (found === null) return undefined;
    // A failed lookup has no list to link to, and a linked task needs no link.
    if (found.home === null || found.linkedBy !== undefined) return found;
    const parent = `parent ${found.home}`;
    return {
      ...found,
      link: found.lines.length > 0 ? `${parent}, or the tag serves:${found.home}#D<n>` : parent,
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

const countOf = (total: number): string => `${total} ${total === 1 ? "line" : "lines"}`;

/** `label` and the items after it, on as many printed lines as the limit asks for. */
function wrapped(label: string, items: string[]): string[] {
  const printed: string[] = [];
  let current = `${INDENT}${label}`;
  let empty = true;
  for (const item of items) {
    const next = empty ? `${current}${item}` : `${current}${SEPARATOR}${item}`;
    if (!empty && next.length > DIRECTION_LINE_MAX_CHARS) {
      printed.push(current);
      current = `${INDENT}${INDENT}${item}`;
    } else {
      current = next;
    }
    empty = false;
  }
  printed.push(current);
  return printed;
}

/** The field as text for an answer that is printed and not read as data. */
export function renderAreaDirectionsField(field: AreaDirectionsField): string {
  if (field.home === null) {
    return `Area direction: could not look (${field.couldNotLook})`;
  }
  const others = field.otherLists.map((other) =>
    other.unread
      ? `${other.home} (could not be read, "${other.tag}")`
      : `${other.home} (${countOf(other.total)}, "${other.tag}")`
  );
  const tail = [
    ...(field.link ? [`${INDENT}to link this task: ${field.link}`] : []),
    ...(others.length > 0 ? wrapped("also sharing a tag: ", others) : []),
  ];
  // A linked task is shown the list in its own text as its directions; this is the list it serves.
  const serves =
    field.linkedBy === undefined
      ? undefined
      : `Also serves the direction list of ${field.home}, through ` +
        `${field.linkedBy === "parent" ? "a task above it" : "its tag"}`;
  if (field.couldNotLook !== undefined) {
    return [
      serves === undefined
        ? `Not linked to a direction list. The tag "${field.tag}" leads to one that cannot be shown:`
        : `${serves}. It cannot be shown:`,
      `${INDENT}${field.couldNotLook}`,
      ...tail,
    ].join("\n");
  }
  return [
    serves === undefined
      ? `Not linked to a direction list. ${field.home} shares the tag "${field.tag}" and holds ` +
        `one (${countOf(field.total)}):`
      : `${serves} (${countOf(field.total)}):`,
    ...field.lines.map((line) => `${INDENT}${line}`),
    ...(field.notShown.length > 0
      ? [
          ...wrapped("not shown: ", field.notShown),
          `${INDENT}all ${field.total}: minsky tasks direction list ${field.home}`,
        ]
      : []),
    ...tail,
  ].join("\n");
}
