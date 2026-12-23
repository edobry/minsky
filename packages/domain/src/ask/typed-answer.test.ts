import { describe, expect, test } from "bun:test";

import { chatSaid, fromApp, fromTerminal, minuteAt } from "../principal-words/fixtures";
import { answerableSince, judgeTypedAnswer, namesTheAsk } from "./typed-answer";
import { onlyAgrees, readTheMessage } from "./typed-words-meaning";
import type { Ask, AskOption } from "./types";

const CHAT = "0a1b2c3d-chat";
const RECORDER = "com.anthropic.claude-code:conv:recorder";
const RED_PLEASE = "Make it red, please.";
const OPENING = fromTerminal("Please look at the build.", 0);

const QUESTION = "words-are-a-question";
const NO_CLEAR_YES = "words-are-no-clear-yes";
const OTHER_OPTION = "words-name-another-option";
const NO_OPTION = "words-pick-no-option";
const ACCEPT = "accept";
const MERGE_BARE = "merge? (no options)";
const MERGE_OR_DEPLOY = "merge, deploy or not";
const ALL_OR_SOME = "all, some or none";
const SHIP_OR_DROP = "ship, later or drop";
const CAN_WE = "Okay, can we proceed?";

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

/** The made-up asks of the table below, by a short name. */
const ASKS: Record<string, Ask> = {
  "merge?": approval(),
  [MERGE_BARE]: approval({ options: undefined }),
  [MERGE_OR_DEPLOY]: approval({
    options: [
      { label: "Merge", value: "approve" },
      { label: "Merge and deploy", value: "merge-and-deploy" },
      { label: "Do not merge", value: "decline" },
    ],
  }),
  [ALL_OR_SOME]: approval({
    title: "Delete the old copies",
    question: "Delete all 290 old copies, only the 199 with a finished task, or none?",
    options: [
      { label: "Yes, all 290 after the check (recommended)", value: "approve" },
      { label: "Only the 199 with a finished task", value: "finished-only" },
      { label: "Leave them", value: "decline" },
    ],
  }),
  "red or green": ask(),
  "which size": ask({
    title: "Which size for the sign",
    question: "Small, medium or large?",
    options: [
      { label: "Small", value: "small" },
      { label: "Medium", value: "medium" },
      { label: "Large", value: "large" },
    ],
  }),
  [SHIP_OR_DROP]: ask({
    title: "What to do with the sign",
    question: "Ship it now, next week, or drop it?",
    options: [
      { label: "Yes, ship it", value: "yes" },
      { label: "Ship next week", value: "later" },
      { label: "Drop it", value: "drop" },
    ],
  }),
};

/** Made-up messages, the option an agent names for them, and what must come of it. */
const TABLE: [message: string, askName: string, option: string | undefined, expected: string][] = [
  // An approval: only a clear yes opens it.
  ["yes", "merge?", "approve", ACCEPT],
  ["Yes.", "merge?", "approve", ACCEPT],
  ["yes, merge it", "merge?", "approve", ACCEPT],
  ["ok go ahead", "merge?", "approve", ACCEPT],
  ["Sure, do it", "merge?", "approve", ACCEPT],
  ["merge it", "merge?", "approve", ACCEPT],
  ["approved", "merge?", "approve", ACCEPT],
  ["lgtm, ship it", "merge?", "approve", ACCEPT],
  ["no", "merge?", "approve", NO_CLEAR_YES],
  ["No.", "merge?", "approve", NO_CLEAR_YES],
  ["no, don't", "merge?", "approve", NO_CLEAR_YES],
  ["not yet", "merge?", "approve", NO_CLEAR_YES],
  ["wait", "merge?", "approve", NO_CLEAR_YES],
  ["stop", "merge?", "approve", NO_CLEAR_YES],
  ["maybe", "merge?", "approve", NO_CLEAR_YES],
  ["don't merge it", "merge?", "approve", NO_CLEAR_YES],
  ["No, do not merge it yet", "merge?", "approve", OTHER_OPTION],
  ["No, I would not merge it yet", "merge?", "approve", NO_CLEAR_YES],
  ["yes but only the first", "merge?", "approve", NO_CLEAR_YES],
  ["yes, if the build is green", "merge?", "approve", NO_CLEAR_YES],
  ["yes, after the review lands", "merge?", "approve", NO_CLEAR_YES],
  ["I was at the shop yesterday", "merge?", "approve", NO_CLEAR_YES],
  ["hmm, let me think", "merge?", "approve", NO_CLEAR_YES],
  ["sure?", "merge?", "approve", QUESTION],
  ["ok can we proceed?", "merge?", "approve", QUESTION],
  ["ok can we proceed", "merge?", "approve", QUESTION],
  [CAN_WE, "merge?", "approve", QUESTION],
  ["Should I merge it", "merge?", "approve", QUESTION],
  ["yes. Did the build pass?", "merge?", "approve", QUESTION],
  ["2", "merge?", "approve", OTHER_OPTION],
  ["the second one", "merge?", "approve", OTHER_OPTION],
  ["Do not merge", "merge?", "approve", OTHER_OPTION],
  // The refusing option of an approval.
  ["no", "merge?", "decline", ACCEPT],
  ["no, don't", "merge?", "decline", ACCEPT],
  ["2", "merge?", "decline", ACCEPT],
  ["the second one", "merge?", "decline", ACCEPT],
  ["do not merge", "merge?", "decline", ACCEPT],
  ["yes", "merge?", "decline", NO_OPTION],
  ["no, unless the build is green", "merge?", "decline", NO_OPTION],
  // An approval without options.
  ["yes", MERGE_BARE, undefined, ACCEPT],
  ["Yes.", MERGE_BARE, undefined, ACCEPT],
  ["no", MERGE_BARE, undefined, NO_CLEAR_YES],
  ["yes but only the first", MERGE_BARE, undefined, NO_CLEAR_YES],
  ["sure?", MERGE_BARE, undefined, QUESTION],
  ["ok can we proceed?", MERGE_BARE, undefined, QUESTION],
  // An approval with two options that allow something.
  ["yes", MERGE_OR_DEPLOY, "approve", NO_OPTION],
  ["yes, merge and deploy", MERGE_OR_DEPLOY, "merge-and-deploy", ACCEPT],
  ["yes, merge and deploy", MERGE_OR_DEPLOY, "approve", OTHER_OPTION],
  // A remark in brackets on a label names nothing.
  ["go ahead with the finished ones, as you recommended", ALL_OR_SOME, "finished-only", ACCEPT],
  ["go ahead with the finished ones, as you recommended", ALL_OR_SOME, "approve", OTHER_OPTION],
  ["yes, as recommended", ALL_OR_SOME, "approve", NO_OPTION],
  // A choice: the message must name the option.
  ["red", "red or green", "red", ACCEPT],
  [RED_PLEASE, "red or green", "red", ACCEPT],
  ["1", "red or green", "red", ACCEPT],
  ["the first one", "red or green", "red", ACCEPT],
  ["yes", "red or green", "red", NO_OPTION],
  ["proceed", "red or green", "red", NO_OPTION],
  ["Okay, go ahead.", "red or green", "red", NO_OPTION],
  ["not red", "red or green", "red", NO_OPTION],
  ["red, but only the frame", "red or green", "red", NO_OPTION],
  ["Keep it green", "red or green", "red", OTHER_OPTION],
  ["not green, red", "red or green", "red", OTHER_OPTION],
  ["2", "red or green", "red", OTHER_OPTION],
  ["the second one", "red or green", "red", OTHER_OPTION],
  ["red or green?", "red or green", "red", QUESTION],
  ["2", "red or green", "green", ACCEPT],
  ["the second one", "red or green", "green", ACCEPT],
  ["the latter", "red or green", "green", ACCEPT],
  ["keep green", "red or green", "green", ACCEPT],
  ["medium", "which size", "medium", ACCEPT],
  ["option 2", "which size", "medium", ACCEPT],
  ["the second one", "which size", "medium", ACCEPT],
  ["3", "which size", "large", ACCEPT],
  ["the last one", "which size", "large", ACCEPT],
  ["yes", "which size", "medium", NO_OPTION],
  ["I have 2 more things to say about the sign", "which size", "medium", NO_OPTION],
  // A yes among three options names none of them.
  ["yes", SHIP_OR_DROP, "yes", NO_OPTION],
  ["yes, ship it", SHIP_OR_DROP, "yes", ACCEPT],
  ["ship next week", SHIP_OR_DROP, "yes", OTHER_OPTION],
];

const optionOf = (a: Ask, value: string | undefined): AskOption | undefined =>
  a.options?.find((option) => option.value === value);

describe("readTheMessage", () => {
  test("the table holds at least 40 made-up messages", () => {
    expect(TABLE.length).toBeGreaterThanOrEqual(40);
  });

  test.each(TABLE)('"%s" on %s, recorded as %p: %s', (message, askName, option, expected) => {
    const a = ASKS[askName] as Ask;
    const reading = readTheMessage(a, optionOf(a, option), message);
    expect(reading.ok ? ACCEPT : reading.refusal).toBe(expected);
    if (!reading.ok) expect(reading.why).toContain("Ask him once more, in one line.");
  });

  test("no message that holds a no is ever read as an approval", () => {
    const a = approval();
    const open = approval({ options: undefined });
    for (const words of ["no", "No.", "no, don't", "nope", "not yet", "don't", "no thanks, ok"]) {
      expect(readTheMessage(a, optionOf(a, "approve"), words).ok).toBe(false);
      expect(readTheMessage(open, undefined, words).ok).toBe(false);
    }
  });
});

const judge = (a: Ask, quote: string, option: string | undefined, lines: unknown[]) =>
  judgeTypedAnswer(a, { chat: CHAT, quote, option }, [[OPENING, ...lines]], RECORDER);

describe("judgeTypedAnswer", () => {
  test("his typed pick is recorded, with the ask and his words side by side", () => {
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

  // The excerpt only finds the message. What counts is the message.
  test.each([
    [CAN_WE, "Okay, can we proceed", "red", ask(), QUESTION],
    [CAN_WE, "Okay", "approve", approval(), QUESTION],
    ["Should I merge it?", "merge it", "approve", approval(), QUESTION],
    ["No, do not merge it yet", "merge it", "approve", approval(), OTHER_OPTION],
    ["No, I would not merge it yet", "merge it", "approve", approval(), NO_CLEAR_YES],
    ["Don't merge it", "merge it", "approve", approval(), NO_CLEAR_YES],
    ["yes, but only the first", "yes", "approve", approval(), NO_CLEAR_YES],
    ["No.", "No.", "approve", approval(), NO_CLEAR_YES],
    ["Keep it green", "Keep it green", "red", ask(), OTHER_OPTION],
  ])('he typed "%s", the recorder quotes "%s" for %p: refused', (typed, quote, option, a, why) => {
    expect(judge(a, quote, option, [fromApp(typed, 10)])).toMatchObject({
      accepted: false,
      refusal: why,
    });
  });

  test("a quote matches whole words only", () => {
    const lines = [fromApp("I merged the other one yesterday", 10)];
    expect(judge(approval(), "yes", "approve", lines)).toMatchObject({
      accepted: false,
      refusal: "words-not-found",
    });
  });

  test("an ask without options keeps his whole message, not the excerpt", () => {
    const open = ask({ options: undefined });
    const verdict = judge(open, "paint it blue", undefined, [fromApp("No, paint it blue.", 10)]);
    expect(verdict).toMatchObject({ accepted: true, payload: { message: "No, paint it blue." } });
  });

  test("an approval without options is stored in the form the approval readers accept", () => {
    const open = approval({ options: undefined });
    expect(judge(open, "Yes.", undefined, [fromApp("Yes.", 10)])).toMatchObject({
      accepted: true,
      payload: { approved: true },
    });
    expect(
      judge(open, "merge", undefined, [fromApp("I would rather not merge", 10)])
    ).toMatchObject({ accepted: false, refusal: NO_CLEAR_YES });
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
    expect(judge(ask({ options: undefined }), "Make it red", "red", lines)).toMatchObject({
      accepted: false,
      refusal: NO_OPTION,
    });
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

  test("a long message is kept around the quoted words and marked as cut", () => {
    const long = `${"The sign looks fine to me. ".repeat(120)}Make it red, then. ${"x ".repeat(900)}`;
    const verdict = judge(ask(), "Make it red", "red", [
      chatSaid("b".repeat(900), 8),
      fromApp(long, 10),
    ]);
    if (!verdict.accepted) throw new Error(verdict.why);
    expect(verdict.inChat.messageCut).toBe(true);
    expect(verdict.inChat.message).toContain("Make it red, then.");
    expect(verdict.inChat.message.length).toBeLessThanOrEqual(2000);
    expect(verdict.inChat.saidBeforeCut).toBe(true);
    const short = judge(ask(), "red", "red", [fromApp(RED_PLEASE, 10)]);
    if (!short.accepted) throw new Error(short.why);
    expect(short.inChat.messageCut).toBeUndefined();
    expect(short.inChat.saidBeforeCut).toBeUndefined();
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
