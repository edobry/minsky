/**
 * The direction list of a task's area, for a task that is linked to none.
 *
 * Every text here is made up: the harbour, its crane and its sail lofts exist
 * only in this file.
 */
import { describe, test, expect } from "bun:test";
import {
  areaDirectionLinesFor,
  areaTagsOf,
  chooseAreaList,
  type AreaDirectionDeps,
  type AreaListCandidate,
} from "./area-direction-lines";
import { parseDirections } from "./direction-lines";
import type { Task } from "./types";

const LIST_HEADING = "## Direction (Eugene's words)";

/** The clock of these tests: a day in the year of the made-up statements. */
const NOW = new Date("2026-06-15T12:00:00Z");

/**
 * Fourteen lines. Only D2, D3, D4, D5 and D14 share a word with the new task
 * below; D6 shares none, so no order by words brings it among the five.
 */
const HARBOUR_LINES: Array<[title: string, words: string]> = [
  ["Boats are painted before launch", "paint every boat before it goes into the water"],
  ["The crane is serviced in spring", "service the crane before the season opens"],
  ["One winch per slipway", "every slipway keeps a winch of its own"],
  ["The quay stays clear at night", "nothing is stored on the quay after dark"],
  ["East quay first", "the crane on the east quay is repaired first"],
  ["Sail lofts", "we measured the sail lofts for a whole season; what changed?"],
  ["One ledger for all moorings", "keep a single ledger for the moorings"],
  ["Buoys are numbered", "number every buoy from the harbour mouth inwards"],
  ["Ropes are dried indoors", "dry the ropes in the long shed"],
  ["Lanterns burn until dawn", "the lanterns stay lit until first light"],
  ["Nets are mended on Mondays", "mend the nets at the start of each week"],
  ["The slip is swept daily", "sweep the slip every evening"],
  ["Visitors moor outside", "visiting boats moor outside the inner basin"],
  ["Old gear is kept one winter", "do not replace old gear until it has stood one winter"],
];

function listOf(lines: Array<[title: string, words: string]>): string {
  return [
    "## Summary",
    "",
    "A made-up area.",
    "",
    LIST_HEADING,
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
/** A tag with a colon that names no area. */
const FAMILY = "family:words-lost";
/** What the made-up store writes down when the new task's parents are read. */
const PARENTS_READ = "ancestors mt#900";
const FERRIES = "ferries";
const UMBRELLA = "umbrella";

const harbour: Task = {
  id: "mt#100",
  title: "Harbour",
  status: "IN-PROGRESS",
  kind: UMBRELLA,
  tags: [HARBOUR, FAMILY],
  spec: listOf(HARBOUR_LINES),
};

/** A second umbrella with the same tag and a list of one line. */
const ferryPort: Task = {
  id: "mt#300",
  title: "Ferry port",
  status: "TODO",
  kind: UMBRELLA,
  tags: [HARBOUR, FERRIES],
  spec: listOf([["Ferries land at the north pier", "land the ferries at the north pier"]]),
};

const lighthouse: Task = {
  id: "mt#400",
  title: "Lighthouse",
  status: "TODO",
  kind: UMBRELLA,
  tags: ["lighthouse"],
  spec: listOf([["The lamp is trimmed nightly", "trim the lamp every night"]]),
};

/** The new task: no parent, two plain tags, and a list of its own. */
const newTask = {
  id: "mt#900",
  title: "Test whether a new crane can replace the old winch",
  tags: [HARBOUR, FERRIES],
  spec: [
    "## Summary",
    "",
    "Compare the two on the east quay.",
    "",
    LIST_HEADING,
    "",
    "### D1. The old one stays for now",
    "> keep it for now",
    "— 2026-06-01 09:00 EST, chat harbour-9",
    "State: leaning.",
  ].join("\n"),
};

/** The same task filed without a list in its text. */
const withoutList = { ...newTask, spec: "## Summary\n\nCompare the two on the east quay.\n" };
/** A task above the new one that holds a list of one line. */
const yard: Task = { ...lighthouse, id: "mt#450", tags: [] };
const YARD_READ = "texts mt#450";
/** The tag that names the first line of the lighthouse list. */
const SERVES_LIGHTHOUSE = "serves:mt#400#D1";

const NOT_SHOWN = [
  "D1 Boats are painted before launch",
  "D6 Sail lofts",
  "D7 One ledger for all moorings",
  "D8 Buoys are numbered",
  "D9 Ropes are dried indoors",
  "D10 Lanterns burn until dawn",
  "D11 Nets are mended on Mondays",
  "D12 The slip is swept daily",
  "D13 Visitors moor outside",
];

/** The services of one made-up store, with every read written down. */
function store(tasks: Task[], ancestors: Record<string, string[]> = {}) {
  const reads: string[] = [];
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const deps: AreaDirectionDeps = {
    taskService: {
      // The real backend filters by kind and scope in SQL; this one returns every task, so
      // the tests also show that the rule does not depend on that filter.
      listTasks: async (options) => {
        reads.push(`list ${options?.kind ?? "any kind"}`);
        return tasks;
      },
      getTasks: async (ids) => {
        reads.push(`tasks ${ids.join(",")}`);
        return ids.flatMap((id) => byId.get(id) ?? []);
      },
      getTaskSpecContent: async () => {
        throw new Error("the single read must not be used");
      },
      getTaskSpecTexts: async (ids) => {
        reads.push(`texts ${ids.join(",")}`);
        return Object.fromEntries(
          ids.flatMap((id) => {
            const spec = byId.get(id)?.spec;
            return spec === undefined ? [] : [[id, spec]];
          })
        );
      },
    },
    graph: {
      getAncestors: async (id) => {
        reads.push(`ancestors ${id}`);
        return ancestors[id] ?? [];
      },
    },
  };
  return { deps, reads };
}

const idsOf = (lines: string[]): string[] => lines.map((line) => line.split(" ")[0] ?? "");

function candidate(
  id: string,
  tags: string[],
  lineCount: number,
  unread = false
): AreaListCandidate {
  const lines = parseDirections(
    listOf(Array.from({ length: lineCount }, (_, i) => [`Line ${i + 1}`, `words of line ${i + 1}`]))
  );
  return { id, tags, lines, unread };
}

describe("areaTagsOf", () => {
  test("an area tag and a plain tag are told apart, and any other tag with a colon is left out", () => {
    expect(areaTagsOf(["Harbour", "area:quays", FAMILY, "serves:mt#100#D2", " ferries "])).toEqual({
      area: ["area:quays"],
      plain: [HARBOUR, FERRIES],
    });
  });
});

describe("chooseAreaList", () => {
  test("the list with the most lines is the area's, and the others are named", () => {
    const chosen = chooseAreaList(
      [HARBOUR, FERRIES],
      [candidate("mt#300", [HARBOUR, FERRIES], 1), candidate("mt#100", [HARBOUR], 14)]
    );
    expect(chosen?.home.id).toBe("mt#100");
    expect(chosen?.tag).toBe(HARBOUR);
    expect(chosen?.others.map((other) => [other.home.id, other.tag])).toEqual([
      ["mt#300", HARBOUR],
    ]);
  });

  test("lists of the same length: the lowest task number", () => {
    const chosen = chooseAreaList(
      [HARBOUR],
      [candidate("mt#1200", [HARBOUR], 3), candidate("mt#300", [HARBOUR], 3)]
    );
    expect(chosen?.home.id).toBe("mt#300");
  });

  test("the area tag wins over a plain tag where an umbrella with a list carries it", () => {
    const chosen = chooseAreaList(
      [HARBOUR, "area:quays"],
      [candidate("mt#100", [HARBOUR], 14), candidate("mt#700", ["area:quays"], 2)]
    );
    expect(chosen?.home.id).toBe("mt#700");
    expect(chosen?.tag).toBe("area:quays");
    // The plain tag's list is not offered beside it: the area tag is the explicit statement.
    expect(chosen?.others).toEqual([]);
  });

  test("an area tag that no list carries falls back to the plain tags", () => {
    const chosen = chooseAreaList([HARBOUR, "area:quays"], [candidate("mt#100", [HARBOUR], 14)]);
    expect(chosen?.home.id).toBe("mt#100");
    expect(chosen?.tag).toBe(HARBOUR);
  });

  test("a tag with a colon that is not an area tag finds nothing", () => {
    expect(chooseAreaList([FAMILY], [candidate("mt#100", [FAMILY], 14)])).toBeNull();
  });

  test("a task that carries the tag and holds no list is no candidate", () => {
    expect(chooseAreaList([HARBOUR], [candidate("mt#100", [HARBOUR], 0)])).toBeNull();
  });

  test("a list that cannot be read stands behind every list that can", () => {
    const chosen = chooseAreaList(
      [HARBOUR],
      [candidate("mt#200", [HARBOUR], 0, true), candidate("mt#300", [HARBOUR], 1)]
    );
    expect(chosen?.home.id).toBe("mt#300");
    expect(chosen?.others.map((other) => other.home.id)).toEqual(["mt#200"]);
  });

  test("tags are compared without regard to case", () => {
    expect(chooseAreaList(["HARBOUR"], [candidate("mt#100", ["Harbour"], 2)])?.home.id).toBe(
      "mt#100"
    );
  });
});

describe("areaDirectionLinesFor", () => {
  test("a task linked to nothing is shown its area's list, and every line not shown is named", async () => {
    const { deps, reads } = store([harbour, ferryPort, lighthouse]);
    const found = await areaDirectionLinesFor(newTask, deps, { now: NOW });

    expect(found?.home).toBe("mt#100");
    expect(found?.tag).toBe(HARBOUR);
    expect(found?.total).toBe(14);
    // mt#6168's order: the words the task shares with a line, then the number.
    expect(idsOf(found?.lines ?? [])).toEqual(["D5", "D2", "D3", "D4", "D14"]);
    expect(found?.lines[0]).toBe(
      'D5 [decided] "the crane on the east quay is repaired first" — Mar 2 · carried by Harbour supervisor'
    );
    // Line 6 shares no word with the task. It is not among the five, and it is named.
    expect(found?.notShown).toEqual(NOT_SHOWN);
    expect(found?.more).toBe(9);
    expect(found?.otherLists).toEqual([{ home: "mt#300", tag: HARBOUR, total: 1 }]);
    expect(found?.couldNotLook).toBeUndefined();
    // Three reads: the parents, the umbrellas, and the texts of the two that share a tag.
    expect(reads).toEqual([PARENTS_READ, `list ${UMBRELLA}`, "texts mt#100,mt#300"]);
  });

  test("a list of five lines or fewer is shown whole", async () => {
    const { deps } = store([ferryPort]);
    const found = await areaDirectionLinesFor(newTask, deps, { now: NOW });
    expect(found?.home).toBe("mt#300");
    expect(found?.lines).toHaveLength(1);
    expect(found?.notShown).toEqual([]);
    expect(found?.more).toBe(0);
    expect(found?.otherLists).toEqual([]);
  });

  test("max limits the lines, and the rest are named", async () => {
    const { deps } = store([harbour]);
    const found = await areaDirectionLinesFor(newTask, deps, { now: NOW, max: 1 });
    expect(idsOf(found?.lines ?? [])).toEqual(["D5"]);
    expect(found?.more).toBe(13);
    expect(found?.notShown).toHaveLength(13);
  });

  test("a task under a parent that holds a list is linked: nothing is added", async () => {
    const { deps, reads } = store([harbour, yard], { "mt#900": ["mt#450"] });
    expect(await areaDirectionLinesFor(withoutList, deps, { now: NOW })).toBeNull();
    // The umbrellas are not listed for a task that is linked.
    expect(reads).toEqual([PARENTS_READ, YARD_READ]);
  });

  test("a list of the task's own hides its parent's list, so the parent's is given here", async () => {
    const { deps, reads } = store([harbour, yard], { "mt#900": ["mt#450"] });
    const found = await areaDirectionLinesFor(newTask, deps, { now: NOW });

    expect(found).toMatchObject({
      home: "mt#450",
      linkedBy: "parent",
      tag: null,
      total: 1,
      more: 0,
      notShown: [],
      otherLists: [],
    });
    expect(idsOf(found?.lines ?? [])).toEqual(["D1"]);
    // The umbrellas are not listed: the task is linked, and the list it serves is known.
    expect(reads).toEqual([PARENTS_READ, YARD_READ, "tasks mt#450"]);
  });

  test("a list of the task's own hides the list its tag names, so that one is given here", async () => {
    const { deps, reads } = store([harbour, lighthouse]);
    const tagged = { ...newTask, tags: [HARBOUR, SERVES_LIGHTHOUSE] };
    const found = await areaDirectionLinesFor(tagged, deps, { now: NOW });

    expect(found).toMatchObject({ home: "mt#400", linkedBy: "tag", tag: null, total: 1 });
    expect(idsOf(found?.lines ?? [])).toEqual(["D1"]);
    expect(reads).toEqual([PARENTS_READ, "texts mt#400"]);
  });

  test("the line that a tag of the task above names comes first", async () => {
    const above: Task = { ...harbour, id: "mt#450", tags: [] };
    const between: Task = {
      id: "mt#460",
      title: "Winter work",
      status: "TODO",
      tags: ["serves:mt#450#D13"],
      spec: "## Summary\n",
    };
    const { deps } = store([above, between], { "mt#900": ["mt#460", "mt#450"] });
    const found = await areaDirectionLinesFor(newTask, deps, { now: NOW });

    expect(found).toMatchObject({ home: "mt#450", linkedBy: "parent", total: 14 });
    expect(idsOf(found?.lines ?? [])[0]).toBe("D13");
  });

  test("the nearest task above that holds a list comes before the tag", async () => {
    const { deps } = store([harbour, yard, lighthouse], { "mt#900": ["mt#450"] });
    const both = { ...newTask, tags: [SERVES_LIGHTHOUSE] };
    expect(await areaDirectionLinesFor(both, deps, { now: NOW })).toMatchObject({
      home: "mt#450",
      linkedBy: "parent",
    });
  });

  test("a tag that names a task without a list is said so", async () => {
    const bare: Task = { ...lighthouse, spec: "## Summary\n" };
    const { deps } = store([bare]);
    const tagged = { ...newTask, tags: [SERVES_LIGHTHOUSE] };
    const found = await areaDirectionLinesFor(tagged, deps, { now: NOW });

    expect(found).toMatchObject({ home: "mt#400", linkedBy: "tag", lines: [], total: 0 });
    expect(found?.couldNotLook).toContain("mt#400 holds no direction list");
  });

  test("a parent without a list does not link the task", async () => {
    const parent: Task = {
      id: "mt#450",
      title: "Winter work",
      status: "TODO",
      spec: "## Summary\n",
    };
    const { deps } = store([harbour, parent], { "mt#900": ["mt#450"] });
    expect((await areaDirectionLinesFor(newTask, deps, { now: NOW }))?.home).toBe("mt#100");
  });

  test("a parent whose list cannot be read links the task as well", async () => {
    const parent: Task = {
      id: "mt#450",
      title: "Winter work",
      status: "TODO",
      spec: [LIST_HEADING, "", '- "paint the dinghies before the big boats"'].join("\n"),
    };
    const { deps } = store([harbour, parent], { "mt#900": ["mt#450"] });
    expect(await areaDirectionLinesFor(withoutList, deps, { now: NOW })).toBeNull();

    // With a list of its own the task is told that the list it serves cannot be shown.
    const hidden = await areaDirectionLinesFor(newTask, deps, { now: NOW });
    expect(hidden).toMatchObject({ home: "mt#450", linkedBy: "parent", lines: [], total: 0 });
    expect(hidden?.couldNotLook).toContain("could not be read");
  });

  test("a task with the tag that names a line is linked, and nothing is read", async () => {
    const { deps, reads } = store([harbour]);
    const tagged = { ...withoutList, tags: [HARBOUR, SERVES_LIGHTHOUSE] };
    expect(await areaDirectionLinesFor(tagged, deps, { now: NOW })).toBeNull();
    expect(reads).toEqual([]);
  });

  test("a task without a tag that can name an area costs no read", async () => {
    const { deps, reads } = store([harbour]);
    for (const tags of [[], [FAMILY]]) {
      expect(await areaDirectionLinesFor({ ...withoutList, tags }, deps, { now: NOW })).toBeNull();
    }
    expect(reads).toEqual([]);
  });

  test("with a list of its own, such a task costs one read: whether a task above holds a list", async () => {
    const { deps, reads } = store([harbour]);
    expect(
      await areaDirectionLinesFor({ ...newTask, tags: [FAMILY] }, deps, { now: NOW })
    ).toBeNull();
    expect(reads).toEqual([PARENTS_READ]);
  });

  test("a task without a project is not shown the list of a project's umbrella", async () => {
    const asked: unknown[] = [];
    const { deps } = store([{ ...harbour, projectId: "project-b" }]);
    const listed = deps.taskService.listTasks;
    deps.taskService.listTasks = async (options) => {
      asked.push(options);
      return listed(options);
    };
    for (const projectId of [null, undefined]) {
      const found = await areaDirectionLinesFor({ ...newTask, projectId }, deps, { now: NOW });
      expect(found).toBeNull();
    }
    expect(asked).toEqual([{ kind: UMBRELLA }, { kind: UMBRELLA }]);
  });

  test("a task without a project is shown the list of an umbrella that has none either", async () => {
    const { deps } = store([
      { ...harbour, projectId: null },
      { ...ferryPort, projectId: "project-b" },
    ]);
    const found = await areaDirectionLinesFor({ ...newTask, projectId: null }, deps, { now: NOW });
    expect(found?.home).toBe("mt#100");
    expect(found?.otherLists).toEqual([]);
  });

  test("an area without a list shows nothing, and no text is read", async () => {
    const { deps, reads } = store([harbour, lighthouse]);
    const found = await areaDirectionLinesFor({ ...newTask, tags: ["dredging"] }, deps, {
      now: NOW,
    });
    expect(found).toBeNull();
    expect(reads).toEqual([PARENTS_READ, `list ${UMBRELLA}`]);
  });

  test("an umbrella that carries the tag and holds no list shows nothing", async () => {
    const empty: Task = { ...harbour, spec: "## Summary\n\nNo list here.\n" };
    const { deps } = store([empty]);
    expect(await areaDirectionLinesFor(newTask, deps, { now: NOW })).toBeNull();
  });

  test("a single task that holds a list is not an area's home", async () => {
    const single: Task = { ...harbour, kind: "implementation" };
    const { deps } = store([single]);
    expect(await areaDirectionLinesFor(newTask, deps, { now: NOW })).toBeNull();
  });

  test("an umbrella that is done or closed is not used", async () => {
    for (const status of ["DONE", "CLOSED"]) {
      const { deps } = store([{ ...harbour, status }]);
      expect(await areaDirectionLinesFor(newTask, deps, { now: NOW })).toBeNull();
    }
  });

  test("an umbrella of another project is not used, and the project is asked for", async () => {
    const elsewhere: Task = { ...harbour, projectId: "project-b" };
    const here: Task = { ...ferryPort, projectId: "project-a" };
    const asked: unknown[] = [];
    const { deps } = store([elsewhere, here]);
    const listed = deps.taskService.listTasks;
    deps.taskService.listTasks = async (options) => {
      asked.push(options);
      return listed(options);
    };
    const found = await areaDirectionLinesFor({ ...newTask, projectId: "project-a" }, deps, {
      now: NOW,
    });
    expect(found?.home).toBe("mt#300");
    expect(found?.otherLists).toEqual([]);
    expect(asked).toEqual([{ kind: UMBRELLA, projectScope: "project-a" }]);
  });

  test("the new task and the tasks above it are never their own area", async () => {
    const self: Task = { ...harbour, id: newTask.id };
    const { deps } = store([self]);
    expect(await areaDirectionLinesFor(newTask, deps, { now: NOW })).toBeNull();
  });

  test("a list that is there and cannot be read is said so, never shown as empty", async () => {
    const unread: Task = {
      ...harbour,
      spec: [LIST_HEADING, "", '- "paint every boat before it goes into the water"'].join("\n"),
    };
    const { deps } = store([unread]);
    const found = await areaDirectionLinesFor(newTask, deps, { now: NOW });
    expect(found?.home).toBe("mt#100");
    expect(found?.tag).toBe(HARBOUR);
    expect(found?.lines).toEqual([]);
    expect(found?.couldNotLook).toContain("mt#100 holds a direction list that could not be read");
  });

  test("a list that cannot be read is named beside the one that is shown", async () => {
    const unread: Task = {
      ...ferryPort,
      spec: [LIST_HEADING, "", '- "land the ferries at the north pier"'].join("\n"),
    };
    const { deps } = store([harbour, unread]);
    const found = await areaDirectionLinesFor(newTask, deps, { now: NOW });
    expect(found?.home).toBe("mt#100");
    expect(found?.otherLists).toEqual([{ home: "mt#300", tag: HARBOUR, total: 0, unread: true }]);
  });

  test("a read that fails is could-not-look, and never throws", async () => {
    const { deps } = store([harbour]);
    deps.graph.getAncestors = async () => {
      throw new Error("the harbour office is closed");
    };
    const found = await areaDirectionLinesFor(newTask, deps, { now: NOW });
    expect(found?.home).toBeNull();
    expect(found?.lines).toEqual([]);
    expect(found?.couldNotLook).toContain("the harbour office is closed");
  });

  test("a service without the bulk read is read task by task", async () => {
    const { deps } = store([harbour, ferryPort]);
    const single: string[] = [];
    const found = await areaDirectionLinesFor(
      newTask,
      {
        graph: deps.graph,
        taskService: {
          listTasks: deps.taskService.listTasks,
          getTasks: deps.taskService.getTasks,
          getTaskSpecContent: async (id) => {
            single.push(id);
            const task = id === harbour.id ? harbour : ferryPort;
            return { task, specPath: "", content: task.spec ?? "" };
          },
        },
      },
      { now: NOW }
    );
    expect(found?.home).toBe("mt#100");
    expect(single).toEqual(["mt#100", "mt#300"]);
  });

  test("a clock of another year prints the year", async () => {
    const { deps } = store([ferryPort]);
    const found = await areaDirectionLinesFor(newTask, deps, {
      now: new Date("2027-02-01T12:00:00Z"),
    });
    expect(found?.lines[0]).toContain("Mar 2, 2026");
  });
});
