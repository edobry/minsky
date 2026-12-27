/** The note a chat keeps for its compactions. Every message here is made up. */
import { describe, expect, test } from "bun:test";

import {
  LONG_SECTION,
  checkNote,
  compactLine,
  compactNoteEntry,
  findCompactNote,
  holdsChatLine,
  mainGoalOf,
  messageTime,
  moveOldRunning,
  noteSection,
  noteState,
  openedBy,
  runningLogPath,
  typedMessages,
  withTypedMessages,
} from "./compact-note";

const STATE = "/state";
const CHAT = "chat-1";
const ENTRY = "/state/compact-notes/chat-1.md";
const ELSEWHERE = "/notes/my shed.md";
const GOAL = "Goal and current priority";
const TYPED = "Typed by the person";
const PAINT = "Paint the shed green, that is the main thing.";
const LONG_AGO = "2026-12-01T09:00:00.000Z";

const line = (at: string, text: string, more: Record<string, unknown> = {}) =>
  JSON.stringify({
    type: "user",
    uuid: `${at}${text}`,
    timestamp: at,
    origin: { kind: "human" },
    message: { role: "user", content: text },
    ...more,
  });
const agentLine = JSON.stringify({ type: "assistant", to: "user", message: { content: "Hm." } });
const TRANSCRIPT = [
  line(LONG_AGO, PAINT),
  agentLine,
  line("2026-12-01T09:05:00.000Z", "Sell it.", { origin: { kind: "peer" }, isMeta: true }),
  line("2026-12-01T09:10:00.000Z", "<!-- reply 1 -->\n> Delete the 14 old plans?\n\nYes, those 14"),
  '{"type":"user","mess',
].join("\n");
const MESSAGES = typedMessages(CHAT, TRANSCRIPT);
const [SAID_FIRST, SAID_LAST] = MESSAGES.map((message) => messageTime(message.at));

test.each([
  ["", false],
  ["\n\n", false],
  ['{"type":"user","mess', false],
  ["not a chat\nat all\n", false],
  ['half a line\n{"type":"user"}\n', true],
  ['{"type":"user"}', true],
])("whether %j holds a line of a chat: %p", (text, holds) => {
  expect(holdsChatLine(text)).toBe(holds);
});

describe("where the note is", () => {
  const find = (files: Record<string, string>) =>
    findCompactNote(CHAT, {
      stateDir: STATE,
      read: (path) => {
        if (files[path] === undefined) throw Object.assign(new Error("gone"), { code: "ENOENT" });
        return files[path];
      },
    });

  test("a chat without a file has no note", () => {
    expect(find({})).toEqual({ kind: "none", path: ENTRY });
  });

  test("the file named after the chat is the note", () => {
    expect(find({ [ENTRY]: "# Shed\n" })).toEqual({ kind: "note", path: ENTRY, text: "# Shed\n" });
  });

  test("a file that holds only a path points to the note the chat keeps elsewhere", () => {
    const files = { [ENTRY]: `${ELSEWHERE}\n`, [ELSEWHERE]: "# Shed\n" };

    expect(find(files)).toEqual({ kind: "note", path: ELSEWHERE, text: "# Shed\n" });
  });

  test("a note that cannot be read is named, not passed over", () => {
    expect(find({ [ENTRY]: "/notes/gone.md" })).toEqual({
      kind: "unreadable",
      path: "/notes/gone.md",
      reason: "gone",
    });
  });

  test("an id that is no plain name is refused", () => {
    expect(() => compactNoteEntry("../other", STATE)).toThrow("no chat id");
  });
});

describe("what the person typed", () => {
  test("a model switch leaves only the person's sentence in the note", () => {
    const command = "<command-name>/model</command-name>\n<command-args>example</command-args>";
    const transcript = [line(LONG_AGO, command), line(LONG_AGO, PAINT)].join("\n");

    expect(typedMessages(CHAT, transcript).map((message) => message.text)).toEqual([PAINT]);
  });

  test("holds the person's messages only, also while the last line is still being written", () => {
    expect(MESSAGES.map((message) => message.own ?? message.text)).toEqual([
      PAINT,
      "Yes, those 14",
    ]);
  });

  test("a new note opens with the goal, and holds each message with its time", () => {
    const { text, added } = withTypedMessages(null, CHAT, MESSAGES);

    expect(text.match(/^## .*/m)?.[0]).toBe("## Goal and current priority");
    expect(text).toContain(`- ${SAID_FIRST} | typed | ${PAINT}\n`);
    expect(added).toHaveLength(2);
  });

  test("an existing note keeps every word the agent wrote and gets only what is new", () => {
    const first = withTypedMessages(null, CHAT, MESSAGES.slice(0, 1)).text;
    const edited = first.replace("## Learned\n", "## Learned\n\n- Two coats are needed.\n");

    const { text, added } = withTypedMessages(edited, CHAT, MESSAGES);

    expect(added.map((message) => message.at)).toEqual(["2026-12-01T09:10:00.000Z"]);
    expect(text).toContain("- Two coats are needed.");
    expect(text.split(PAINT)).toHaveLength(2);
    expect(withTypedMessages(text, CHAT, MESSAGES)).toMatchObject({ text, added: [] });
  });

  test("a note of the chat's own gets the missing sections, the goal at the top", () => {
    const own = "# Shed\n\nStarted in May.\n\n## Limits\n\n- No red.\n";

    const { text } = withTypedMessages(own, CHAT, MESSAGES);

    expect(text.indexOf("## Goal")).toBeLessThan(text.indexOf("## Limits"));
    expect(text.match(/^## Limits/gm)).toHaveLength(1);
    expect(noteSection(text, "Limits")).toBe("- No red.");
    expect(noteSection(text, "Timers")).toBe("");
  });

  test("two chats that keep one note never delete each other's messages", () => {
    const others = typedMessages("chat-2", line("2026-12-01T08:00:00.000Z", "Water at night."));
    const first = withTypedMessages(null, "chat-2", others).text;

    const both = withTypedMessages(first, CHAT, MESSAGES);
    const again = withTypedMessages(both.text, "chat-2", others);

    expect(both.added).toHaveLength(2);
    expect(both.text).toContain("Water at night.");
    expect(both.text.match(/^## Typed by/gm)).toHaveLength(1);
    expect(again).toMatchObject({ text: both.text, added: [] });
  });

  test("a heading inside a message does not become a section of the note", () => {
    const message = typedMessages(CHAT, line(LONG_AGO, "Plan:\n## Limits\nNo red."));

    const { text } = withTypedMessages(null, CHAT, message);

    expect(text).toContain("Plan:\n  ## Limits\n  No red.\n");
    expect(noteSection(text, "Limits")).toBe("");
  });

  test("an oversized message says what is missing and how to read it", () => {
    const log = typedMessages(CHAT, line(LONG_AGO, "x".repeat(5000)));

    const { text } = withTypedMessages(null, CHAT, log);

    expect(text).toContain(`[1000 more characters: --since "${messageTime(LONG_AGO)}"]`);
  });

  test("without any message the note says so with the date, until there is one", () => {
    const none = withTypedMessages(null, CHAT, [], new Date(LONG_AGO)).text;

    const later = withTypedMessages(none, CHAT, MESSAGES);

    expect(noteSection(none, TYPED)).toBe(`None found, last looked ${messageTime(LONG_AGO)}.`);
    expect(later.added).toHaveLength(2);
    expect(later.text).toContain(PAINT);
    expect(later.text).not.toContain("None found");
  });

  test("messages already in the note stay when the chat's file no longer holds them", () => {
    const { text } = withTypedMessages(null, CHAT, MESSAGES);
    const next = typedMessages(CHAT, line("2026-12-01T09:20:00.000Z", "Now the door."));

    const none = withTypedMessages(text, CHAT, []);
    const later = withTypedMessages(text, CHAT, [...MESSAGES.slice(1), ...next]);

    expect(none).toMatchObject({ text, added: [], onlyInNote: 2 });
    expect(later).toMatchObject({ added: next, onlyInNote: 1 });
    expect(later.text.match(/^- \d{4}.*/gm)).toHaveLength(3);
    expect(later.text.indexOf(PAINT)).toBeLessThan(later.text.indexOf("Now the door."));
    expect(withTypedMessages(later.text, CHAT, next).text).toBe(later.text);
  });

  test("a long or multi-line message that only the note holds is not changed by later runs", () => {
    const long = typedMessages(CHAT, line(LONG_AGO, `Plan:\n\n- one\n## Two\n${"x".repeat(5000)}`));
    const { text } = withTypedMessages(null, CHAT, long);

    const again = withTypedMessages(text, CHAT, []);

    expect(again.text).toBe(text);
    expect(again.messages[0]?.text).toStartWith("Plan:\n\n- one\n## Two\nxxx");
  });

  test("the words of a message that only the note holds count, the agent's question does not", () => {
    const card = {
      toolUseResult: { answers: { "Sell the old plans?": "Yes, sell them" } },
      message: { role: "user", content: [] },
    };
    const answer = typedMessages(CHAT, line(LONG_AGO, "", card));
    const { text } = withTypedMessages(null, CHAT, [...MESSAGES, ...answer]);
    const { messages } = withTypedMessages(text, CHAT, []);
    // Updating test expectation: the goal section now opens with the marked line
    // `Main goal: "..."`. A bare quote is refused before its words are looked at.
    const problems = (goal: string) =>
      checkNote(
        text.replace(`## ${GOAL}\n`, () => `## ${GOAL}\n\nMain goal: "${goal}"\n`),
        messages
      ).problems;
    const refused = expect.stringContaining("the person did not type");

    expect(messages).toHaveLength(3);
    for (const typed of [PAINT, "Yes, those 14", "Yes, sell them"]) {
      expect(problems(typed)).not.toContainEqual(refused);
    }
    for (const asked of ["Delete the 14 old plans?", "Sell the old plans?"]) {
      expect(problems(asked)).toContainEqual(refused);
    }
  });
});

describe("which chat opened this one", () => {
  const launch = (via: string) =>
    JSON.stringify({
      type: "derived-from",
      sessions: [{ type: "claude_code_session", id: "chat-0", via }],
    });
  const brief = line(LONG_AGO, "Look after the garden.", { origin: null, promptSource: "sdk" });
  const from = (origin: Record<string, unknown>) =>
    line(LONG_AGO, "Look after the garden.", { origin: { kind: "peer", ...origin }, isMeta: true });
  const summary = line(LONG_AGO, "So far: a garden.", { origin: null, isCompactSummary: true });

  test("a chat another one started names that one's id", () => {
    expect(openedBy([launch("launch"), brief].join("\n"))).toBe("another chat: chat-0");
  });

  test("a first message sent through the app's connector says that the sender is not recorded", () => {
    const sent = line(LONG_AGO, "Look after it.", { fromConnector: true, textNotTyped: true });

    expect(openedBy(sent)).toBe("another chat, sender not recorded");
  });

  test("a first message from another chat names the sender, also after a summary", () => {
    const garden = from({ from: "local_1", name: "Garden" });

    const named = "another chat: Garden (local_1)";
    expect(openedBy([garden, line(LONG_AGO, PAINT)].join("\n"))).toBe(named);
    expect(openedBy([summary, garden].join("\n"))).toBe(named);
  });

  test.each([
    ["the person", TRANSCRIPT],
    ["a chat that was only cleared", [launch("clear"), brief].join("\n")],
    ["a worker's report", from({ from: "a1", name: "implementer", senderTaskId: "a1" })],
  ])("nobody is named for %s", (_, transcript) => {
    expect(openedBy(transcript)).toBeNull();
  });
});

/** A note with every section filled in. `changes` replace the text of single sections. */
const filled = (changes: Record<string, string> = {}) => {
  const bodies: Record<string, string> = {
    // Updating test expectation: the goal section opens with the marked line
    // `Main goal: "..."`, where it held a bare quote before.
    [GOAL]: `Main goal: "${PAINT}"\nFirst the door.`,
    "Role and owners": "This chat paints.",
    Limits: "- No red paint.",
    Directions: `- ${SAID_FIRST}: My reading: no other colour.\n- via Garden: "Water at night."`,
    Approvals: `- ${SAID_LAST}: "yes those 14", to: "Delete the 14 old plans?"`,
    "Open requests": `- ${SAID_FIRST}: the door is not painted yet, worker a1 has it`,
    "Promised to other chats": "- Garden: the ladder back by noon",
    "Waiting for the person": "None.",
    Running: "- Worker a1: sands the door",
    Timers: "- 18:00: close the shed",
    Learned: "None.",
    Next: "1. Paint the door.",
    ...changes,
  };
  return Object.entries(bodies).reduce(
    (text, [title, body]) => text.replace(`## ${title}\n`, () => `## ${title}\n\n${body}\n`),
    withTypedMessages(null, CHAT, MESSAGES).text
  );
};

describe("the check before the command is handed over", () => {
  const problems = (changes: Record<string, string>) =>
    checkNote(filled(changes), MESSAGES).problems.join("\n");

  test("a complete note passes and is counted", () => {
    expect(checkNote(filled(), MESSAGES)).toEqual({
      problems: [],
      goal: PAINT,
      goalLine: `Main goal: "${PAINT}"`,
      counts: {
        directions: 2,
        relayed: 1,
        approvals: 1,
        requests: 1,
        promises: 1,
        waiting: 0,
        running: 1,
        timers: 1,
      },
    });
  });

  test("a section left empty is named", () => {
    expect(problems({ Timers: "", Limits: "" })).toContain("Limits, Timers");
  });

  test("the goal has to be in the person's words", () => {
    expect(problems({ [GOAL]: "Paint things." })).toContain("Goal");
    // Updating test expectation: a quote counts as the goal only on the marked line.
    expect(problems({ [GOAL]: 'Main goal: "Sell it."' })).toContain('did not type "Sell it."');
  });

  test("the goal section opens with the marked line, and a quote found elsewhere is named", () => {
    const bare = problems({ [GOAL]: `"${PAINT}"\nFirst the door.` });
    const late = problems({ [GOAL]: `First the door.\nMain goal: "${PAINT}"` });

    expect(bare).toContain(`must open with the line: Main goal: "the person's own words"`);
    expect(bare).toContain(`Found there instead: "${PAINT}"`);
    expect(late).toContain("must open with the line");
    expect(mainGoalOf(filled())).toEqual({
      line: `Main goal: "${PAINT}"`,
      words: PAINT,
      relayed: false,
    });
    expect(mainGoalOf(filled({ [GOAL]: 'Main goal: via Garden: "Sell it."' }))).toMatchObject({
      words: "Sell it.",
      relayed: true,
    });
  });

  test("an approval the person never gave at that time is refused", () => {
    const at = (time: string | undefined, quote: string) =>
      problems({ Approvals: `- ${time}: "${quote}"` });

    expect(at(SAID_LAST, "Yes, sell it")).toContain("Yes, sell it");
    expect(at(SAID_FIRST, "Yes, those 14")).toContain(`typed at ${SAID_LAST}`);
    // The agent's own question, which the person only replied to.
    expect(at(SAID_LAST, "Delete the 14 old plans?")).toContain("Delete the 14");
  });

  test("an approval from elsewhere passes when it names the place", () => {
    expect(problems({ Approvals: '- via ask#12: "Yes, sell it"' })).toBe("");
  });

  test("the word via elsewhere in the text does not switch a check off", () => {
    const sell = `- ${SAID_LAST}: "Yes, sell it", to: "send the offer via email: now"`;

    expect(problems({ Approvals: sell })).toContain("Yes, sell it");
    // Updating test expectations: both goals stand on the marked line `Main goal: ...` now.
    expect(
      problems({ [GOAL]: 'Main goal: "Sell it."\nFirst the offer, via Garden: "now".' })
    ).toContain("Goal");
    expect(problems({ Directions: "- Send it via CI: always" })).toContain("via CI");
    expect(problems({ [GOAL]: 'Main goal: via Garden: "Sell it."' })).toBe("");
  });

  test("an open request needs the time of a message, or the chat it came through", () => {
    expect(problems({ "Open requests": "- Paint the gate." })).toContain("Paint the gate");
    expect(problems({ "Open requests": "- via Garden: paint the gate" })).toBe("");
  });

  test("a direction needs the time of a message, or the chat it came through", () => {
    expect(problems({ Directions: "- The person likes green." })).toContain("likes green");
  });
});

test("the line to paste is one short line that names the script and the skill's file", () => {
  const checkout = "/home/someone/projects/garden";

  const line = compactLine(checkout);

  expect(line).toStartWith("/compact ");
  expect(line).not.toContain("\n");
  expect(line.length).toBeLessThan(600);
  expect(line).toContain(`bun ${checkout}/scripts/compact-note.ts `);
  expect(line).toContain(`${checkout}/.claude/skills/smart-compact/SKILL.md`);
});

test("the line to paste quotes the paths of a checkout with a space in its path", () => {
  const line = compactLine("/home/my projects/garden");

  // Updating test expectation: the line names the `state` command, where it said to
  // read the whole note before.
  expect(line).toContain('run: bun "/home/my projects/garden/scripts/compact-note.ts" state - ');
  expect(line).not.toContain("whole note");
  expect(line).toEndWith('in "/home/my projects/garden/.claude/skills/smart-compact/SKILL.md"');
});

describe("a list of what runs that became a journal", () => {
  const LOG = runningLogPath(ENTRY);
  const WHEN = new Date(LONG_AGO);
  const entry = (n: number, size = 400) => `- ${String(n).padStart(3, "0")} ${"x".repeat(size)}\n`;
  const journal = (count: number, from = 0) =>
    Array.from({ length: count }, (_, n) => entry(from + n)).join("");
  const withRunning = (body: string) => filled({ Running: body.trimEnd() });
  const running = (note: string) => noteSection(note, "Running");
  /** The entries a text holds, in order. */
  const entriesOf = (text: string) => text.split("\n").filter((line) => /^- \d{3} /.test(line));
  const numbers = (text: string) => entriesOf(text).map((line) => Number(line.slice(2, 5)));

  test("the log stands beside the note", () => {
    expect(LOG).toBe("/state/compact-notes/chat-1.log.md");
  });

  test("a list of what runs stays as it is", () => {
    const note = withRunning(journal(3));

    expect(moveOldRunning(note, LOG, WHEN)).toEqual({ text: note, log: "", count: 0 });
  });

  test("a long one keeps the entries at its start and end, and the log gets the rest", () => {
    const all = journal(920);
    const note = withRunning(all);

    const move = moveOldRunning(note, LOG, WHEN);
    const [head = "", tail = ""] = running(move.text).split(/^- Moved to .*$/m);

    expect(all.length).toBeGreaterThan(370_000);
    expect(numbers(head)[0]).toBe(0);
    expect(numbers(tail).at(-1)).toBe(919);
    expect(entriesOf(head).length).toBeGreaterThan(1);
    expect(entriesOf(tail).length).toBeGreaterThan(1);
    expect(head.length + tail.length).toBeLessThanOrEqual(LONG_SECTION);
    expect([...entriesOf(head), ...entriesOf(move.log), ...entriesOf(tail)]).toEqual(
      entriesOf(all)
    );
    expect(move.count).toBe(entriesOf(move.log).length);
    expect(running(move.text)).toContain(
      `- Moved to ${LOG}: ${move.count} entries that stood here.`
    );
    expect(running(move.text)).toContain("A worker that still runs may be among them");
    expect(move.log).toStartWith(`## Moved from "Running" on ${messageTime(LONG_AGO)}\n`);
  });

  test("everything else in the note stays as it is, and a second run moves nothing", () => {
    const note = withRunning(journal(40));
    const withoutRunning = (text: string) => text.replace(/^## Running\n[\s\S]*?(?=^## )/m, "");

    const move = moveOldRunning(note, LOG, WHEN);

    expect(move.count).toBeGreaterThan(0);
    expect(withoutRunning(move.text)).toBe(withoutRunning(note));
    expect(moveOldRunning(move.text, LOG, WHEN)).toEqual({ text: move.text, log: "", count: 0 });
  });

  test("a later run adds to the count of the entries moved before", () => {
    const first = moveOldRunning(withRunning(journal(40)), LOG, WHEN);
    const grown = first.text.replace("## Running\n\n", () => `## Running\n\n${journal(20, 100)}`);

    const second = moveOldRunning(grown, LOG, WHEN);

    expect(second.count).toBeGreaterThan(0);
    expect(running(second.text)).toContain(
      `: ${first.count + second.count} entries that stood here.`
    );
    expect(running(second.text).match(/^- Moved to /gm)).toHaveLength(1);
  });

  test("what a chat wrote under the entry that says where the rest went stays under it", () => {
    const first = moveOldRunning(withRunning(journal(40)), LOG, WHEN);
    const under = "  - worker a9 is among them and still runs\nLooked there at noon.\n";
    const noted = first.text.replace(/^- Moved to .*\n/m, (entry) => `${entry}${under}`);
    const grown = noted.replace("## Running\n\n", () => `## Running\n\n${journal(20, 100)}`);

    const second = moveOldRunning(grown, LOG, WHEN);

    expect(second.count).toBeGreaterThan(0);
    expect(running(second.text)).toMatch(
      /^- Moved to .*again\.\n {2}- worker a9 is among them and still runs\nLooked there at noon\.\n- \d{3} /m
    );
    expect(second.log).not.toContain("worker a9");
  });

  test("what a chat wrote on the line of that entry stays as well", () => {
    const first = moveOldRunning(withRunning(journal(40)), LOG, WHEN);
    const noted = first.text.replace(/^(- Moved to .*)\n/m, "$1 None of them runs.\n");
    const grown = noted.replace("## Running\n\n", () => `## Running\n\n${journal(20, 100)}`);

    const second = moveOldRunning(grown, LOG, WHEN);

    expect(running(second.text)).toMatch(/^- Moved to .*again\.\n {2}None of them runs\.\n/m);
    expect(running(second.text).match(/^- Moved to /gm)).toHaveLength(1);
  });

  test("the blank line before the next section stays when that entry stands last", () => {
    const first = moveOldRunning(withRunning(journal(40)), LOG, WHEN);
    const [marker = ""] = /^- Moved to .*\n/m.exec(first.text) ?? [];
    const atTheEnd = first.text
      .replace(marker, "")
      .replace(/\n\n## Timers/, () => `\n${marker.trimEnd()}\n\n## Timers`)
      .replace("## Running\n\n", () => `## Running\n\n${journal(20, 100)}`);

    const second = moveOldRunning(atTheEnd, LOG, WHEN);

    // How the section ends: its last line, and the blank line before the next heading.
    const ending = (text: string) => /\n[^\n]*\n\n## Timers/.exec(text)?.[0] ?? "";
    expect(second.count).toBeGreaterThan(0);
    expect(ending(first.text)).not.toBe("");
    expect(ending(second.text)).toBe(ending(first.text));
    expect(running(second.text).match(/^- Moved to /gm)).toHaveLength(1);
  });

  test("of three entries with one over the limit, the first and the last stay", () => {
    const big = entry(2, LONG_SECTION + 1000);

    const inTheMiddle = moveOldRunning(withRunning(entry(1, 10) + big + entry(3, 10)), LOG, WHEN);
    const atTheStart = moveOldRunning(withRunning(big + entry(1, 10) + entry(3, 10)), LOG, WHEN);

    expect(numbers(running(inTheMiddle.text))).toEqual([1, 3]);
    expect(numbers(inTheMiddle.log)).toEqual([2]);
    expect(numbers(running(atTheStart.text))).toEqual([2, 3]);
    expect(numbers(atTheStart.log)).toEqual([1]);
  });

  test("text before the first entry stays, and an entry keeps the lines that belong to it", () => {
    const worker = "- 001 worker a1\n  - reports to chat-2\n  still sanding\n";

    const move = moveOldRunning(
      withRunning(`Checked at noon.\n\n${worker}${journal(40, 2)}`),
      LOG,
      WHEN
    );

    expect(move.count).toBeGreaterThan(0);
    expect(running(move.text)).toStartWith(`Checked at noon.\n\n${worker}`);
  });

  test("the entry that says where the rest went is not counted as running", () => {
    const move = moveOldRunning(withRunning(journal(40)), LOG, WHEN);

    expect(checkNote(move.text, MESSAGES).counts.running).toBe(
      entriesOf(running(move.text)).length
    );
  });
});

describe("the note's state, to read after a compaction", () => {
  const list = (word: string) =>
    Array.from({ length: 1500 }, (_, n) => `- ${word} ${n}.`).join("\n");

  test("prints the twelve sections, and of the four that grow only start and end", () => {
    const limits = list("limit");
    const note = filled({ Limits: limits, Next: list("step"), Learned: "- Two coats." });

    const { text } = noteState(note);

    expect(text.match(/^## .*/gm)).toHaveLength(12);
    expect(text).toContain(limits);
    expect(text).toContain("- step 0.\n");
    expect(text).toContain("- step 1499.");
    expect(text).not.toContain("- step 700.");
    expect(text).toMatch(/\[\d+ characters of "Next" left out here\]/);
    expect(text).toContain("- Two coats.");
    expect(text).not.toContain("| typed |");
  });

  test("names the sections it does not print, with their size", () => {
    const { unprinted } = noteState(`${filled()}\n## Log of May\n\n${"x".repeat(5000)}\n`);

    expect(unprinted.map(({ title }) => title)).toEqual([TYPED, "Log of May"]);
    expect(unprinted[1]?.size).toBeGreaterThan(5000);
  });

  test("an empty section is printed as empty", () => {
    expect(noteState(filled({ Timers: "" })).text).toContain("## Timers\n\n(empty)\n");
  });
});
