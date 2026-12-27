import { describe, expect, test } from "bun:test";
import {
  classifyReply,
  dedupeChats,
  formatReport,
  measureChat,
  parseArgs,
  parseLine,
  summarize,
  type LineEvents,
} from "./measure-messages-to-eugene";

const window = { since: "2030-01-01T00:00:00.000Z", until: "2030-02-01T00:00:00.000Z" };
const at = "2030-01-02T00:00:00.000Z";

let serial = 0;
const json = (line: object) =>
  JSON.stringify({ uuid: `u${serial++}`, timestamp: at, entrypoint: "cli", ...line });

const eugene = (text: string, extra: object = {}) =>
  json({ type: "user", origin: { kind: "human" }, message: { content: text }, ...extra });

const said = (id: string, content: object[], extra: object = {}, message: object = {}) =>
  json({
    type: "assistant",
    message: { id, model: "model-a", stop_reason: "end_turn", content, ...message },
    ...extra,
  });

const closing = (id: string, text = "one two three", extra: object = {}) =>
  said(id, [{ type: "text", text }], extra);

const parsed = (raw: string[]): LineEvents[] =>
  raw.flatMap((r) => {
    const line = parseLine(r, window);
    return line ? [line] : [];
  });

const measure = (raw: string[]) => measureChat(dedupeChats([parsed(raw)])[0] ?? []);

describe("closing messages waiting", () => {
  test("three wait and the reply is one ask-back", () => {
    const chat = measure([
      eugene("start the thing"),
      closing("a"),
      closing("b"),
      closing("c"),
      eugene("why did you do that?"),
    ]);
    expect(chat.piles).toEqual([{ count: 3, words: 9 }]);
    expect(chat.replies.map((r) => r.kind)).toEqual(["asked"]);
  });

  test("a worker's report between two closing messages is not Eugene", () => {
    const report = json({
      type: "user",
      origin: { kind: "task-notification" },
      message: { content: "why did you do that?" },
    });
    const chat = measure([eugene("go"), closing("a"), report, closing("b")]);
    expect(chat.eugeneMessages).toBe(1);
    expect(chat.unanswered.count).toBe(2);
    expect(chat.closings.map((c) => c.startedByEugene)).toEqual([true, false]);
  });

  test("a queued message from Eugene counts, a queued worker report does not", () => {
    const queued = (kind: string) =>
      json({
        type: "attachment",
        attachment: { type: "queued_command", origin: { kind }, prompt: "and now?" },
      });
    const chat = measure([closing("a"), queued("peer"), closing("b"), queued("human")]);
    expect(chat.eugeneMessages).toBe(1);
    expect(chat.piles).toEqual([{ count: 2, words: 6 }]);
  });

  test("one closing message per message id, not per line", () => {
    const chat = measure([eugene("go"), closing("a", "one two"), closing("a", "three")]);
    expect(chat.closings).toEqual([{ words: 3, startedByEugene: true }]);
    expect(chat.unanswered).toEqual({ count: 1, words: 3 });
  });

  test("a line repeated in a second chat counts in the first only", () => {
    const line = parsed([closing("a")]);
    expect(dedupeChats([line, line]).map((events) => events.length)).toEqual([1, 0]);
  });
});

describe("what is left out", () => {
  test("copied request lines", () => {
    const blob = json({
      type: "api-request-blob",
      origin: { kind: "human" },
      message: { content: [{ type: "user", text: "copied" }] },
    });
    expect(parseLine(blob, window)).toBeNull();
  });

  test("imported Codex chats", () => {
    const imported = said("a", [{ type: "text", text: "old" }], {}, { model: "<synthetic>" });
    const chat = measure([eugene("go"), imported]);
    expect(chat.closings).toEqual([]);
    expect(summarize([chat]).chats).toBe(0);
  });

  test("side chats", () => {
    const chat = measure([
      eugene("go", { isSidechain: true }),
      closing("a", "x", { isSidechain: true }),
    ]);
    expect(chat.eugeneMessages).toBe(0);
    expect(chat.closings).toEqual([]);
  });

  test("headless workers, tool results and lines outside the window", () => {
    expect(parseLine(closing("a", "x", { entrypoint: "sdk-cli" }), window)).toBeNull();
    expect(parseLine(closing("a", "x", { timestamp: window.until }), window)).toBeNull();
    const result = json({
      type: "user",
      origin: { kind: "human" },
      message: { content: [{ type: "tool_result" }] },
    });
    expect(parseLine(result, window)).toBeNull();
  });

  test("chats in which Eugene did not write", () => {
    const summary = summarize([measure([closing("a")])]);
    expect(summary.chats).toBe(0);
    expect(summary.closings).toBe(0);
  });
});

describe("words and questions", () => {
  const ask = (id: string, wording: string) =>
    said(
      id,
      [{ type: "tool_use", name: "mcp__ccd_turn__wrap_up", input: { ask: wording } }],
      {},
      { stop_reason: "tool_use" }
    );

  test("the same question in three messages is put again twice", () => {
    const summary = summarize([
      measure([eugene("go"), closing("a"), ask("b", "Q?"), ask("c", "Q?"), ask("d", "Q?")]),
    ]);
    expect(summary.questions - summary.distinctQuestions).toBe(2);
    expect(summary.repeatedExamples).toEqual([["Q?", 2]]);
  });

  test("text between steps and progress notes are counted apart from closing words", () => {
    const step = said(
      "a",
      [
        { type: "thinking", thinking: "four words of progress" },
        { type: "text", text: "two words" },
      ],
      {},
      { stop_reason: "tool_use" }
    );
    const chat = measure([eugene("go"), step, closing("b")]);
    expect(chat.workingWords).toBe(2);
    expect(chat.progressWords).toBe(4);
    expect(chat.workingBeforeClosing).toEqual([2]);
    expect(chat.closings[0]?.words).toBe(3);
  });

  test("no message text is printed without examples", () => {
    const summary = summarize([
      measure([
        eugene("zebra"),
        closing("a", "walrus"),
        eugene("explain ocelot"),
        ask("b", "heron?"),
        ask("c", "heron?"),
      ]),
    ]);
    expect(formatReport(summary, window, false)).not.toMatch(/zebra|walrus|ocelot|heron/);
    expect(formatReport(summary, window, true)).toMatch(/ocelot[\s\S]*heron/);
  });
});

describe("replies and arguments", () => {
  test("classifies what Eugene does next", () => {
    expect(classifyReply("yes, merge it")).toBe("acted");
    expect(classifyReply("Explain that")).toBe("asked");
    expect(classifyReply("what's next")).toBe("status");
    expect(classifyReply("what’s next?")).toBe("status");
    expect(classifyReply("ok, what's next?")).toBe("other");
    for (const text of ["what is this error?", "what's this error?", "what’s this error?"]) {
      expect(classifyReply(text)).toBe("asked");
    }
    expect(classifyReply("the other one looked fine to me")).toBe("other");
    expect(classifyReply("x".repeat(900))).toBeNull();
  });

  test("needs a time zone and defaults the end to now", () => {
    const now = new Date("2030-03-01T00:00:00Z");
    expect(parseArgs(["2030-01-01T18:00-05:00"], now).window).toEqual({
      since: "2030-01-01T23:00:00.000Z",
      until: now.toISOString(),
    });
    expect(() => parseArgs(["2030-01-01T00:00"], now)).toThrow("zone");
    expect(() => parseArgs([], now)).toThrow("Usage");
  });
});
