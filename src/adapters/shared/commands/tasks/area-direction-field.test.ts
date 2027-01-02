/**
 * The field `areaDirections` in the answer of `tasks.create`: when it is there,
 * what it holds and how it is printed. Every text is made up.
 */
import { describe, test, expect } from "bun:test";
import { DIRECTION_LINE_MAX_CHARS } from "@minsky/domain/tasks/direction-lines";
import { FakeTaskService } from "@minsky/domain/tasks/fake-task-service";
import type { TaskGraphService } from "@minsky/domain/tasks/task-graph-service";
import type { Task } from "@minsky/domain/tasks/types";
import type { CommandExecutionContext, InferParams } from "../../command-registry";
import {
  areaDirectionsField,
  renderAreaDirectionsField,
  type AreaDirectionServices,
} from "./area-direction-field";
import { TasksCreateCommand } from "./crud-commands";
import { tasksCreateParams } from "./task-parameters";

const HEADING = "## Direction (Eugene's words)";

/** The words of line D5, which every answer below shows once. */
const EAST_QUAY = "the crane on the east quay is repaired first";

/** Seven lines. D1 and D6 share no word with the new task, so they are not among the five. */
const LINES: Array<[title: string, words: string]> = [
  ["Boats are painted before launch", "paint every boat before it goes into the water"],
  ["The crane is serviced in spring", "service the crane before the season opens"],
  ["One winch per slipway", "every slipway keeps a winch of its own"],
  ["The quay stays clear at night", "nothing is stored on the quay after dark"],
  ["East quay first", EAST_QUAY],
  ["Sail lofts", "we measured the sail lofts for a whole season; what changed?"],
  ["Old gear is kept one winter", "do not replace old gear until it has stood one winter"],
];

function listOf(lines: Array<[title: string, words: string]>): string {
  return [
    HEADING,
    "",
    ...lines.flatMap(([title, words], index) => [
      `### D${index + 1}. ${title}`,
      `> ${words}`,
      "— 2026-03-02 10:15 EST, chat harbour-1",
      "State: decided.",
      "Carried by: Harbour supervisor.",
    ]),
  ].join("\n");
}

const HARBOUR = "harbour";
const harbour: Task = {
  id: "mt#100",
  title: "Harbour",
  status: "IN-PROGRESS",
  kind: "umbrella",
  tags: [HARBOUR],
  spec: listOf(LINES),
};
const ferryPort: Task = {
  id: "mt#300",
  title: "Ferry port",
  status: "TODO",
  kind: "umbrella",
  tags: [HARBOUR, "ferries"],
  spec: listOf([["Ferries land at the north pier", "land the ferries at the north pier"]]),
};

const TITLE = "Test whether a new crane can replace the old winch";
const SPEC = "## Summary\n\nCompare the two on the east quay.\n";
const newTask = { id: "mt#900", title: TITLE, spec: SPEC, tags: [HARBOUR, "ferries"] };

const AT = new Date("2026-06-15T12:00:00Z");
const LINK = "parent mt#100, or the tag serves:mt#100#D<n>";
const NOT_AVAILABLE = "the task services are not available";
const NOTHING_READ = "nothing may be read here";

/** The graph of the made-up store: who is whose parent, and nothing else. */
function graphOf(parents = new Map<string, string>()): TaskGraphService {
  return {
    addParent: async (child: string, parent: string) => {
      parents.set(child, parent);
    },
    getAncestors: async (id: string) => {
      const parent = parents.get(id);
      return parent === undefined ? [] : [parent];
    },
    listChildren: async () => [],
  } as unknown as TaskGraphService;
}

function services(tasks: Task[] = [harbour, ferryPort]): AreaDirectionServices {
  const taskService = new FakeTaskService({ initialTasks: tasks });
  const graph = graphOf();
  return { getTaskService: () => taskService, getTaskGraphService: () => graph };
}

const mustNotLook: AreaDirectionServices = {
  getTaskService: () => {
    throw new Error(NOTHING_READ);
  },
  getTaskGraphService: () => {
    throw new Error(NOTHING_READ);
  },
};

describe("areaDirectionsField", () => {
  test("a task linked to nothing gets its area's lines and the two ways to link it", async () => {
    const field = await areaDirectionsField(newTask, services(), { now: AT });
    expect(field?.home).toBe("mt#100");
    expect(field?.tag).toBe(HARBOUR);
    expect(field?.lines).toHaveLength(5);
    expect(field?.notShown).toEqual(["D1 Boats are painted before launch", "D6 Sail lofts"]);
    expect(field?.otherLists).toEqual([{ home: "mt#300", tag: HARBOUR, total: 1 }]);
    expect(field?.link).toBe(LINK);
  });

  test("a task whose answer already shows another task's list gets nothing more, and nothing is read", async () => {
    const directions = { home: "mt#450", lines: ['D1 "trim the lamp every night"'], more: 0 };
    expect(
      await areaDirectionsField(newTask, mustNotLook, { now: AT, directions })
    ).toBeUndefined();
  });

  test("a task that holds a list of its own is still shown its area's", async () => {
    const directions = { home: "MT#900", lines: ['D1 [leaning] "keep it for now"'], more: 0 };
    const field = await areaDirectionsField(newTask, services(), { now: AT, directions });
    expect(field?.home).toBe("mt#100");
  });

  test("a lookup that already failed is not said a second time", async () => {
    const directions = { home: null, lines: [], more: 0, couldNotLook: NOT_AVAILABLE };
    expect(
      await areaDirectionsField(newTask, mustNotLook, { now: AT, directions })
    ).toBeUndefined();
  });

  test("an area without a list gives no field", async () => {
    const field = await areaDirectionsField({ ...newTask, tags: ["dredging"] }, services(), {
      now: AT,
    });
    expect(field).toBeUndefined();
  });

  test("services that are not there are could-not-look, and so is one that fails to resolve", async () => {
    const missing = await areaDirectionsField(newTask, {}, { now: AT });
    expect(missing?.home).toBeNull();
    expect(missing?.couldNotLook).toBe(NOT_AVAILABLE);

    const failing = await areaDirectionsField(newTask, mustNotLook, { now: AT });
    expect(failing?.couldNotLook).toContain(NOTHING_READ);
    expect(failing?.lines).toEqual([]);
  });

  test("a task without a usable tag resolves no service at all", async () => {
    expect(
      await areaDirectionsField({ ...newTask, tags: [] }, mustNotLook, { now: AT })
    ).toBeUndefined();
  });
});

/** The field of the new task in the given store; a test that prints it needs it to be there. */
async function shownFor(from: AreaDirectionServices) {
  const field = await areaDirectionsField(newTask, from, { now: AT });
  if (!field) throw new Error("the field is missing");
  return field;
}

describe("renderAreaDirectionsField", () => {
  test("the text names the list, the lines not shown, the ways to link and the other lists", async () => {
    const field = await shownFor(services());
    const printed = renderAreaDirectionsField(field).split("\n");

    expect(printed[0]).toBe(
      'Not linked to a direction list. mt#100 shares the tag "harbour" and holds one (7 lines):'
    );
    expect(printed.slice(1, 6).map((line) => line.trim().split(" ")[0])).toEqual([
      "D5",
      "D2",
      "D3",
      "D4",
      "D7",
    ]);
    expect(printed).toContain("  not shown: D1 Boats are painted before launch · D6 Sail lofts");
    expect(printed).toContain("  all 7: minsky tasks direction list mt#100");
    expect(printed).toContain(`  to link this task: ${LINK}`);
    expect(printed).toContain('  also sharing a tag: mt#300 (1 line, "harbour")');
    for (const line of printed) expect(line.length).toBeLessThanOrEqual(DIRECTION_LINE_MAX_CHARS);
  });

  test("many lines not shown are wrapped, each printed line within the limit", () => {
    const notShown = Array.from({ length: 40 }, (_, i) => `D${i + 6} A line about the moorings`);
    const printed = renderAreaDirectionsField({
      home: "mt#100",
      tag: HARBOUR,
      total: 45,
      lines: ['D1 "paint every boat"'],
      more: notShown.length,
      notShown,
      otherLists: [],
      link: LINK,
    }).split("\n");
    const named = printed.filter((line) => line.includes("A line about the moorings"));
    expect(named.length).toBeGreaterThan(1);
    expect(named.join(" ").match(/D\d+ A line/g)).toHaveLength(40);
    for (const line of printed) expect(line.length).toBeLessThanOrEqual(DIRECTION_LINE_MAX_CHARS);
  });

  test("a list shown whole has no line about the rest", async () => {
    const field = await shownFor(services([ferryPort]));
    const printed = renderAreaDirectionsField(field);
    expect(printed).toContain("holds one (1 line):");
    expect(printed).not.toContain("not shown");
    expect(printed).not.toContain("all 1");
    expect(printed).not.toContain("also sharing a tag");
  });

  test("a list that cannot be read is said so, with the parent that would link the task", async () => {
    const unread: Task = {
      ...harbour,
      spec: [HEADING, "", '- "paint every boat before it goes into the water"'].join("\n"),
    };
    const field = await shownFor(services([unread]));
    expect(field.lines).toEqual([]);
    expect(field.link).toBe("parent mt#100");
    const printed = renderAreaDirectionsField(field);
    expect(printed).toContain("mt#100 holds a direction list that could not be read");
    expect(printed).toContain("to link this task: parent mt#100");
  });

  test("a lookup that failed is one line", () => {
    const printed = renderAreaDirectionsField({
      home: null,
      tag: null,
      total: 0,
      lines: [],
      more: 0,
      notShown: [],
      otherLists: [],
      couldNotLook: NOT_AVAILABLE,
    });
    expect(printed).toBe(`Area direction: could not look (${NOT_AVAILABLE})`);
  });

  test("a list the task is linked to and that cannot be read is said so, without a way to link", () => {
    const reason = "mt#100 holds a direction list that could not be read";
    const printed = renderAreaDirectionsField({
      home: "mt#100",
      tag: null,
      linkedBy: "parent",
      total: 0,
      lines: [],
      more: 0,
      notShown: [],
      otherLists: [],
      couldNotLook: reason,
    });
    expect(printed).toBe(
      [
        "Also serves the direction list of mt#100, through a task above it. It cannot be shown:",
        `  ${reason}`,
      ].join("\n")
    );
  });
});

describe("tasks.create and the direction list of the new task's area", () => {
  const context = { interface: "mcp", format: "json" } as CommandExecutionContext;
  type CreateParams = InferParams<typeof tasksCreateParams>;

  function harbourOffice(tasks: Task[] = [harbour, ferryPort]) {
    const taskService = new FakeTaskService({ initialTasks: tasks, idPrefix: "mt#" });
    const graph = graphOf();
    const command = new TasksCreateCommand(
      undefined,
      () => graph,
      () => taskService
    );
    const create = (args: Partial<CreateParams>) =>
      command.execute({ title: TITLE, spec: SPEC, json: true, ...args } as CreateParams, context);
    return { create };
  }

  test("a task filed with the area's tag and no parent is shown the area's list", async () => {
    const { create } = harbourOffice();
    const answer = await create({ tag: [HARBOUR, "ferries"] });

    expect(answer).toMatchObject({
      success: true,
      areaDirections: {
        home: "mt#100",
        tag: HARBOUR,
        total: 7,
        notShown: ["D1 Boats are painted before launch", "D6 Sail lofts"],
        otherLists: [{ home: "mt#300", tag: HARBOUR, total: 1 }],
        link: LINK,
      },
    });
    expect(answer).not.toHaveProperty("directions");
    const message = String((answer as { message: unknown }).message);
    expect(message).toContain("D6 Sail lofts");
    expect(message).toContain(`to link this task: ${LINK}`);
  });

  test("a task created under a parent that holds a list is shown that list once", async () => {
    const { create } = harbourOffice();
    const answer = await create({ tag: [HARBOUR], parent: "mt#100" });

    expect(answer).toMatchObject({ success: true, directions: { home: "mt#100" } });
    expect(answer).not.toHaveProperty("areaDirections");
    const message = String((answer as { message: unknown }).message);
    expect(message.split(EAST_QUAY)).toHaveLength(2);
    expect(message).not.toContain("Not linked");
  });

  test("a task in an area without a list, or without a tag, is answered as where no list exists", async () => {
    for (const args of [{ tag: ["dredging"] }, {}]) {
      // The same creation in a store that holds no list at all.
      const before = await harbourOffice([]).create(args);
      const answer = await harbourOffice().create(args);

      expect(answer).not.toHaveProperty("areaDirections");
      expect(answer).toEqual(before);
      expect(answer).toMatchObject({ success: true, task: { id: "mt#1", title: TITLE } });
    }
  });

  describe("a task filed with a list in its own text, which is what the answer shows as its directions", () => {
    const OWN_LIST = [
      SPEC,
      HEADING,
      "",
      "### D1. The old one stays for now",
      "> keep the old winch for now",
      "— 2026-06-01 09:00 EST, chat harbour-9",
      "State: leaning.",
    ].join("\n");

    /** The made-up store drops the text and tags of a new task; the real one keeps them. */
    class StoreThatKeepsTheText extends FakeTaskService {
      override async createTaskFromTitleAndSpec(
        ...args: Parameters<FakeTaskService["createTaskFromTitleAndSpec"]>
      ): Promise<Task> {
        const [, spec, options] = args;
        const task = await super.createTaskFromTitleAndSpec(...args);
        return Object.assign(task, { spec, tags: options?.tags ?? [] });
      }
    }

    function create(args: Partial<CreateParams>) {
      const taskService = new StoreThatKeepsTheText({
        initialTasks: [harbour, ferryPort],
        idPrefix: "mt#",
      });
      const graph = graphOf();
      const command = new TasksCreateCommand(
        undefined,
        () => graph,
        () => taskService
      );
      return command.execute(
        { title: TITLE, spec: OWN_LIST, json: true, ...args } as CreateParams,
        context
      );
    }

    test("under a parent that holds a list: the parent's list is shown as well", async () => {
      const answer = await create({ parent: "mt#100" });

      expect(answer).toMatchObject({
        success: true,
        directions: { home: "mt#1" },
        areaDirections: { home: "mt#100", linkedBy: "parent", tag: null, total: 7 },
      });
      expect(answer).not.toHaveProperty("areaDirections.link");
      const message = String((answer as { message: unknown }).message);
      expect(message).toContain("keep the old winch for now");
      expect(message.split(EAST_QUAY)).toHaveLength(2);
      expect(message).toContain(
        "Also serves the direction list of mt#100, through a task above it"
      );
      expect(message).not.toContain("Not linked");
    });

    test("with the tag that names a line of another list: that list is shown as well", async () => {
      const answer = await create({ tag: ["serves:mt#100#D6"] });

      expect(answer).toMatchObject({
        success: true,
        directions: { home: "mt#1" },
        areaDirections: { home: "mt#100", linkedBy: "tag", tag: null, total: 7 },
      });
      const shown = (answer as { areaDirections: { lines: string[] } }).areaDirections.lines;
      expect(shown[0]).toStartWith("D6 ");
      const message = String((answer as { message: unknown }).message);
      expect(message).toContain("Also serves the direction list of mt#100, through its tag");
      expect(message).not.toContain("Not linked");
    });

    test("linked to nothing: the area's list, and how to link", async () => {
      const answer = await create({ tag: [HARBOUR] });

      expect(answer).toMatchObject({
        success: true,
        directions: { home: "mt#1" },
        areaDirections: { home: "mt#100", tag: HARBOUR, link: LINK },
      });
      expect(answer).not.toHaveProperty("areaDirections.linkedBy");
    });
  });

  test("the project of the created task limits the lookup to that project's umbrellas", async () => {
    const HERE = "project-here";
    // A longer list in another project: it would be the one shown if the project were not passed on.
    const elsewhere: Task = {
      ...harbour,
      id: "mt#50",
      projectId: "project-elsewhere",
      spec: listOf([...LINES, ["Buoys are checked monthly", "check every buoy once a month"]]),
    };
    /** A store that reports the project of a new task, as the database-backed one does. */
    class StoreOfOneProject extends FakeTaskService {
      override async createTaskFromTitleAndSpec(
        ...args: Parameters<FakeTaskService["createTaskFromTitleAndSpec"]>
      ): Promise<Task> {
        return { ...(await super.createTaskFromTitleAndSpec(...args)), projectId: HERE };
      }
    }
    const taskService = new StoreOfOneProject({
      initialTasks: [{ ...harbour, projectId: HERE }, elsewhere],
      idPrefix: "mt#",
    });
    const graph = graphOf();
    const command = new TasksCreateCommand(
      undefined,
      () => graph,
      () => taskService
    );

    const answer = await command.execute(
      { title: TITLE, spec: SPEC, json: true, tag: [HARBOUR] } as CreateParams,
      context
    );

    expect(answer).toMatchObject({
      success: true,
      areaDirections: { home: "mt#100", total: 7, otherLists: [] },
    });
  });
});
