/** What a chat is shown after a compaction. Every note and message here is made up. */
import { describe, expect, test } from "bun:test";

import type { ChatMainGoal } from "../watch/chat-main-goal";

import {
  ALWAYS_SHOWN,
  TEXT_LIMIT,
  afterCompactionText,
  codexContactAfterCheck,
  sectionMarks,
  unchangedSince,
  type AfterCompactionInput,
} from "./after-compaction";
import {
  GOAL,
  messageTime,
  typedMessages,
  withTypedMessages,
  type CompactNote,
} from "./compact-note";

const CHAT = "chat-1";
const PATH = "/home/someone/.local/state/minsky/compact-notes/chat-1.md";
const COMMAND = "bun /home/someone/projects/garden/scripts/compact-note.ts";
const PAINT = "Paint the shed green, that is the main thing.";
const SHED = "Sell the shed.";
const WORKER_DONE = "Worker a1 is done.";
const EARLIER = "2026-12-01 10:00";
const NO_RED = "- No red paint, said at 09:00.";
const STEP =
  '3. Then go on with "Next" without asking, unless "Limits" or "Waiting for the person" says to stop or to wait.';

const at = (minute: number) => new Date(Date.UTC(2026, 11, 1, 9, minute)).toISOString();
const line = (minute: number, text: string, more: Record<string, unknown> = {}) =>
  JSON.stringify({
    type: "user",
    uuid: `u${minute}`,
    timestamp: at(minute),
    origin: { kind: "human" },
    message: { role: "user", content: text },
    ...more,
  });
const typed = (...lines: string[]) => typedMessages(CHAT, lines.join("\n"));
const SAVED = typed(line(0, PAINT), line(10, "And the door."));

const BODIES: Record<string, string> = {
  [GOAL]: `Main goal: "${PAINT}"\nFirst the door.`,
  "Role and owners": "This chat paints.",
  Limits: NO_RED,
  Directions: "- 09:00: no other colour.",
  Approvals: "None.",
  "Open requests": "- 09:10: the door is not painted yet.",
  "Promised to other chats": "None.",
  "Waiting for the person": "- Which brush?",
  Running: "- Worker a1: sands the door",
  Timers: "- 18:00: close the shed",
  Learned: "None.",
  Next: "1. Paint the door.",
};
const noteText = (changes: Record<string, string> = {}): string =>
  Object.entries({ ...BODIES, ...changes }).reduce(
    (text, [title, body]) => text.replace(`## ${title}\n`, () => `## ${title}\n\n${body}\n`),
    withTypedMessages(null, CHAT, SAVED).text
  );
const noteWith = (changes: Record<string, string> = {}): CompactNote => ({
  kind: "note",
  path: PATH,
  text: noteText(changes),
});

const shown = (changes: Partial<AfterCompactionInput> = {}) =>
  afterCompactionText({
    chatId: CHAT,
    note: noteWith(),
    typed: SAVED,
    mainGoal: { kind: "none" },
    unchanged: { goal: null, limits: null },
    noteCommand: COMMAND,
    ...changes,
  });
const many = (word: string, count: number) =>
  Array.from({ length: count }, (_, n) => `- ${word} ${n}, as said.`).join("\n");
const bytesOf = (text: string) => Buffer.byteLength(text, "utf8");

describe("Codex advice within the opening", () => {
  test("requires a prior check with matching completion, even across unrelated turns", () => {
    const event = (type: string, turn_id: string, turn_trigger?: string) =>
      JSON.stringify({
        type: "event_msg",
        payload: { type, turn_id, turn_attribution: { turn_trigger } },
      });
    const started = "task_started";
    const complete = "task_complete";
    const check = event(started, "a", "automation_heartbeat_scheduled");
    const finished = event(complete, "a");
    const contact = event(started, "c", "app_tool_send_message");
    const read = (...rows: string[]) => codexContactAfterCheck([...rows, contact].join("\n"));

    expect(read()).toBe(false);
    expect(read(check)).toBe(false);
    expect(read(check, event(complete, "b"))).toBe(false);
    expect(read(check, finished, event(started, "b", "queue"), event(complete, "b"))).toBe(true);
  });

  test("preserves the first steps, limits, and newer instructions within the byte ceiling", () => {
    const result = shown({
      contactAfterCheck: true,
      note: noteWith({ [GOAL]: "日".repeat(TEXT_LIMIT) }),
      typed: typed(line(20, SHED)),
    });

    const opening = result.text.slice(0, ALWAYS_SHOWN);
    expect(opening).toContain("A message started this turn");
    expect(opening).toContain(STEP);
    expect(result.text).toContain(NO_RED);
    expect(result.text).toContain(SHED);
    expect(bytesOf(result.text)).toBeLessThanOrEqual(TEXT_LIMIT);
  });
});

describe("a chat with a note", () => {
  test("is shown the note's path, its goal and its limits word for word", () => {
    const { text, kind, leftOut } = shown();

    expect(kind).toBe("note");
    expect(text).toContain(`Note: ${PATH}`);
    expect(text).toContain(`## Goal and current priority\nMain goal: "${PAINT}"\nFirst the door.`);
    expect(text).toContain(`## Limits\n${NO_RED}`);
    expect(leftOut).toEqual([]);
  });

  test("says that no model wrote it and that it permits nothing new", () => {
    expect(shown().text).toStartWith("After a compaction. A hook put this together");
    expect(shown().text).toContain("No model wrote it, and it permits nothing new.");
  });

  test("what to do first stands in the part that is shown in any case", () => {
    const { text } = shown({
      mainGoal: {
        kind: "task",
        id: "mt#1",
        title: "t".repeat(400),
        status: "IN-PROGRESS",
        lines: [],
        more: 0,
        also: ["mt#2"],
      },
      note: noteWith({ [GOAL]: `Main goal: "${"g".repeat(900)}"` }),
      unchanged: { goal: EARLIER, limits: EARLIER },
    });
    const steps = [
      `1. Run \`${COMMAND} state\` and read what it prints. Do not read the note's file whole.`,
      '2. Compare "Running" and "Timers" in it with what really runs, and set missing timers again.',
      STEP,
    ];

    for (const step of steps) expect(text).toContain(step);
    expect(text.indexOf(STEP) + STEP.length).toBeLessThan(ALWAYS_SHOWN);
  });

  test("a chat whose limits say that it is paused is not told to go on regardless", () => {
    const paused = "- Paused: no work until the person lifts it.";

    const { text } = shown({ note: noteWith({ Limits: paused }) });

    expect(text).toContain(paused);
    expect(text.split("\n").filter((row) => row.includes("go on with"))).toEqual([STEP]);
  });

  test("shows what the person typed since the note was last saved, newest first", () => {
    const later = typed(line(20, "Stop, use blue."), line(30, "And lock the shed."));

    const { text } = shown({ typed: [...SAVED, ...later] });
    const since = text.slice(text.indexOf("## Typed by the person since"));

    expect(since).toStartWith(
      "## Typed by the person since the note was last saved: 2 of 2, newest first\n"
    );
    expect(since.indexOf("And lock the shed.")).toBeLessThan(since.indexOf("Stop, use blue."));
    expect(since).toContain(`- ${messageTime(at(20))} | typed | Stop, use blue.`);
    expect(since).not.toContain("And the door.");
    expect(text.indexOf("## Typed by the person since")).toBeLessThan(text.indexOf("## Next"));
  });

  test("what another chat, a worker or a notice sent since then is not shown as the person's", () => {
    const fromPeer = line(21, SHED, { origin: { kind: "peer" }, isMeta: true });
    const fromWorker = line(22, WORKER_DONE, { origin: { kind: "task-notification" } });
    const later = typed(line(20, "Stop, use blue."), fromPeer, fromWorker, line(23, "Oil it."));

    const { text } = shown({ typed: [...SAVED, ...later] });

    expect(text).toContain("last saved: 2 of 2, newest first");
    expect(text).toContain("| typed | Oil it.");
    expect(text).not.toContain(SHED);
    expect(text).not.toContain(WORKER_DONE);
  });

  test("says so when nothing was typed since, and when the chat's file could not be read", () => {
    expect(shown().text).toContain("Typed by the person since the note was last saved: nothing.");
    expect(shown({ typed: { unread: "gone" } }).text).toContain(
      "What the person typed since the note was last saved could not be read: gone."
    );
  });

  test("says how many of the newer messages did not fit", () => {
    const later = Array.from({ length: 30 }, (_, n) => line(20 + n, `${n} ${"w".repeat(1000)}`));

    const { text, leftOut, bytes } = shown({ typed: [...SAVED, ...typed(...later)] });
    const [, fit = "0"] = /last saved: (\d+) of 30, newest first/.exec(text) ?? [];

    expect(Number(fit)).toBeGreaterThan(2);
    expect(text).toContain(`| 29 ${"w".repeat(1000)}`);
    expect(leftOut).toContain(`${30 - Number(fit)} older typed messages`);
    expect(text).toContain(`${30 - Number(fit)} older typed messages`);
    expect(bytes).toBeLessThanOrEqual(TEXT_LIMIT);
  });

  test("a long message is cut, and says how to print it whole", () => {
    const long = typed(line(20, "y".repeat(5000)));

    const { text } = shown({ typed: [...SAVED, ...long] });

    expect(text).toContain(
      `${"y".repeat(1500)} [3500 more characters: ${COMMAND} --since "${messageTime(at(20))}"]`
    );
  });

  test("the other sections follow in order, each whole or named as left out", () => {
    const directions = many("direction", 400);

    const { text, leftOut } = shown({ note: noteWith({ Directions: directions }) });
    const order = ["## Waiting for the person", "## Next", "## Open requests"].map((heading) =>
      text.indexOf(heading)
    );

    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(order[0]).toBeGreaterThan(0);
    expect(text).toContain("## Open requests\n- 09:10: the door is not painted yet.");
    expect(text).not.toContain("- direction 0, as said.");
    expect(leftOut).toEqual([`"Directions" (${directions.length} characters)`]);
    expect(text).toContain(
      `Not shown for lack of room: "Directions" (${directions.length} characters). Step 1 prints the note's sections and the typed messages.`
    );
  });

  test("sections that say nothing are named in one line", () => {
    expect(shown({ note: noteWith({ Approvals: "", Directions: "" }) }).text).toContain(
      "Empty in the note: Approvals, Directions."
    );
  });

  test("a note of 200 KB stays within the limit and still holds the limits whole", () => {
    const limits = many("limit", 150);
    const sections = {
      Limits: limits,
      Running: many("ran", 8000),
      Next: many("step", 1200),
      Directions: many("direction", 800),
    };

    const { text, bytes, leftOut } = shown({ note: noteWith(sections) });

    expect(noteText(sections).length).toBeGreaterThan(200_000);
    expect(bytes).toBe(bytesOf(text));
    expect(bytes).toBeLessThanOrEqual(TEXT_LIMIT);
    expect(text).toContain(`## Limits\n${limits}`);
    expect(leftOut.join(" ")).toContain('"Next"');
  });

  test("text that is not ASCII is counted by its bytes", () => {
    const { text, bytes } = shown({
      note: noteWith({ Limits: "- Keine Änderung ohne Rückfrage.", Next: "ä".repeat(6000) }),
    });

    expect(text).toContain("- Keine Änderung ohne Rückfrage.");
    expect(bytes).toBeLessThanOrEqual(TEXT_LIMIT);
  });

  test("limits that cannot fit are named in the opening, and never shown in part", () => {
    const limits = many("limit", 600);

    const { text, leftOut, bytes } = shown({ note: noteWith({ Limits: limits }) });
    const said = `"Limits" does not fit here (${limits.length} characters)`;

    expect(text.indexOf(said)).toBeGreaterThan(0);
    expect(text.indexOf(said)).toBeLessThan(ALWAYS_SHOWN);
    expect(text).not.toContain("- limit 0, as said.");
    expect(text).not.toContain("- limit 599, as said.");
    expect(leftOut).toContain(`"Limits" (${limits.length} characters)`);
    expect(bytes).toBeLessThanOrEqual(TEXT_LIMIT);
  });

  test("a goal that is too long keeps its start, and says that it was cut", () => {
    const goal = `Main goal: "${PAINT}"\n${many("priority", 600)}`;

    const { text, leftOut, bytes } = shown({
      note: noteWith({ [GOAL]: goal }),
    });

    expect(text).toContain(
      `## Goal and current priority\nMain goal: "${PAINT}"\n- priority 0, as said.`
    );
    expect(text).not.toContain("- priority 599, as said.");
    expect(leftOut).toContain(`the end of "Goal and current priority" (${goal.length} characters)`);
    expect(bytes).toBeLessThanOrEqual(TEXT_LIMIT);
  });

  test("a note without the marked goal line says what to write", () => {
    const { text } = shown({ note: noteWith({ [GOAL]: `"${PAINT}"` }) });

    expect(text).toContain("Main goal: not marked in the note.");
    expect(text).toContain(`## Goal and current priority\n"${PAINT}"`);
  });
});

describe("the main goal set for the chat", () => {
  const task: ChatMainGoal = {
    kind: "task",
    id: "mt#1",
    title: "Paint the shed",
    status: "IN-PROGRESS",
    lines: ['D1 2026-12-01: "green, not red"', 'D2 2026-12-01: "the door too"'],
    more: 3,
  };

  test("is named with the lines of its direction", () => {
    const { text } = shown({ mainGoal: task });

    expect(text).toContain('Main goal set for this chat: mt#1 "Paint the shed" (IN-PROGRESS).');
    expect(text).toContain(
      `## Direction of mt#1, in the person's words\n${task.lines.join("\n")}\n3 more lines are in the Direction section of that task.`
    );
  });

  test("says that the two goals may differ when the note's goal does not name the task", () => {
    const differ =
      '"Goal and current priority" in the note does not name mt#1: the two goals may differ.';
    const named = noteWith({ [GOAL]: `Main goal: "${PAINT}"\nThis is mt#1.` });

    expect(shown({ mainGoal: task }).text).toContain(differ);
    expect(shown({ mainGoal: task, note: named }).text).not.toContain("may differ");
  });

  test("a task named only elsewhere in the note does not count as named", () => {
    const elsewhere = noteWith({ Running: "- Worker a1 on mt#1" });

    expect(shown({ mainGoal: task, note: elsewhere }).text).toContain("may differ");
  });

  test("none, and not looked up, are told apart", () => {
    expect(shown().text).toContain("Main goal set for this chat (tasks main-goal set): none.");
    expect(
      shown({ mainGoal: { kind: "not-looked-up", reason: "no answer in the time it had" } }).text
    ).toContain("Main goal set for this chat: not looked up (no answer in the time it had).");
  });

  test("a direction that could not be read is said so", () => {
    const unread: ChatMainGoal = {
      ...task,
      lines: [],
      more: 0,
      couldNotLook: "no line could be read",
    };

    expect(shown({ mainGoal: unread }).text).toContain(
      "The direction of mt#1 could not be read: no line could be read."
    );
  });
});

const sent = line(5, SHED, { origin: { kind: "peer" }, isMeta: true });
const notice = line(6, WORKER_DONE, { origin: { kind: "task-notification" } });
const dictated = line(7, "And oil the hinges.", { origin: { kind: "human" } });

describe("a chat without a note", () => {
  const NONE: CompactNote = { kind: "none", path: PATH };

  test("is shown what the person typed, newest first, with the time", () => {
    const all = typed(line(0, PAINT), sent, notice, dictated);

    const { text, kind } = shown({ note: NONE, typed: all });

    expect(kind).toBe("no-note");
    expect(text).toContain("This chat keeps no note for compactions");
    expect(text).toContain("## Typed by the person in this chat: 2 of 2, newest first");
    expect(text.indexOf("And oil the hinges.")).toBeLessThan(text.indexOf(PAINT));
    expect(text).toContain(`- ${messageTime(at(0))} | typed | ${PAINT}`);
  });

  test("words of other chats, workers and notices are not shown as the person's", () => {
    const { text } = shown({ note: NONE, typed: typed(line(0, PAINT), sent, notice) });

    expect(text).not.toContain(SHED);
    expect(text).not.toContain(WORKER_DONE);
  });

  test("says how many messages are left out, and how to print them all", () => {
    const lines = Array.from({ length: 40 }, (_, n) => line(n, `${n} ${"w".repeat(900)}`));

    const { text, leftOut, bytes } = shown({ note: NONE, typed: typed(...lines) });
    const [, fit = "0"] = /in this chat: (\d+) of 40, newest first/.exec(text) ?? [];

    expect(Number(fit)).toBeGreaterThan(4);
    expect(leftOut).toEqual([`${40 - Number(fit)} older typed messages`]);
    expect(text).toContain(`To print all of them: ${COMMAND} --since "${messageTime(at(0))}"`);
    expect(bytes).toBeLessThanOrEqual(TEXT_LIMIT);
  });

  test("names the main goal set for the chat, and says that it permits nothing new", () => {
    const { text } = shown({
      note: NONE,
      mainGoal: { kind: "task", id: "mt#1", title: "Shed", status: "READY", lines: [], more: 0 },
    });

    expect(text).toContain('Main goal set for this chat: mt#1 "Shed" (READY).');
    expect(text).toContain("it permits nothing new");
    expect(text).not.toContain("may differ");
  });

  test("a chat in which the person typed nothing is told so", () => {
    expect(shown({ note: NONE, typed: [] }).text).toContain(
      "The person typed nothing in this chat."
    );
  });

  test("a chat's file that cannot be read is said so", () => {
    expect(shown({ note: NONE, typed: { unread: "no such file" } }).text).toContain(
      "What the person typed here could not be read: no such file."
    );
  });
});

test("a note that cannot be read is named as unreadable, and the typed messages are shown", () => {
  const note: CompactNote = { kind: "unreadable", path: "/notes/gone.md", reason: "gone" };

  const { text, kind } = shown({ note });

  expect(kind).toBe("unreadable-note");
  expect(text).toContain("This chat's note cannot be read: /notes/gone.md (gone).");
  expect(text).toContain(`| typed | ${PAINT}`);
  expect(text).not.toContain("--since");
});

describe("since when goal and limits stand as they do", () => {
  const marks = sectionMarks(noteText());
  const logged = (minute: number, chat: string, changes: Record<string, unknown> = {}) =>
    JSON.stringify({ at: at(minute), chat, kind: "note", ...marks, ...changes });

  test("the marks hold none of the words, and change with the section", () => {
    const other = sectionMarks(noteText({ Limits: "- No blue." }));

    expect(JSON.stringify(marks)).not.toContain("red");
    expect(other.goal).toBe(marks.goal);
    expect(other.limits).not.toBe(marks.limits);
  });

  test("goes back to the first compaction in a row that saw the same text", () => {
    const log = [
      logged(0, CHAT, { limits: "another" }),
      logged(10, CHAT),
      "not a line",
      logged(15, "chat-2", { goal: "another", limits: "another" }),
      logged(20, CHAT),
    ].join("\n");

    expect(unchangedSince(log, CHAT, marks)).toEqual({
      goal: messageTime(at(0)),
      limits: messageTime(at(10)),
    });
  });

  test("is unknown at the first compaction, and after a change", () => {
    expect(unchangedSince("", CHAT, marks)).toEqual({ goal: null, limits: null });
    expect(unchangedSince(logged(0, CHAT, { goal: "another" }), CHAT, marks)).toEqual({
      goal: null,
      limits: messageTime(at(0)),
    });
  });

  test("the text says since when, and that a newer message wins", () => {
    const { text } = shown({ unchanged: { goal: EARLIER, limits: null } });

    expect(text).toContain(
      'In the note, "Goal and current priority" is unchanged since at least 2026-12-01 10:00, "Limits" is not seen in this form at an earlier compaction. A newer message of the person wins over both.'
    );
  });
});

describe("the message typed last, when room is short", () => {
  const LAST = "Stop. Paint nothing before I am back.";
  const LIMITS = many("limit", 100);
  const goalOf = (size: number) => `Main goal: "${PAINT}"\n${"g".repeat(size)}`;
  const names = (leftOut: string[], start: string) => leftOut.some((name) => name.includes(start));
  /** The largest size, in steps of 50, for which `fits` still holds. */
  const largest = (from: number, fits: (size: number) => boolean) => {
    let size = from;
    while (size < TEXT_LIMIT && fits(size + 50)) size += 50;
    return size;
  };
  const withLast = (text: string) => [...SAVED, ...typed(line(30, text))];

  test("a goal that only just fits is cut, so that the message is shown", () => {
    const size = largest(
      3000,
      (n) => !names(shown({ note: noteWith({ [GOAL]: goalOf(n), Limits: LIMITS }) }).leftOut, GOAL)
    );
    const long = `${LAST} ${"w".repeat(300)}`;

    const { text, leftOut } = shown({
      note: noteWith({ [GOAL]: goalOf(size), Limits: LIMITS }),
      typed: withLast(long),
    });

    expect(text).toContain(`| typed | ${long}`);
    expect(text).toContain("last saved: 1 of 1, newest first");
    expect(leftOut).toContain(`the end of "${GOAL}" (${goalOf(size).length} characters)`);
    expect(leftOut.join()).not.toContain("typed message");
  });

  test("the direction of the main goal does not take its room either", () => {
    const long = `${LAST} ${"w".repeat(1000)}`;

    const { text, leftOut } = shown({
      typed: withLast(long),
      mainGoal: {
        kind: "task",
        id: "mt#1",
        title: "Paint",
        status: "IN-PROGRESS",
        lines: Array.from({ length: 5 }, () => `- ${"d".repeat(1400)}`),
        more: 0,
      },
    });

    expect(text).toContain(`| typed | ${long}`);
    expect(leftOut).toContain("the direction of mt#1 (in that task)");
  });

  const limitsFit = (n: number) =>
    !names(shown({ note: noteWith({ Limits: "l".repeat(n) }) }).leftOut, '"Limits"');

  test("limits that leave little room: its start is shown, and it is not called older", () => {
    const size = largest(6000, limitsFit);

    const { text, leftOut } = shown({
      note: noteWith({ Limits: "l".repeat(size - 400) }),
      typed: withLast(`${LAST} ${"w".repeat(1000)}`),
    });

    expect(text).toContain(`| typed | ${LAST} www`);
    expect(text).toMatch(/\[\d+ more characters: bun \S+ --since "\d{4}-\d\d-\d\d \d\d:\d\d"\]/);
    expect(text).toContain("last saved: 1 of 1, newest first");
    expect(leftOut).toContain("the end of the newest typed message");
    expect(leftOut.join()).not.toContain("older");
    expect(bytesOf(text)).toBeLessThanOrEqual(TEXT_LIMIT);
  });

  test("no room at all: the closing says that the newest is missing too", () => {
    const size = largest(6000, limitsFit);

    const { text, leftOut } = shown({
      note: noteWith({ Limits: "l".repeat(size) }),
      typed: withLast(`${LAST} ${"w".repeat(1000)}`),
    });

    expect(text).not.toContain("| typed |");
    expect(leftOut).toContain("the 1 typed message, the newest included");
    expect(text).toContain("the 1 typed message, the newest included");
    expect(text).toContain(`## Limits\n${"l".repeat(size)}`);
  });

  test("the line that nothing was typed is never lost for lack of room", () => {
    const size = largest(6000, limitsFit);

    const { text } = shown({ note: noteWith({ Limits: "l".repeat(size) }) });

    expect(text).toContain("Typed by the person since the note was last saved: nothing.");
  });
});

describe("what the text may not say without knowing it", () => {
  const marks = sectionMarks(noteText());
  const logged = (minute: number, changes: Record<string, unknown> = {}) =>
    JSON.stringify({ at: at(minute), chat: CHAT, kind: "note", ...marks, ...changes });

  test("a compaction that did not read the note does not end the row", () => {
    const failed = JSON.stringify({ at: at(5), chat: CHAT, kind: "failed", bytes: 0 });
    const withoutNote = JSON.stringify({ at: at(7), chat: CHAT, kind: "unreadable-note" });

    expect(
      unchangedSince([logged(0), failed, withoutNote, logged(10)].join("\n"), CHAT, marks)
    ).toEqual({
      goal: messageTime(at(0)),
      limits: messageTime(at(0)),
    });
    expect(unchangedSince([logged(0), failed].join("\n"), CHAT, marks).goal).toBe(
      messageTime(at(0))
    );
    expect(unchangedSince(failed, CHAT, marks)).toEqual({ goal: null, limits: null });
  });

  test("a log that could not be read is said so, not passed off as a first compaction", () => {
    const { text } = shown({ unchanged: { goal: null, limits: null, unread: "EACCES" } });

    expect(text).toContain("The log of earlier compactions could not be read");
    expect(text).not.toContain("not seen in this form");
    expect(text).toContain("A newer message of the person wins over both.");
  });

  test("a longer task id in the note's goal does not count as this one", () => {
    const task: ChatMainGoal = {
      kind: "task",
      id: "mt#1",
      title: "Paint",
      status: "IN-PROGRESS",
      lines: [],
      more: 0,
    };
    const note = noteWith({ [GOAL]: `Main goal: "${PAINT}"\nSee mt#12 and mt#1.` });
    const other = noteWith({ [GOAL]: `Main goal: "${PAINT}"\nSee mt#12.` });

    expect(shown({ note, mainGoal: task }).text).not.toContain("may differ");
    expect(shown({ note: other, mainGoal: task }).text).toContain(
      "does not name mt#1: the two goals may differ."
    );
  });

  test("the direction of the main goal that does not fit is named for a chat without a note too", () => {
    const { leftOut } = shown({
      note: { kind: "none", path: PATH },
      mainGoal: {
        kind: "task",
        id: "mt#1",
        title: "Paint",
        status: "IN-PROGRESS",
        lines: Array.from({ length: 5 }, () => `- ${"d".repeat(2000)}`),
        more: 0,
      },
    });

    expect(leftOut).toContain("the direction of mt#1 (in that task)");
  });
});
