/**
 * The direction lists and the lines an agent is shown from them.
 *
 * Every text here is made up: the harbour, its boats and its ledger exist only
 * in this file.
 */
import { describe, test, expect } from "bun:test";
import {
  directionLinesFor,
  parseDirections,
  pickDirectionLines,
  renderDirectionLine,
  type DirectionLine,
} from "./direction-lines";
import { FakeTaskService } from "./fake-task-service";
import type { Task } from "./types";

const NEW_FORMAT = `## Summary

A harbour.

## Direction (Eugene's words)

### D1. Boats are painted before they are launched
> paint every boat before it goes into the water, no exceptions for the small ones
— 2026-03-02 10:15 EST, chat harbor-1
State: decided. Covers: from now on.
Carried by: Harbor supervisor.
### D2. One ledger for all moorings
> keep a single ledger for the moorings so nobody has to ask twice
— 2026-03-04 09:00 EST, ask#12
State: leaning. Covers: from now on.
Reading (agent): open, two ledgers exist today.
Carried by: nobody.

## Scope

Not a direction.
`;

const TODAYS_FORMAT = `## Summary

A harbour.

## Direction (Eugene's words)

1. **Boats are painted before they are launched.** Eugene said "paint every boat before it goes
   into the water, no exceptions for the small ones" (2026-03-02). State: decided. Carried by: Harbor supervisor.
2. **One ledger for all moorings.** "keep a single ledger for the moorings so nobody has to ask twice",
   2026-03-04. State: leaning. Carried by: nobody.

## Scope

Not a direction.
`;

const RENDERED = [
  'D1 [decided] "paint every boat before it goes into the water, no exceptions for the small ones" — Mar 2 · carried by Harbor supervisor',
  'D2 [leaning] "keep a single ledger for the moorings so nobody has to ask twice" — Mar 4 · nobody carries it',
];

const LIST_HEADING = "## Direction (Eugene's words)";

/** D2 first: a line nobody carries is shown before the others. */
const NOBODY_FIRST = [...RENDERED].reverse();

describe("parseDirections", () => {
  test("the plan's format gives the lines", () => {
    const lines = parseDirections(NEW_FORMAT);
    expect(lines.map((line) => line.id)).toEqual(["D1", "D2"]);
    expect(lines[0]).toMatchObject({
      title: "Boats are painted before they are launched",
      quotes: ["paint every boat before it goes into the water, no exceptions for the small ones"],
      date: "2026-03-02",
      state: "decided",
      covers: "from now on",
      carriedBy: "Harbor supervisor",
    });
    expect(lines[1]).toMatchObject({
      carriedBy: "nobody",
      reading: "open, two ledgers exist today",
    });
  });

  test("both formats give the same shown lines", () => {
    expect(parseDirections(NEW_FORMAT).map(renderDirectionLine)).toEqual(RENDERED);
    expect(parseDirections(TODAYS_FORMAT).map(renderDirectionLine)).toEqual(RENDERED);
  });

  test("a bulleted list is numbered by position, and **nobody** means nobody carries it", () => {
    const lines = parseDirections(
      [
        "## Direction, in Eugene's words",
        "",
        '- **Nets are mended in winter.** "mend the nets while the boats are out of the water"',
        '- **The pier stays open.** "the pier stays open to walkers all year" Served by: **nobody**',
      ].join("\n")
    );
    expect(lines.map((line) => [line.id, line.carriedBy])).toEqual([
      ["D1", undefined],
      ["D2", "nobody"],
    ]);
  });

  test("a list written as paragraphs: each paragraph with a quote is a line", () => {
    const lines = parseDirections(
      [
        LIST_HEADING,
        "",
        'Mar 2, 2026, 10:15 EST, harbour chat: "paint every boat before it goes into the water"',
        "",
        "A paragraph of the agent's own, without any quote.",
        "",
        '2026-03-04, to the office: "keep a single ledger for the moorings"',
        "",
        "- [ ] A box that is no line of the list.",
      ].join("\n")
    );
    expect(lines).toEqual([
      {
        id: "D1",
        title: "Mar 2, 2026, 10:15 EST, harbour chat",
        quotes: ["paint every boat before it goes into the water"],
        date: "2026-03-02",
      },
      {
        id: "D2",
        title: "2026-03-04, to the office",
        quotes: ["keep a single ledger for the moorings"],
        date: "2026-03-04",
      },
    ]);
  });

  test("a bare heading counts when the text below names Eugene", () => {
    const spec = [
      "## Direction",
      "",
      "What Eugene asked for, in their words:",
      "",
      '1. **Lamps on the pier.** "light the pier from dusk until the last boat is in"',
    ].join("\n");
    expect(parseDirections(spec)).toHaveLength(1);
    expect(parseDirections(spec.replace("What Eugene asked for, in their words:", ""))).toEqual([]);
  });

  test('"Direction chosen" and "Direction change" are other headings and give no lines', () => {
    const chosen = [
      "## Direction chosen",
      "",
      '1. **Blue paint.** Eugene picked "the blue paint for every hull this year".',
    ].join("\n");
    const change = [
      "## Direction change (principal chose the short pier, Eugene confirmed)",
      "",
      '1. **Short pier.** "build the short pier first and see who uses it"',
    ].join("\n");
    expect(parseDirections(chosen)).toEqual([]);
    expect(parseDirections(change)).toEqual([]);
    expect(parseDirections("## Summary\n\nNo list here.\n")).toEqual([]);
  });

  test("quote marks that do not close give no quote", () => {
    const [line] = parseDirections(
      [
        LIST_HEADING,
        "",
        '1. **Open quote.** Eugene said "paint the small boats first and then',
        "   the large ones, and nothing closes this.",
      ].join("\n")
    );
    expect(line?.quotes).toEqual([]);
    expect(renderDirectionLine(line as DirectionLine)).toBe("D1 Open quote");
  });

  test("a quoted passage under four words is not taken as their words", () => {
    const [line] = parseDirections(
      [
        LIST_HEADING,
        "",
        '1. **The "blue paint" rule.** "use the blue paint on every single hull"',
      ].join("\n")
    );
    expect(line?.quotes).toEqual(["use the blue paint on every single hull"]);
  });

  test("a second statement under one heading is the one shown", () => {
    const [line] = parseDirections(
      [
        LIST_HEADING,
        "",
        "### D3. Winter storage",
        "> store the boats in the long shed over the winter",
        "— 2026-01-10 08:00 EST, chat harbor-2",
        "> store them in the new shed instead, the long one leaks",
        "— 2026-02-20 08:00 EST, chat harbor-3",
        "State: decided.",
      ].join("\n")
    );
    expect(line?.quotes).toEqual([
      "store them in the new shed instead, the long one leaks",
      "store the boats in the long shed over the winter",
    ]);
    expect(line?.date).toBe("2026-02-20");
    expect(renderDirectionLine(line as DirectionLine)).toBe(
      'D3 [decided] "store them in the new shed instead, the long one leaks" — Feb 20'
    );
  });
});

describe("renderDirectionLine", () => {
  test("at most 160 characters, cut at a word, never reworded", () => {
    const quote = Array.from({ length: 60 }, (_, i) => `word${i}`).join(" ");
    const shown = renderDirectionLine({
      id: "D12",
      title: "A long one",
      quotes: [quote],
      date: "2026-12-20",
      state: "wish",
      carriedBy: "nobody",
    });
    expect(shown.length).toBeLessThanOrEqual(160);
    expect(shown.startsWith('D12 [wish] "word0 word1 ')).toBe(true);
    expect(shown.endsWith(' …" — Dec 20 · nobody carries it')).toBe(true);
    const cut = shown.slice('D12 [wish] "'.length, shown.indexOf(' …"'));
    expect(quote.startsWith(cut)).toBe(true);
    expect(quote[cut.length]).toBe(" ");
  });

  test("an unknown part is left out", () => {
    expect(renderDirectionLine({ id: "D1", title: "Only a title", quotes: [] })).toBe(
      "D1 Only a title"
    );
  });
});

/** Fourteen made-up lines. D3 and D9 have nobody; D11 shares many words with one task. */
function fourteen(): DirectionLine[] {
  const line = (n: number, title: string, quote: string, more: Partial<DirectionLine> = {}) => ({
    id: `D${n}`,
    title,
    quotes: [quote],
    date: `2026-04-${String(n).padStart(2, "0")}`,
    state: "decided",
    carriedBy: "Harbor supervisor",
    ...more,
  });
  return [
    line(1, "Paint", "paint every boat before launch"),
    line(2, "Ledger", "keep a single ledger for moorings"),
    line(3, "Lamps", "light the pier from dusk", { carriedBy: "nobody" }),
    line(4, "Nets", "mend nets during winter months"),
    line(5, "Shed", "store boats inside the new shed"),
    line(6, "Ropes", "replace frayed ropes every spring"),
    line(7, "Buoys", "repaint buoys bright orange yearly"),
    line(8, "Slipway", "keep the slipway clear always"),
    line(9, "Tides", "post tide tables beside the gate", { carriedBy: "nobody" }),
    line(10, "Anchors", "weigh anchors before each season"),
    line(
      11,
      "Crane inspection schedule",
      "inspect harbour crane cables pulleys hooks brakes motors gears " +
        "winches booms bolts welds rails wheels lights sirens switches fuses ladders railings"
    ),
    line(12, "Fenders", "hang fenders along the quay wall"),
    line(13, "Flags", "raise signal flags during storms"),
    line(14, "Bells", "ring the bell when fog arrives"),
  ];
}

describe("pickDirectionLines", () => {
  const HOME = "mt#100";
  const plain = { title: "Tidy the office", summary: "Desks and chairs.", home: HOME };
  const ids = (picked: { shown: DirectionLine[] }) => picked.shown.map((line) => line.id);

  test("a line the task is tagged with comes first", () => {
    const picked = pickDirectionLines(fourteen(), {
      ...plain,
      tags: ["process", "serves:mt#100#D12"],
      ancestorTags: [],
    });
    expect(ids(picked)).toEqual(["D12", "D3", "D9", "D14", "D13"]);
    expect(picked.more).toBe(9);
  });

  test("then a line the parent or umbrella is tagged with", () => {
    const picked = pickDirectionLines(fourteen(), {
      ...plain,
      tags: ["serves:mt#100#D6"],
      ancestorTags: ["serves:mt#100#D7", "serves:mt#999#D1"],
    });
    expect(ids(picked)).toEqual(["D6", "D7", "D3", "D9", "D14"]);
    expect(picked.more).toBe(9);
  });

  test("with no tag, the lines nobody carries, then the newest", () => {
    const picked = pickDirectionLines(fourteen(), { ...plain, tags: [], ancestorTags: [] });
    expect(ids(picked)).toEqual(["D3", "D9", "D14", "D13", "D12"]);
    expect(picked.more).toBe(9);
  });

  test("shared words between the task and a line put that line ahead of newer ones", () => {
    const picked = pickDirectionLines(fourteen(), {
      title: "Inspect the harbour crane",
      summary:
        "Check cables, pulleys, hooks, brakes, motors, gears, winches, booms, bolts, welds, " +
        "rails, wheels, lights, sirens, switches, fuses, ladders and railings on a schedule.",
      tags: [],
      ancestorTags: [],
      home: HOME,
    });
    expect(ids(picked)).toEqual(["D3", "D9", "D11", "D14", "D13"]);
    expect(picked.more).toBe(9);
  });

  test("words that say nothing about a subject do not count as shared", () => {
    const lines = fourteen();
    const picked = pickDirectionLines(lines, {
      title: "What should this have been about, and where would that have made more sense",
      summary: "Paint.",
      tags: [],
      ancestorTags: [],
      home: HOME,
    });
    // Only "paint" is shared, and only D1 holds it: the other words rank nothing.
    expect(ids(picked)).toEqual(["D3", "D9", "D1", "D14", "D13"]);
  });

  test("a tag for another home names no line here, and max is honoured", () => {
    const picked = pickDirectionLines(
      fourteen(),
      { ...plain, tags: ["serves:mt#999#D12"], ancestorTags: [] },
      2
    );
    expect(ids(picked)).toEqual(["D3", "D9"]);
    expect(picked.more).toBe(12);
  });
});

describe("directionLinesFor", () => {
  const umbrella: Task = {
    id: "mt#100",
    title: "Harbour",
    status: "IN-PROGRESS",
    spec: NEW_FORMAT,
  };
  const child: Task = {
    id: "mt#101",
    title: "Paint the dinghies",
    status: "READY",
    spec: "## Summary\n\nPaint the small boats.\n",
  };
  const loner: Task = {
    id: "mt#200",
    title: "Order a ledger",
    status: "TODO",
    spec: "## Summary\n\nOne ledger.\n",
  };
  const graphOf = (ancestors: Record<string, string[]>) => ({
    getAncestors: async (id: string) => ancestors[id] ?? [],
    listChildren: async () => [],
  });

  test("a child of an umbrella with a list gets the umbrella's lines", async () => {
    const result = await directionLinesFor("mt#101", {
      taskService: new FakeTaskService({ initialTasks: [umbrella, child] }),
      graph: graphOf({ "mt#101": ["mt#100"] }),
    });
    // D2 first: nobody carries it.
    expect(result).toEqual({ home: "mt#100", lines: NOBODY_FIRST, more: 0 });
  });

  test("the task that holds the list is its own home", async () => {
    const result = await directionLinesFor("mt#100", {
      taskService: new FakeTaskService({ initialTasks: [umbrella] }),
      graph: graphOf({}),
    });
    expect(result.home).toBe("mt#100");
    expect(result.lines).toEqual(NOBODY_FIRST);
  });

  test("a task without an umbrella gets its lines through the tag", async () => {
    const service = new FakeTaskService({ initialTasks: [umbrella, loner] });
    const before = await directionLinesFor("mt#200", { taskService: service, graph: graphOf({}) });
    expect(before).toEqual({ home: null, lines: [], more: 0 });

    const tagged = new FakeTaskService({
      initialTasks: [umbrella, { ...loner, tags: ["serves:mt#100#D2"] }],
    });
    const after = await directionLinesFor("mt#200", { taskService: tagged, graph: graphOf({}) });
    expect(after).toEqual({ home: "mt#100", lines: NOBODY_FIRST, more: 0 });
  });

  test("max limits the lines and more counts the rest", async () => {
    const result = await directionLinesFor(
      "mt#101",
      {
        taskService: new FakeTaskService({ initialTasks: [umbrella, child] }),
        graph: graphOf({ "mt#101": ["mt#100"] }),
      },
      { max: 1 }
    );
    expect(result.lines).toHaveLength(1);
    expect(result.more).toBe(1);
  });

  test("a bulk read of the texts is used when the service has one", async () => {
    const service = new FakeTaskService({ initialTasks: [umbrella, child] });
    const asked: string[][] = [];
    const result = await directionLinesFor("mt#101", {
      taskService: {
        getTask: (id) => service.getTask(id),
        getTasks: (taskIds) => service.getTasks(taskIds),
        getTaskSpecContent: async () => {
          throw new Error("the single read must not be used");
        },
        getTaskSpecTexts: async (taskIds) => {
          asked.push(taskIds);
          return { "mt#100": NEW_FORMAT, "mt#101": "## Summary\n\nPaint.\n" };
        },
      },
      graph: graphOf({ "mt#101": ["mt#100"] }),
    });
    expect(asked).toEqual([["mt#101", "mt#100"]]);
    expect(result.home).toBe("mt#100");
  });

  test("a read that fails is reported as could-not-look, never as an empty list", async () => {
    const result = await directionLinesFor("mt#101", {
      taskService: new FakeTaskService({ initialTasks: [umbrella, child] }),
      graph: {
        getAncestors: async () => {
          throw new Error("the harbour office is closed");
        },
        listChildren: async () => [],
      },
    });
    expect(result.lines).toEqual([]);
    expect(result.couldNotLook).toContain("the harbour office is closed");
  });

  test("a task that does not exist is could-not-look too", async () => {
    const result = await directionLinesFor("mt#404", {
      taskService: new FakeTaskService(),
      graph: graphOf({}),
    });
    expect(result.couldNotLook).toContain("mt#404");
    expect(result.home).toBeNull();
  });
});
