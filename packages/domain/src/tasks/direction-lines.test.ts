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
  readDirections,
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

/** The clock of these tests: a day in the year of the made-up statements. */
const NOW = new Date("2026-06-15T12:00:00Z");

const LONG_STATE =
  "decided for the small boats, still open for the large ones because the long shed leaks " +
  "and the new one has no lights, ask again before the winter storage starts";
const LONG_CARRIER =
  "the harbour supervisor together with the winter storage crew and both apprentices";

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
    const shown = (spec: string) => parseDirections(spec).map((l) => renderDirectionLine(l, NOW));
    expect(shown(NEW_FORMAT)).toEqual(RENDERED);
    expect(shown(TODAYS_FORMAT)).toEqual(RENDERED);
  });

  test('"Carried by: nobody" with a note, a comma or a date after it means nobody carries it', () => {
    const lines = parseDirections(
      [
        LIST_HEADING,
        "",
        "### D1. Lamps on the pier",
        "> light the pier from dusk until the last boat is in",
        "— 2026-03-02 10:15 EST, chat harbor-1",
        "Carried by: nobody (since Mar 9).",
        "### D2. Tide tables",
        "> post the tide tables beside the gate every morning",
        "— 2026-03-03 10:15 EST, chat harbor-1",
        "Carried by: nobody, the harbour chat is closed.",
        "### D3. Fog bell",
        "> ring the bell when the fog comes in",
        "— 2026-03-04 10:15 EST, chat harbor-1",
        "Served by: nobody yet",
        "### D4. Nets",
        "> mend the nets while the boats are out of the water",
        "— 2026-03-05 10:15 EST, chat harbor-1",
        "Carried by: nobody but the net loft.",
      ].join("\n")
    );
    expect(lines.map((line) => line.carriedBy)).toEqual([
      "nobody",
      "nobody",
      "nobody",
      // Somebody carries this one: "nobody but" names a carrier.
      "nobody but the net loft",
    ]);
    expect(lines.map((line) => renderDirectionLine(line, NOW))).toEqual([
      'D1 "light the pier from dusk until the last boat is in" — Mar 2 · nobody carries it',
      'D2 "post the tide tables beside the gate every morning" — Mar 3 · nobody carries it',
      'D3 "ring the bell when the fog comes in" — Mar 4 · nobody carries it',
      'D4 "mend the nets while the boats are out of the water" — Mar 5 · carried by nobody but the net loft',
    ]);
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

  test("a list written as paragraphs: each paragraph that quotes the principal is a line", () => {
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

  test.each(["Eugene typed in Codex", "Eugene, in **Claude**", "Eugene wrote to the reviewer"])(
    "keeps a principal quote when the source ends with a location or recipient (%s)",
    (source) => {
      const lines = parseDirections(
        [LIST_HEADING, "", `2026-03-02, ${source}: "keep both ledgers on the desk"`].join("\n")
      );
      expect(lines.map((line) => line.quotes)).toEqual([["keep both ledgers on the desk"]]);
    }
  );

  test.each(["Codex", "the agent", "**Reviewer**", "Claude"])(
    "ignores a dated quote attributed to %s but retains a location",
    (speaker) => {
      const lines = parseDirections(
        [
          LIST_HEADING,
          "",
          `2026-03-02, ${speaker}: "order a second ledger for the office"`,
          "",
          '2026-03-03, supervisor chat: "keep every ledger in the office"',
        ].join("\n")
      );
      expect(lines.map((line) => line.quotes)).toEqual([["keep every ledger in the office"]]);
    }
  );

  test("in a list of paragraphs a quote is taken only when the text gives it to the principal", () => {
    const lines = parseDirections(
      [
        LIST_HEADING,
        "",
        // An option that an agent wrote: nobody said the principal said it.
        'The option on the table was "keep both ledgers and merge them later".',
        "",
        'Harbour supervisor\'s reading: "one coat of paint is enough for the dinghies"',
        "",
        'The reviewer then wrote "this pier is wide enough for two carts".',
        "",
        // A title in quotes, and no word about who said it.
        'See the note "how many ledgers the office keeps" for the rest.',
        "",
        // The source line gives the answer to the principal, not the question before it.
        '2026-03-04, 09:00 EST, harbour chat, on the question "how many ledgers does the ' +
          'office keep": "keep a single ledger for the moorings"',
        "",
        'He asked for it twice, on 2026-03-02 ("paint every boat before it goes into the ' +
          'water") and on 2026-03-09 ("the small ones too, no exceptions").',
        "",
        'Eugene, Mar 11, 2026, 08:30 EST, harbour chat: "light the pier from dusk". The agent ' +
          'then proposed "lamps only on the outer half of the pier".',
        "",
        // The name alone before the colon, and the saying after the words.
        '**Eugene:** "tie every boat with two lines"',
        "",
        '"store the nets in the loft over the winter", Eugene said when the harbour closed.',
        "",
        'Eugene, in the harbour chat on Mar 2, typed "sweep the slipway after every launch".',
        "",
        // Somebody else's, however close the name stands.
        'Eugene\'s agent: "count the moorings twice a year"',
        "",
        // A word that only starts like a month is no source line.
        'Market 12 stalls: "sell the fish before noon each day"',
      ].join("\n")
    );
    expect(lines.map((line) => line.quotes)).toEqual([
      ["keep a single ledger for the moorings"],
      ["paint every boat before it goes into the water", "the small ones too, no exceptions"],
      ["light the pier from dusk"],
      ["tie every boat with two lines"],
      ["store the nets in the loft over the winter"],
      ["sweep the slipway after every launch"],
    ]);
    expect(lines.map((line) => line.id)).toEqual(["D1", "D2", "D3", "D4", "D5", "D6"]);
    expect(lines.map((line) => line.date)).toEqual([
      "2026-03-04",
      "2026-03-02",
      "2026-03-11",
      undefined,
      undefined,
      undefined,
    ]);
  });

  test("a list whose quotes are given to nobody gives no line, and is known as not read", () => {
    const unread = [
      LIST_HEADING,
      "",
      'The harbour wants "a single ledger for all the moorings" and no second one.',
    ].join("\n");
    expect(parseDirections(unread)).toEqual([]);
    expect(readDirections(unread)).toEqual({ lines: [], unread: true });

    // Bullets without a bold title are a shape the reader does not know.
    const bullets = [LIST_HEADING, "", '- "paint every boat before it goes into the water"'];
    expect(readDirections(bullets.join("\n"))).toEqual({ lines: [], unread: true });

    // A quote mark that never closes hides whatever was meant to be quoted.
    const open = [LIST_HEADING, "", 'Mar 2, 2026, harbour chat: "paint every boat first'];
    expect(readDirections(open.join("\n"))).toEqual({ lines: [], unread: true });

    // A section that quotes nothing only points somewhere: there is no list in it to read.
    const pointer = [LIST_HEADING, "", "Lines 2 and 3 of the list kept in mt#100."].join("\n");
    expect(readDirections(pointer)).toEqual({ lines: [], unread: false });
    expect(readDirections("## Summary\n\nNo list here.\n")).toEqual({ lines: [], unread: false });
    expect(readDirections(NEW_FORMAT).unread).toBe(false);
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
    expect(renderDirectionLine(line as DirectionLine, NOW)).toBe(
      'D3 [decided] "store them in the new shed instead, the long one leaks" — Feb 20'
    );
  });
});

describe("renderDirectionLine", () => {
  const SIXTY_WORDS = Array.from({ length: 60 }, (_, i) => `word${i}`).join(" ");

  test("at most 160 characters, cut at a word, never reworded", () => {
    const quote = SIXTY_WORDS;
    const shown = renderDirectionLine(
      {
        id: "D12",
        title: "A long one",
        quotes: [quote],
        date: "2026-12-20",
        state: "wish",
        carriedBy: "nobody",
      },
      NOW
    );
    expect(shown.length).toBeLessThanOrEqual(160);
    expect(shown.startsWith('D12 [wish] "word0 word1 ')).toBe(true);
    expect(shown.endsWith(' …" — Dec 20 · nobody carries it')).toBe(true);
    const cut = shown.slice('D12 [wish] "'.length, shown.indexOf(' …"'));
    expect(quote.startsWith(cut)).toBe(true);
    expect(quote[cut.length]).toBe(" ");
  });

  test("a long state and a long carrier give way before a word of the quote is cut", () => {
    const quote =
      "paint every boat before it goes into the water, no exceptions for the small ones";
    const shown = renderDirectionLine(
      {
        id: "D4",
        title: "Paint",
        quotes: [quote],
        date: "2026-03-02",
        state: LONG_STATE,
        carriedBy: LONG_CARRIER,
      },
      NOW
    );
    expect(shown.length).toBeLessThanOrEqual(160);
    // The words are whole: the state and the carrier were shortened in their place, and each
    // cut is marked.
    expect(shown).toBe(
      'D4 [decided for the small boats, still …] "paint every boat before it goes into the ' +
        'water, no exceptions for the small ones" — Mar 2 · carried by the harbour …'
    );
  });

  test("words that still do not fit are cut at a word and marked, with the rest at its shortest", () => {
    const shown = renderDirectionLine(
      {
        id: "D4",
        title: "Paint",
        quotes: [SIXTY_WORDS],
        date: "2025-03-02",
        state: LONG_STATE,
        carriedBy: LONG_CARRIER,
      },
      NOW
    );
    expect(shown.length).toBeLessThanOrEqual(160);
    const head = 'D4 [decided for …] "';
    expect(shown.startsWith(`${head}word0 word1 `)).toBe(true);
    expect(shown.endsWith(' …" — Mar 2, 2025 · carried by the harbour …')).toBe(true);
    const cut = shown.slice(head.length, shown.indexOf(' …"'));
    expect(SIXTY_WORDS.startsWith(cut)).toBe(true);
    expect(SIXTY_WORDS[cut.length]).toBe(" ");
    // The words keep most of the line.
    expect(cut.length).toBeGreaterThan(80);
  });

  test("no line is longer than 160 characters, whatever its parts hold", () => {
    const text = (words: number) => Array.from({ length: words }, (_, i) => `part${i}`).join(" ");
    const sizes = [0, 1, 3, 9, 30, 90];
    const tooLong: string[] = [];
    for (const id of ["D1", "D123456789012345678901234567890"]) {
      for (const state of sizes) {
        for (const carrier of [...sizes.map(text), "nobody"]) {
          for (const quote of sizes) {
            for (const date of [undefined, "2025-11-30"]) {
              const shown = renderDirectionLine(
                {
                  id,
                  title: text(40),
                  quotes: quote > 0 ? [text(quote)] : [],
                  ...(date ? { date } : {}),
                  ...(state > 0 ? { state: text(state) } : {}),
                  ...(carrier ? { carriedBy: carrier } : {}),
                },
                NOW
              );
              if (shown.length > 160) tooLong.push(shown);
              // A line with words to show never shows an empty quote.
              if (quote > 0 && id === "D1" && !shown.includes('"part0')) tooLong.push(shown);
            }
          }
        }
      }
    }
    expect(tooLong).toEqual([]);
  });

  test("a day of another year is printed with its year, and so is any day without a clock", () => {
    const line = { id: "D1", title: "Paint", quotes: [], date: "2025-12-20" };
    expect(renderDirectionLine(line, NOW)).toBe("D1 Paint — Dec 20, 2025");
    expect(renderDirectionLine({ ...line, date: "2026-12-20" }, NOW)).toBe("D1 Paint — Dec 20");
    // Without a clock the year cannot be known to be this one, so it is printed.
    expect(renderDirectionLine({ ...line, date: "2026-12-20" })).toBe("D1 Paint — Dec 20, 2026");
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

  test('a carrier that reads "nobody" with a note after it keeps its place and its wording', () => {
    const lines = fourteen().map((line) => {
      if (line.id === "D3") return { ...line, carriedBy: "nobody (since Mar 9" };
      if (line.id === "D9") return { ...line, carriedBy: "Nobody yet" };
      return line;
    });
    const picked = pickDirectionLines(lines, { ...plain, tags: [], ancestorTags: [] });
    expect(ids(picked)).toEqual(["D3", "D9", "D14", "D13", "D12"]);
    expect(picked.shown.slice(0, 2).map((line) => renderDirectionLine(line, NOW))).toEqual([
      'D3 [decided] "light the pier from dusk" — Apr 3 · nobody carries it',
      'D9 [decided] "post tide tables beside the gate" — Apr 9 · nobody carries it',
    ]);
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
    const result = await directionLinesFor(
      "mt#101",
      {
        taskService: new FakeTaskService({ initialTasks: [umbrella, child] }),
        graph: graphOf({ "mt#101": ["mt#100"] }),
      },
      { now: NOW }
    );
    // D2 first: nobody carries it.
    expect(result).toEqual({ home: "mt#100", lines: NOBODY_FIRST, more: 0 });
  });

  test("the task that holds the list is its own home", async () => {
    const result = await directionLinesFor(
      "mt#100",
      { taskService: new FakeTaskService({ initialTasks: [umbrella] }), graph: graphOf({}) },
      { now: NOW }
    );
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
    const after = await directionLinesFor(
      "mt#200",
      { taskService: tagged, graph: graphOf({}) },
      { now: NOW }
    );
    expect(after).toEqual({ home: "mt#100", lines: NOBODY_FIRST, more: 0 });
  });

  test("a clock of another year prints the year, and so does no clock at all", async () => {
    const deps = {
      taskService: new FakeTaskService({ initialTasks: [umbrella, child] }),
      graph: graphOf({ "mt#101": ["mt#100"] }),
    };
    const nextYear = await directionLinesFor("mt#101", deps, {
      now: new Date("2027-02-01T12:00:00Z"),
    });
    expect(nextYear.lines.map((line) => line.includes("Mar 4, 2026"))).toEqual([true, false]);
    expect(nextYear.lines.map((line) => line.includes("Mar 2, 2026"))).toEqual([false, true]);
    const noClock = await directionLinesFor("mt#101", deps);
    expect(noClock.lines).toEqual(nextYear.lines);
  });

  test("a nearest list that cannot be read is named, and no list further up is shown for it", async () => {
    // The parent holds a list in a shape the reader does not know; the umbrella above it
    // holds one that reads well. The child must not be told that the umbrella's list is its own.
    const parent: Task = {
      id: "mt#150",
      title: "Dinghies",
      status: "IN-PROGRESS",
      spec: [LIST_HEADING, "", '- "paint the dinghies before the big boats"'].join("\n"),
    };
    const result = await directionLinesFor(
      "mt#101",
      {
        taskService: new FakeTaskService({ initialTasks: [umbrella, parent, child] }),
        graph: graphOf({ "mt#101": ["mt#150", "mt#100"] }),
      },
      { now: NOW }
    );
    expect(result.home).toBe("mt#150");
    expect(result.lines).toEqual([]);
    expect(result.more).toBe(0);
    expect(result.couldNotLook).toContain("mt#150 holds a direction list that could not be read");
  });

  test("a section that only points to another list is passed over for the list above it", async () => {
    const parent: Task = {
      id: "mt#150",
      title: "Dinghies",
      status: "IN-PROGRESS",
      spec: [LIST_HEADING, "", "Line 1 of the list kept in mt#100."].join("\n"),
    };
    const result = await directionLinesFor(
      "mt#101",
      {
        taskService: new FakeTaskService({ initialTasks: [umbrella, parent, child] }),
        graph: graphOf({ "mt#101": ["mt#150", "mt#100"] }),
      },
      { now: NOW }
    );
    expect(result).toEqual({ home: "mt#100", lines: NOBODY_FIRST, more: 0 });
  });

  test("a tagged home whose list cannot be read is named the same way", async () => {
    const unread: Task = {
      ...umbrella,
      spec: [LIST_HEADING, "", 'The harbour wants "a single ledger for all the moorings".'].join(
        "\n"
      ),
    };
    const result = await directionLinesFor("mt#200", {
      taskService: new FakeTaskService({
        initialTasks: [unread, { ...loner, tags: ["serves:mt#100#D2"] }],
      }),
      graph: graphOf({}),
    });
    expect(result.home).toBe("mt#100");
    expect(result.lines).toEqual([]);
    expect(result.couldNotLook).toContain("mt#100 holds a direction list that could not be read");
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
