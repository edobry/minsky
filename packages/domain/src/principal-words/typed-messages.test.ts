import { describe, expect, test } from "bun:test";

import { chatReader, claudeChatFiles, readClaudeChat, type ChatFileIo } from "./chat-file";
import {
  NOT_FROM_A_PERSON,
  appResumes,
  chatSaid,
  chatWorks,
  dequeued,
  enqueued,
  fromApp,
  fromTerminal,
  inBlocks,
  marked,
  minuteAt,
  overAtTheEnd,
  overMidTurn,
  poppedAll,
  queued,
  toolResult,
  typedWhileBusy,
} from "./fixtures";
import { findTypedWords, readTypedMessages } from "./typed-messages";

const WORDS = "yes, merge it";
const OTHER_CHAT = "from another chat";
const OPENING = fromTerminal("Please look at the build.", 0);
const ASKED = new Date(minuteAt(5));

describe("findTypedWords", () => {
  test.each([
    ["in the app", fromApp(WORDS, 10)],
    ["in a terminal", fromTerminal(WORDS, 10)],
    ["while the chat was busy", typedWhileBusy(WORDS, 10)],
    ["by dictation", fromApp(WORDS, 10, { textNotTyped: true })],
    ["on the phone", fromApp(WORDS, 10, { fromConnector: true })],
    ["while busy, by dictation", queued(WORDS, 10, { textNotTyped: true })],
    ["while busy, on the phone", queued(WORDS, 10, {}, { fromConnector: true })],
    ["while busy, named on both lines", queued(WORDS, 10, { origin: { kind: "human" } })],
  ])("words a person sent %s are found", (_how, line) => {
    const found = findTypedWords([[OPENING, line]], WORDS, ASKED);
    expect(found).toMatchObject({ found: true, message: { at: minuteAt(10), text: WORDS } });
  });

  test.each(Object.entries(NOT_FROM_A_PERSON))("the same words %s are refused", (_how, make) => {
    const found = findTypedWords([[OPENING, make(WORDS, 10)]], WORDS, ASKED);
    expect(found).toMatchObject({ found: false, why: "other-writer" });
  });

  test("the first message of a chat never counts, though it is marked as typed", () => {
    const found = findTypedWords([[fromTerminal(WORDS, 10)]], WORDS, ASKED);
    expect(found).toMatchObject({ found: false, why: "other-writer", searched: 0 });
  });

  test("the first message does not count in any file of the chat", () => {
    const files = [[OPENING], [fromApp(WORDS, 10)]];
    expect(findTypedWords(files, WORDS, ASKED).found).toBe(false);
  });

  test("words sent before the given time are too old", () => {
    const found = findTypedWords([[OPENING, fromApp(WORDS, 4)]], WORDS, ASKED);
    expect(found).toMatchObject({ found: false, why: "too-old" });
  });

  test("a line without a time is not counted", () => {
    const line = { ...fromApp(WORDS, 10), timestamp: undefined };
    expect(findTypedWords([[OPENING, line]], WORDS, ASKED).found).toBe(false);
  });

  test("words that stand nowhere are not found", () => {
    const found = findTypedWords([[OPENING, fromApp("no, wait", 10)]], WORDS, ASKED);
    expect(found).toEqual({ found: false, why: "nowhere", writer: undefined, searched: 1 });
  });

  test("the app's own text around his words is not his", () => {
    const line = fromApp(`<system-reminder>${WORDS}</system-reminder>\nno, wait`, 10);
    expect(findTypedWords([[OPENING, line]], WORDS, ASKED).found).toBe(false);
  });

  test("quote marks, spaces and case do not matter; the newest message wins", () => {
    const lines = [OPENING, fromApp("Yes,  merge it", 10), fromApp("ok \u2014 yes, merge it", 12)];
    const found = findTypedWords([lines], " YES, merge it ", ASKED);
    expect(found).toMatchObject({ found: true, message: { lineId: "line-12" } });
  });

  test("a quote matches whole words only", () => {
    const lines = [OPENING, fromApp("I saw it yesterday, and the noon build too", 10)];
    expect(findTypedWords([lines], "yes", ASKED).found).toBe(false);
    expect(findTypedWords([lines], "no", ASKED).found).toBe(false);
    expect(findTypedWords([lines], "yesterday, and", ASKED).found).toBe(true);
  });

  test("a quote without a letter or digit finds nothing", () => {
    expect(findTypedWords([[OPENING, fromApp("...", 10)]], "...", ASKED).found).toBe(false);
  });
});

describe("readTypedMessages", () => {
  test("keeps what the chat said since his previous message and its last three replies", () => {
    const lines = [
      OPENING,
      chatSaid("one", 1),
      fromApp("go on", 2),
      chatSaid("two", 3),
      chatSaid("three", 4),
      chatSaid("four", 5),
      chatSaid("five", 6),
      fromApp("and now?", 7),
      fromApp(WORDS, 8),
    ];
    const [first, second, third] = readTypedMessages(lines);
    expect(first?.saidBefore).toEqual(["one"]);
    expect(second?.saidBefore).toEqual(["three", "four", "five", "two"]);
    expect(third?.saidBefore).toEqual(["three", "four", "five"]);
  });

  test("keeps the texts with a numbered line that were shown to him, the nearest first", () => {
    const list = (name: string) => `${name}:\n1. one\n2. two`;
    const lines = [
      OPENING,
      chatSaid(list("first"), 1),
      chatSaid("no list here", 2),
      fromApp("1. yes\n2. no", 3),
      fromApp(list(OTHER_CHAT), 4, { fromConnector: true, textNotTyped: true }),
      marked(list("skill text"), 5, { origin: { kind: "human" }, isMeta: true }),
      marked(list("a summary"), 5, { isCompactSummary: true }),
      chatSaid(list("second"), 6),
      fromApp("ok", 7),
      fromApp("one more thing", 8),
    ];
    const [first, second, third] = readTypedMessages(lines);
    // His own numbered message is a reply, not a list shown to him; skill text and summaries he never saw.
    expect(first?.numberedBefore).toEqual([list("first")]);
    // How many of them were shown since his previous message: none before the third.
    expect([first, second, third].map((each) => each?.numberedSince)).toEqual([1, 2, 0]);
    expect(second?.numberedBefore).toEqual([list("second"), list(OTHER_CHAT), list("first")]);
  });
});

describe("which numbered texts were shown to him", () => {
  const list = (name: string) => `${name}:\n1. one\n2. two`;
  /** What the chat writes beside a tool call. */
  const note = (text: string, minute: number) => ({
    ...chatSaid(text, minute),
    message: {
      role: "assistant",
      stop_reason: "tool_use",
      content: [
        { type: "text", text },
        { type: "tool_use", id: "t", name: "Bash", input: {} },
      ],
    },
  });
  const IN_ONE_LINE = "Two things. 1. one? 2. two?";

  test("shown for certain: what the chat wrote at the end of a turn, also with its numbers inside a line", () => {
    const lines = [OPENING, chatSaid(list("a turn's end"), 1), chatSaid(IN_ONE_LINE, 2)];
    const [message] = readTypedMessages([...lines, fromApp("ok", 3)]);
    expect(message?.numberedBefore).toEqual([IN_ONE_LINE, list("a turn's end")]);
    expect(message?.numberedShown).toEqual([true, true]);
  });

  test("not known: a note beside a tool call and what another writer put into the chat", () => {
    const lines = [
      OPENING,
      note(list("beside a tool call"), 1),
      fromApp(list(OTHER_CHAT), 2, { fromConnector: true, textNotTyped: true }),
      typedWhileBusy(list("a notification"), 3, "task-notification"),
      marked(list("a peer agent"), 4, { origin: { kind: "peer" } }),
      fromApp("ok", 5),
    ];
    const [message] = readTypedMessages(lines);
    expect(message?.numberedBefore).toEqual([
      list("a peer agent"),
      list("a notification"),
      list(OTHER_CHAT),
      list("beside a tool call"),
    ]);
    expect(message?.numberedShown).toEqual([false, false, false, false]);
  });

  test("never shown, and left out: hook and skill text, a summary, a tool result, a helper's line", () => {
    const lines = [
      OPENING,
      marked(list("skill text"), 1, { origin: { kind: "human" }, isMeta: true }),
      marked(list("a summary"), 2, { isCompactSummary: true }),
      toolResult(list("a tool result"), 3),
      fromApp(list("a helper"), 4, { isSidechain: true, agentId: "a1" }),
      fromApp("ok", 5),
    ];
    const [message] = readTypedMessages(lines);
    expect(message?.numberedBefore).toEqual([]);
    expect(message?.numberedShown).toEqual([]);
  });

  test.each([
    ["null", { stop_reason: null }],
    ["missing", {}],
    ["max_tokens", { stop_reason: "max_tokens" }],
    ["stop_sequence", { stop_reason: "stop_sequence" }],
    ["tool_use", { stop_reason: "tool_use" }],
  ])("a text whose stop reason is %s is not known to have been shown", (_value, stop) => {
    const line = (content: unknown, minute: number) => ({
      ...chatSaid("", minute),
      message: { role: "assistant", ...stop, content },
    });
    const text = list("a text");
    const lines = [OPENING, line([{ type: "text", text }], 1), fromApp("ok", 3)];
    const [message] = readTypedMessages(lines);
    expect(message?.numberedBefore).toEqual([text]);
    expect(message?.numberedShown).toEqual([false]);
    // A question card on such a line is shown for certain, and the text beside it is not.
    const input = { questions: [{ question: "Which? 1. one 2. two", options: [] }] };
    const card = { type: "tool_use", id: "t", name: "AskUserQuestion", input };
    const [withCard] = readTypedMessages([
      OPENING,
      line([{ type: "text", text }, card], 1),
      fromApp("ok", 3),
    ]);
    expect(withCard?.numberedShown).toEqual([true, false]);
    expect(withCard?.numberedBefore[1]).toBe(text);
  });

  test("a text whose record says that the turn ended on it was shown for certain", () => {
    const [message] = readTypedMessages([OPENING, chatSaid(list("the end"), 1), fromApp("ok", 3)]);
    expect(message?.numberedShown).toEqual([true]);
  });
});

describe("what stands between the nearest numbered text and his message", () => {
  const LIST = "1. one\n2. two";
  const OTHER_STYLE = "(1) one (2) two";
  const mayAnswerLater = (...between: unknown[]) =>
    readTypedMessages([OPENING, chatSaid(LIST, 1), ...between, fromApp("ok", 9)])[0]
      ?.mayAnswerLater;

  test("nothing, or a text that asks nothing and lists nothing", () => {
    expect(mayAnswerLater()).toBe(false);
    expect(mayAnswerLater(chatSaid("Take your time.", 2))).toBe(false);
  });

  test.each<[string, (text: string, minute: number) => unknown]>([
    ["the chat at the end of a turn", chatSaid],
    [
      "the chat beside a tool call",
      (text, minute) => ({
        ...chatSaid(text, minute),
        message: { stop_reason: "tool_use", content: [{ type: "text", text }] },
      }),
    ],
    [
      "another chat",
      (text, minute) => fromApp(text, minute, { fromConnector: true, textNotTyped: true }),
    ],
    ["a notification", (text, minute) => typedWhileBusy(text, minute, "task-notification")],
    [
      "the app, in a line of its own",
      (text, minute) => ({ type: "system", timestamp: minuteAt(minute), content: text }),
    ],
    [
      "a hook, in a message for him",
      (text, minute) => ({
        type: "attachment",
        timestamp: minuteAt(minute),
        attachment: { type: "hook_system_message", content: text },
      }),
    ],
  ])("a question or a list in another style, written by %s", (_writer, write) => {
    expect(mayAnswerLater(write(OTHER_STYLE, 2))).toBe(true);
    expect(mayAnswerLater(write("Shall I go on?", 2))).toBe(true);
    // Also when something harmless follows it.
    expect(mayAnswerLater(write(OTHER_STYLE, 2), chatSaid("Take your time.", 3))).toBe(true);
    expect(mayAnswerLater(write("Take your time.", 2))).toBe(false);
  });

  test("a question card asks, whatever its text holds", () => {
    const input = { questions: [{ question: "Pick a colour", options: [{ label: "Red" }] }] };
    const content = [{ type: "tool_use", id: "t", name: "AskUserQuestion", input }];
    const card = { ...chatSaid("", 2), message: { stop_reason: "tool_use", content } };
    expect(mayAnswerLater(card)).toBe(true);
  });

  test("text he never saw does not count, nor does what stood before the nearest list", () => {
    const skill = marked(OTHER_STYLE, 2, { origin: { kind: "human" }, isMeta: true });
    expect(mayAnswerLater(skill, toolResult(OTHER_STYLE, 3))).toBe(false);
    expect(mayAnswerLater(chatSaid(OTHER_STYLE, 2), chatSaid(LIST, 3))).toBe(false);
  });
});

describe("a message that waited while the chat was busy", () => {
  const LIST_A = "1. sand it\n2. paint it";
  const LIST_B = "1. sell it\n2. burn it";
  const REPLY = "1. yes\n2. no";
  /** Typed at minute 3, after list A and before list B; its line stands after both. */
  const chat = (record: unknown, handOver: unknown[], b = LIST_B) => [
    OPENING,
    chatSaid(LIST_A, 1),
    fromTerminal("go on", 2),
    ...(record === undefined ? [] : [record]),
    chatWorks(4),
    toolResult("done", 5),
    chatSaid(b, 6),
    ...handOver,
  ];
  const last = (lines: unknown[]) => readTypedMessages(lines).at(-1);

  test.each([
    ["in the middle of a turn", enqueued(REPLY, 3), overMidTurn(REPLY, 3, 7)],
    ["at the end of a turn, in a terminal", enqueued(REPLY, 3), overAtTheEnd(REPLY, 7)],
    ["at the end of a turn, in the app", enqueued(REPLY, 3), overAtTheEnd(REPLY, 7, "sdk")],
    ["with a record that holds no text", enqueued(undefined, 3), overAtTheEnd(REPLY, 7, "sdk")],
  ])("handed over %s: only what stood there when he typed is before it", (_how, record, over) => {
    const message = last(chat(record, over));
    expect(message).toMatchObject({
      text: REPLY,
      at: minuteAt(3),
      typingTimeKnown: true,
      overtaken: true,
      numberedBefore: [LIST_A],
      numberedShown: [true],
      // He typed "go on" after list A.
      numberedSince: 0,
      mayAnswerLater: false,
      surelyShown: [LIST_A],
      saidBefore: [LIST_A],
    });
  });

  test.each<[string, unknown, unknown[]]>([
    ["no record of its sending", undefined, overAtTheEnd(REPLY, 7)],
    ["no record, in the middle of a turn", undefined, overMidTurn(REPLY, 3, 7)],
    ["a record of another text only", enqueued("something else", 3), overAtTheEnd(REPLY, 7, "sdk")],
    [
      "a record without a time",
      { ...enqueued(REPLY, 3), timestamp: undefined },
      overAtTheEnd(REPLY, 7),
    ],
    [
      "a record with a time that is none",
      { ...enqueued(REPLY, 3), timestamp: "soon" },
      overMidTurn(REPLY, 3, 7),
    ],
    [
      "a line without a time",
      enqueued(REPLY, 3),
      [{ ...typedWhileBusy(REPLY, 3), timestamp: undefined }],
    ],
    ["a record later than its line", enqueued(REPLY, 9), overAtTheEnd(REPLY, 7)],
    [
      "a time after the chat had gone on",
      enqueued(REPLY, 9),
      [typedWhileBusy(REPLY, 9), chatWorks(8)],
    ],
  ])("%s: when he typed is not known", (_what, record, over) => {
    expect(last(chat(record, over))).toMatchObject({ text: REPLY, typingTimeKnown: false });
  });

  test("two moments in its records: a text written between them may have been on his screen", () => {
    // The line says minute 3, the record of its sending minute 7, and list B was written at 6.
    const lines = [...chat(undefined, []), enqueued(REPLY, 7), ...overMidTurn(REPLY, 3, 8)];
    expect(last(lines)).toMatchObject({
      typingTimeKnown: true,
      numberedBefore: [LIST_B, LIST_A],
      numberedShown: [false, true],
    });
  });

  test("the same words waiting twice: either moment may be meant", () => {
    const lines = [...chat(enqueued(REPLY, 3), []), enqueued(REPLY, 7), ...overAtTheEnd(REPLY, 8)];
    expect(last(lines)).toMatchObject({ numberedShown: [false, true] });
  });

  test("a text the chat was writing at that moment may have been on his screen in part", () => {
    const lines = [
      OPENING,
      chatSaid(LIST_A, 1),
      toolResult("done", 2),
      enqueued(REPLY, 3),
      chatSaid(LIST_B, 6),
      ...overAtTheEnd(REPLY, 7),
    ];
    expect(last(lines)).toMatchObject({
      numberedBefore: [LIST_B, LIST_A],
      numberedShown: [false, true],
    });
  });

  test("each record belongs to one message, and the next one is read by its own", () => {
    const lines = [
      ...chat(enqueued("wait", 3), [dequeued(7), fromApp("wait", 7, { promptSource: "queued" })]),
      chatSaid(LIST_A, 8),
      enqueued("wait", 9),
      ...overAtTheEnd("wait", 9, "sdk"),
    ];
    expect(last(lines)).toMatchObject({
      at: minuteAt(9),
      typingTimeKnown: true,
      overtaken: false,
      numberedBefore: [LIST_A, LIST_B, LIST_A],
      numberedShown: [true, true, true],
    });
  });

  test("two handed over at once: the second takes the time of its record, not of its line", () => {
    const lines = [
      OPENING,
      chatSaid(LIST_A, 1),
      enqueued("first", 3),
      enqueued(undefined, 4),
      dequeued(7),
      dequeued(7),
      fromApp("first", 7),
      inBlocks("second", 7),
    ];
    expect(readTypedMessages(lines).map(({ text, at }) => [text, at])).toEqual([
      ["first", minuteAt(3)],
      ["second", minuteAt(4)],
    ]);
  });

  test("typed while the chat was idle: as its line stands, with or without records", () => {
    const idle = [chat(undefined, [fromTerminal(REPLY, 7)]), chat(undefined, [fromApp(REPLY, 7)])];
    idle.push(chat(undefined, [enqueued(REPLY, 7), ...overAtTheEnd(REPLY, 7, "sdk")]));
    for (const lines of idle) {
      expect(last(lines)).toMatchObject({
        at: minuteAt(7),
        typingTimeKnown: true,
        overtaken: false,
        numberedBefore: [LIST_B, LIST_A],
        numberedShown: [true, true],
        numberedSince: 1,
        mayAnswerLater: false,
      });
    }
  });

  test("words typed before the given time are too old, though handed over after it", () => {
    const lines = chat(enqueued(REPLY, 3), overAtTheEnd(REPLY, 7));
    expect(findTypedWords([lines], "no", ASKED)).toMatchObject({ found: false, why: "too-old" });
    expect(findTypedWords([lines], "no", new Date(minuteAt(2))).found).toBe(true);
  });
});

describe("a record without a text belongs to one line, whoever wrote that line", () => {
  const YES = "yes, paint it";
  const sentIdle = (line: Record<string, unknown>, minute: number) => [
    enqueued(undefined, minute),
    dequeued(minute),
    line,
  ];
  const ats = (lines: unknown[]) => readTypedMessages(lines).map(({ at }) => at);

  test("the app's own sentence takes its record with it, so later messages keep their own time", () => {
    const lines = [
      OPENING,
      chatSaid("Working.", 1),
      ...sentIdle(appResumes(2), 2),
      chatSaid("Done.", 3),
      ...sentIdle(inBlocks("thanks", 4), 4),
      chatSaid("Paint the door?", 5),
      ...sentIdle(inBlocks(YES, 7), 7),
    ];
    // The app's sentence is no message of his, and is not counted as one.
    expect(ats(lines)).toEqual([minuteAt(4), minuteAt(7)]);
    expect(readTypedMessages(lines).at(-1)).toMatchObject({
      typingTimeKnown: true,
      overtaken: false,
    });
    const search = findTypedWords([lines], YES, new Date(minuteAt(6)));
    expect(search).toMatchObject({ found: true, message: { at: minuteAt(7) } });
    // Before the ask is still before the ask.
    expect(findTypedWords([lines], "thanks", new Date(minuteAt(6)))).toMatchObject({
      found: false,
      why: "too-old",
      searched: 2,
    });
  });

  test("a line of his that holds no words takes its record with it", () => {
    const file = inBlocks("", 2, { message: { role: "user", content: [{ type: "document" }] } });
    const lines = [OPENING, ...sentIdle(file, 2), chatSaid("Done.", 3)];
    expect(ats([...lines, ...sentIdle(inBlocks(YES, 7), 7)])).toEqual([minuteAt(7)]);
  });

  test("so does another writer's line that was handed over in the middle of a turn", () => {
    const note = typedWhileBusy("", 2, "task-notification");
    const attachment = note["attachment"] as Record<string, unknown>;
    const inList = { ...attachment, prompt: [{ type: "text", text: "a notice" }] };
    const lines = [OPENING, enqueued(undefined, 2), chatWorks(3), { ...note, attachment: inList }];
    expect(ats([...lines, ...sentIdle(inBlocks(YES, 7), 7)])).toEqual([minuteAt(7)]);
  });

  test.each<[string, unknown[]]>([
    [
      "a peer's line, whose text is not that of its record",
      [
        enqueued("a wrapped note", 2),
        enqueued(undefined, 3),
        dequeued(4),
        marked("a note", 4, { origin: { kind: "peer" }, isMeta: true, promptSource: "system" }),
      ],
    ],
    [
      "skill text that was not sent through the queue",
      [
        enqueued(undefined, 3),
        dequeued(4),
        marked("", 4, {
          isMeta: true,
          message: { role: "user", content: [{ type: "text", text: "skill text" }] },
        }),
      ],
    ],
  ])("%s leaves his waiting record alone", (_what, before) => {
    const lines = [OPENING, ...before, chatSaid("Paint the door?", 5), dequeued(7)];
    expect(readTypedMessages([...lines, inBlocks(YES, 7)]).at(-1)).toMatchObject({
      at: minuteAt(3),
      typingTimeKnown: true,
      overtaken: true,
    });
  });

  test("when his message waits beside the app's sentence, either record may be his", () => {
    const LIST = "1. sand it\n2. paint it";
    const lines = [
      OPENING,
      enqueued(undefined, 2),
      chatSaid(LIST, 3),
      enqueued(undefined, 4),
      dequeued(5),
      appResumes(5),
      chatWorks(6),
      dequeued(7),
      inBlocks("1. yes\n2. no", 7),
    ];
    // The earlier moment counts against the ask, and the list may not have been on his screen.
    expect(readTypedMessages(lines).at(-1)).toMatchObject({
      at: minuteAt(2),
      typingTimeKnown: true,
      overtaken: true,
      numberedBefore: [LIST],
      numberedShown: [false],
    });
  });
});

describe("the records of the queue (mt#6244)", () => {
  const YES = "yes, paint it";
  const at = (lines: unknown[]) => readTypedMessages(lines).at(-1);

  test("a cleared queue lends no time to the message he sends after it", () => {
    const lines = [
      OPENING,
      enqueued(YES, 2),
      poppedAll(3),
      enqueued(YES, 5),
      ...overAtTheEnd(YES, 7, "sdk"),
    ];
    expect(at(lines)).toMatchObject({ at: minuteAt(5), typingTimeKnown: true });
  });

  test("two messages leave the queue before their lines: each takes its own record", () => {
    const lines = [
      OPENING,
      enqueued(undefined, 2),
      enqueued(undefined, 2),
      dequeued(3),
      dequeued(3),
      inBlocks("thanks", 3),
      appResumes(3),
      chatSaid("Done.", 4),
      enqueued(undefined, 7),
      dequeued(7),
      inBlocks(YES, 7),
    ];
    expect(at(lines)).toMatchObject({ at: minuteAt(7), typingTimeKnown: true, overtaken: false });
  });

  test("a line handed over in the middle of a turn is not one of those that left at its end", () => {
    const note = typedWhileBusy("", 3, "task-notification");
    const attachment = note["attachment"] as Record<string, unknown>;
    const inList = { ...attachment, prompt: [{ type: "text", text: "a notice" }] };
    const lines = [
      OPENING,
      enqueued(undefined, 2),
      chatSaid("Paint the door?", 3),
      dequeued(4),
      enqueued(undefined, 3),
      { ...note, attachment: inList },
      inBlocks(YES, 4),
    ];
    expect(at(lines)).toMatchObject({ at: minuteAt(2), typingTimeKnown: true, overtaken: true });
  });

  test("a message that left the queue and got no line is forgotten once the chat writes", () => {
    const lines = [
      OPENING,
      dequeued(2),
      dequeued(2),
      fromApp("go on", 2),
      chatSaid("Done.", 3),
      fromApp(YES, 7),
    ];
    expect(at(lines)).toMatchObject({ at: minuteAt(7), typingTimeKnown: true });
  });

  test("a plain text with a record of its own takes none that holds no text", () => {
    const lines = [
      OPENING,
      enqueued(undefined, 2),
      chatSaid("Working.", 3),
      enqueued(YES, 7),
      ...overAtTheEnd(YES, 7, "sdk"),
    ];
    expect(at(lines)).toMatchObject({ at: minuteAt(7), typingTimeKnown: true, overtaken: false });
  });
});

describe("the chat's file", () => {
  const io = (files: Record<string, string>): ChatFileIo => ({
    list: (dir) => [
      ...new Set(
        Object.keys(files)
          .filter((path) => path.startsWith(`${dir}/`))
          .map((path) => path.slice(dir.length + 1).split("/")[0] ?? "")
      ),
    ],
    read: (path) => files[path] ?? null,
    env: {},
    home: "/home/u",
  });
  const CHAT = "0a1b2c3d-chat";
  const text = JSON.stringify(fromApp(WORDS, 10));

  test("is found under any project", () => {
    const path = `/home/u/.claude/projects/p1/${CHAT}.jsonl`;
    expect(claudeChatFiles(CHAT, io({ [path]: text }))).toEqual([path]);
    expect(readClaudeChat(CHAT, io({ [path]: `${text}\n\nnot json\n` }))).toEqual([
      [JSON.parse(text), null],
    ]);
  });

  test("a helper agent's file is never a chat", () => {
    const helper = `/home/u/.claude/projects/p1/${CHAT}/subagents/agent-0a1b2c3d.jsonl`;
    const files = io({ [helper]: text });
    expect(readClaudeChat("agent-0a1b2c3d", files)).toBeNull();
    expect(readClaudeChat(`${CHAT}/subagents/agent-0a1b2c3d`, files)).toBeNull();
    expect(readClaudeChat("../../../etc/passwd", files)).toBeNull();
  });

  test("a second look reads only what was added to the file", () => {
    const path = `/home/u/.claude/projects/p1/${CHAT}.jsonl`;
    const first = JSON.stringify(fromApp("Gr\u00fc\u00dfe", 9));
    const second = JSON.stringify(fromApp(WORDS, 10));
    const files = { [path]: `${first}\n${second.slice(0, 20)}` };
    const asked: number[] = [];
    const reads: ChatFileIo = {
      ...io(files),
      read: (file, from = 0) => {
        asked.push(from);
        const text = files[file];
        return text === undefined ? null : Buffer.from(text).subarray(from).toString();
      },
    };
    const look = chatReader(CHAT, reads);
    // The half-written last line is not a line yet.
    expect(look()).toEqual([[JSON.parse(first)]]);
    files[path] = `${first}\n${second}\n`;
    expect(look()).toEqual([[JSON.parse(first), JSON.parse(second)]]);
    expect(look()).toEqual([[JSON.parse(first), JSON.parse(second)]]);
    const afterFirst = Buffer.byteLength(`${first}\n`);
    expect(asked).toEqual([0, afterFirst, Buffer.byteLength(files[path] ?? "")]);
    expect(chatReader("0a1b2c3d-none", reads)()).toBeNull();
  });

  test("a file that is there and cannot be read is an error, not an absence", () => {
    const files = io({});
    files.list = (dir) => (dir.endsWith("projects") ? ["p1"] : [`${CHAT}.jsonl`]);
    expect(() => readClaudeChat(CHAT, files)).toThrow("Cannot read");
  });
});
