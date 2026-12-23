import { describe, expect, test } from "bun:test";

import { chatSaid, fromApp, fromTerminal, minuteAt } from "../principal-words/fixtures";
import { answerableSince, judgeTypedAnswer, namesTheAsk, onlyAgrees } from "./typed-answer";
import type { Ask } from "./types";

const CHAT = "0a1b2c3d-chat";
const RECORDER = "com.anthropic.claude-code:conv:recorder";
const RED_PLEASE = "Make it red, please.";
const NO_OPTION = "words-pick-no-option";
const OPENING = fromTerminal("Please look at the build.", 0);

/** A made-up ask, filed at minute 5 of the fixtures' day. */
const ask = (over: Partial<Ask> = {}): Ask =>
  ({
    id: "5f0c1d2e-0000-4000-8000-0000000000aa",
    shortId: "ask#412",
    kind: "direction.decide",
    state: "suspended",
    title: "Which colour for the door",
    question: "Paint the door red or keep it green?",
    options: [
      { label: "Red", value: "red" },
      { label: "Keep green", value: "green" },
    ],
    createdAt: minuteAt(5),
    metadata: {},
    ...over,
  }) as Ask;

const approval = (over: Partial<Ask> = {}): Ask =>
  ask({
    kind: "authorization.approve",
    title: "Merge the door change",
    question: "Merge it?",
    options: [
      { label: "Merge", value: "approve" },
      { label: "Do not merge", value: "decline" },
    ],
    ...over,
  });

const judge = (a: Ask, quote: string, option: string | undefined, lines: unknown[]) =>
  judgeTypedAnswer(a, { chat: CHAT, quote, option }, [[OPENING, ...lines]], RECORDER);

describe("judgeTypedAnswer", () => {
  test("his typed yes is recorded as a pick, with the ask and his words side by side", () => {
    const said = chatSaid("ask#412 is open: red or green?", 8);
    const verdict = judge(ask(), "red", "red", [said, fromApp(RED_PLEASE, 10)]);
    expect(verdict).toEqual({
      accepted: true,
      payload: { option: "red", chosen: "red" },
      inChat: {
        chat: CHAT,
        at: minuteAt(10),
        lineId: "line-10",
        quote: "red",
        message: RED_PLEASE,
        recordedBy: RECORDER,
        title: "Which colour for the door",
        question: "Paint the door red or keep it green?",
        options: [
          { label: "Red", value: "red" },
          { label: "Keep green", value: "green" },
        ],
        option: "red",
        questionShownBefore: true,
        saidBefore: "ask#412 is open: red or green?",
      },
    });
  });

  test("an ask without options keeps his words as the message", () => {
    const open = ask({ options: undefined });
    const verdict = judge(open, "paint it blue", undefined, [fromApp("No, paint it blue.", 10)]);
    expect(verdict).toMatchObject({ accepted: true, payload: { message: "paint it blue" } });
  });

  test("a yes typed before the ask existed is refused", () => {
    const verdict = judge(approval(), "yes, merge it", "approve", [fromApp("yes, merge it", 4)]);
    expect(verdict).toMatchObject({ accepted: false, refusal: "words-too-old" });
  });

  test("a yes typed before the ask was last changed is refused", () => {
    const edited = approval({
      metadata: { editHistory: [{ editedAt: minuteAt(8) }, { editedAt: minuteAt(12) }] },
    });
    const lines = [fromApp("yes, merge it", 10)];
    expect(answerableSince(edited).toISOString()).toBe(minuteAt(12));
    expect(judge(edited, "yes, merge it", "approve", lines)).toMatchObject({
      accepted: false,
      refusal: "words-too-old",
    });
    expect(judge(approval(), "yes, merge it", "approve", lines).accepted).toBe(true);
  });

  test("an ask whose creation time cannot be read accepts nothing", () => {
    const broken = approval({ createdAt: "not a time" });
    expect(judge(broken, "yes, merge it", "approve", [fromApp("yes, merge it", 10)])).toMatchObject(
      { accepted: false }
    );
  });

  test("a quote that is itself a question does not answer a direction ask", () => {
    const line = fromApp("Okay, can we proceed?", 10);
    expect(judge(ask(), "Okay, can we proceed?", "red", [line])).toMatchObject({
      accepted: false,
      refusal: "words-are-a-question",
    });
  });

  test.each(["proceed", "Okay, go ahead.", "yes", "Sure, do it"])(
    'a bare "%s" picks no option that is not a yes',
    (words) => {
      expect(judge(ask(), words, "red", [fromApp(words, 10)])).toMatchObject({
        accepted: false,
        refusal: NO_OPTION,
      });
      expect(
        judge(ask({ options: undefined }), words, undefined, [fromApp(words, 10)])
      ).toMatchObject({
        accepted: false,
        refusal: NO_OPTION,
      });
    }
  );

  test("a bare yes is taken for the approving option, and not for the declining one", () => {
    const lines = [fromApp("Yes.", 10)];
    expect(judge(approval(), "Yes.", "approve", lines)).toMatchObject({
      accepted: true,
      payload: { option: "approve", chosen: "approve" },
    });
    expect(judge(approval(), "Yes.", "decline", lines).accepted).toBe(false);
    expect(judge(approval({ options: undefined }), "Yes.", undefined, lines).accepted).toBe(true);
  });

  test("an ask with options needs the option named, and it must be one of them", () => {
    const lines = [fromApp(RED_PLEASE, 10)];
    for (const option of [undefined, "blue"]) {
      expect(judge(ask(), "Make it red", option, lines)).toMatchObject({
        accepted: false,
        refusal: NO_OPTION,
      });
    }
    expect(judge(ask(), "Make it red", "Red", lines).accepted).toBe(true);
  });

  test("a chat without a file is refused", () => {
    const verdict = judgeTypedAnswer(ask(), { chat: CHAT, quote: "red", option: "red" }, null, "r");
    expect(verdict).toMatchObject({ accepted: false, refusal: "no-chat-file" });
  });

  test("when the chat had not named the ask, the answer is accepted and marked", () => {
    const said = chatSaid("Red or green for the door?", 8);
    const verdict = judge(ask(), "red", "red", [said, fromApp(RED_PLEASE, 10)]);
    expect(verdict).toMatchObject({ accepted: true, inChat: { questionShownBefore: false } });
  });
});

describe("namesTheAsk", () => {
  test.each([
    ["its number", "See ask#412.", true],
    ["a longer number", "See ask#4123.", false],
    ["its id in a link", "[the ask](minsky://ask/5F0C1D2E-0000-4000-8000-0000000000AA)", true],
    ["its title", "Open: \u201cWhich colour  for the door\u201d", true],
    ["its own words for it", "Which colour do you want?", false],
  ])("%s", (_what, said, expected) => {
    expect(namesTheAsk(ask(), [said])).toBe(expected);
  });
});

describe("onlyAgrees", () => {
  test.each([
    ["yes", true],
    ["OK, go ahead then.", true],
    ["yes, merge it", false],
    ["red", false],
    ["...", false],
  ])("%p", (words, expected) => {
    expect(onlyAgrees(words)).toBe(expected);
  });
});
