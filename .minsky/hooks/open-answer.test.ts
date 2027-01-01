// Tests for the recogniser of answers that leave the question open (mt#5635).
import { describe, expect, test } from "bun:test";
import { asksAQuestion, findOpenAnswer } from "./open-answer";
import type { OpenAnswerKind } from "./open-answer";
import type { ToolCall } from "./unchecked-unknown";

const READ: ToolCall = { name: "Read", input: { file_path: "/config.toml" } };
const WRITE: ToolCall = { name: "Edit", input: { file_path: "/config.toml" } };
const NO_CALLS: ToolCall[] = [];
const NOT_CHECKED: OpenAnswerKind = "not-checked";
const NOT_SETTLED: OpenAnswerKind = "not-settled";

/** 2026-12-21, after "Why is there a concurrency limit?". The setting stood in a local file. */
const LIMIT_ANSWER =
  "The spawn was refused because one worker is already running. I haven't established whether " +
  "that's a configurable setting, a platform restriction, or specific to this environment.";
/** 2026-08-27, after "are these exports always JavaScript files?", with every tool at hand. */
const EXPORT_ANSWER =
  "All 82 files in your archive are. I haven't checked older exports or the vendor's own " +
  "documentation, so I can't tell you it has always been this way.";

describe("an answer that leaves the question open", () => {
  test("something not established, and nothing looked up", () => {
    const open = findOpenAnswer(LIMIT_ANSWER, NO_CALLS);
    expect(open?.kind).toBe(NOT_SETTLED);
    expect(open?.quote).toContain("I haven't established whether that's a configurable setting");
  });

  test("the same text after a read passes: it may be the end of a real check", () => {
    expect(findOpenAnswer(LIMIT_ANSWER, [READ])).toBeNull();
  });

  test("a write is not a look", () => {
    expect(findOpenAnswer(LIMIT_ANSWER, [WRITE])?.kind).toBe(NOT_SETTLED);
  });

  test("something not checked stays open whatever else was read", () => {
    expect(findOpenAnswer(EXPORT_ANSWER, [READ, READ])?.kind).toBe(NOT_CHECKED);
  });

  const open: Array<[kind: OpenAnswerKind, text: string]> = [
    [
      NOT_CHECKED,
      "I have not checked the documentation for that toggle, so treat this as a guess.",
    ],
    [NOT_CHECKED, "I did not check which version the app's own chats run."],
    [NOT_CHECKED, "I haven't looked into the second half."],
    [NOT_SETTLED, "I couldn't verify that from here."],
    [NOT_SETTLED, "Why it stopped is still unknown."],
    [NOT_SETTLED, "I can't tell which of the two it was."],
  ];
  test.each(open)("%s: %s", (kind, text) => {
    expect(findOpenAnswer(text, NO_CALLS)?.kind).toBe(kind);
  });
});

describe("an answer that does not", () => {
  const settled: Array<[why: string, text: string]> = [
    ["it says what was checked", "I checked the log and the settings. I couldn't verify the rest."],
    ["the unknown lies in the future", "I can't tell how long the queue will stay full."],
    ["only the person knows it", "I haven't checked whether you want the old names kept."],
    ["it quotes someone else", 'The report says "I haven\'t checked older exports".'],
    ["nothing is open", "The limit is 1, set in the user configuration."],
  ];
  test.each(settled)("%s", (_why, text) => {
    expect(findOpenAnswer(text, NO_CALLS)).toBeNull();
  });
});

describe("whether the person asked something", () => {
  test.each([
    "Why is there a concurrency limit?",
    "is it fixed? and what happened",
    "how's it going",
    "ok so why not",
  ])("asked: %s", (typed) => {
    expect(asksAQuestion(typed)).toBe(true);
  });

  test.each([
    "Do it the same way as for the other one.",
    "I accepted the card, check it now",
    'File it as "What is this for?"',
    "see https://example.com/?page=2 for the list",
  ])("not asked: %s", (typed) => {
    expect(asksAQuestion(typed)).toBe(false);
  });
});
