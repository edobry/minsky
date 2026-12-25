import { describe, expect, test } from "bun:test";

import {
  chatSaid,
  chatWorks,
  enqueued,
  fromApp,
  fromTerminal,
  marked,
  minuteAt,
  overAtTheEnd,
  overMidTurn,
} from "../principal-words/fixtures";
import { namesTheAsk } from "./ask-naming";
import { answerableSince, judgeTypedAnswer } from "./typed-answer";
import { onlyAgrees, readTheMessage } from "./typed-words-meaning";
import type { Ask, AskOption } from "./types";

const ASK_ONCE_MORE = "Ask him once more, in one line.";
const CHAT = "0a1b2c3d-chat";
const RECORDER = "com.anthropic.claude-code:conv:recorder";
const RED_PLEASE = "Make it red, please.";
const OPENING = fromTerminal("Please look at the build.", 0);

const QUESTION = "words-are-a-question";
const NO_CLEAR_YES = "words-are-no-clear-yes";
const OTHER_OPTION = "words-name-another-option";
const NO_OPTION = "words-pick-no-option";
const ACCEPT = "accept";
const MAYBE_NOT_SHOWN = "list-maybe-not-shown";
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
    if (!reading.ok) expect(reading.why).toContain(ASK_ONCE_MORE);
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

describe("a reply with numbered parts", () => {
  const ID = (n: number) => `5f0c1d2e-0000-4000-8000-00000000000${n}`;
  const door = approval({ id: ID(1), shortId: "ask#401" });
  const windowAsk = approval({ id: ID(2), shortId: "ask#402", title: "Merge the window change" });
  const colour = ask({ id: ID(3), shortId: "ask#403" });
  const QUESTIONS = [
    "Three things to decide:",
    "",
    `1. Merge the door change? ([the ask](minsky://ask/${ID(1)}))`,
    "2. Merge the window change? (ask#402)",
    "3. Which colour for the door? (ask#403)",
  ].join("\n");
  const ON_LINES = "1. yes\n2. no\n3. the second one";
  const IN_SENTENCES = "1. Yes. 2. No. 3. The second one.";
  const OTHER_LIST = "Next steps:\n1. Build it\n2. Ship it";
  const TWO_LISTS = "two-numbered-lists";

  /** The reply typed after the chat's questions, with anything else said between them. */
  const typed = (reply: string, between: unknown[] = [], questions = QUESTIONS) => [
    [OPENING, chatSaid(questions, 6), ...between, fromApp(reply, 10)],
  ];
  const judgePart = (
    a: Ask,
    option: string | undefined,
    files: unknown[][],
    last: Ask | undefined = colour
  ) => judgeTypedAnswer(a, { chat: CHAT, quote: "yes", option }, files, RECORDER, last);
  const refusalOf = (...call: Parameters<typeof judgePart>): string => {
    const verdict = judgePart(...call);
    return verdict.accepted ? ACCEPT : verdict.refusal;
  };

  test("a message he typed between the questions and the reply: nothing is stored", () => {
    // His numbers may then answer something that was asked later, without numbers.
    const between = [fromApp("One moment, I am reading it.", 7), chatSaid("Take your time.", 8)];
    const files = typed(ON_LINES, between);
    expect(refusalOf(door, "approve", files)).toBe("he-wrote-in-between");
    expect(refusalOf(colour, "green", files)).toBe("he-wrote-in-between");
    const verdict = judgePart(door, "approve", files);
    expect(verdict.accepted ? "" : verdict.why).toContain(ASK_ONCE_MORE);
    // What the chat says in between, without a numbered list, changes nothing.
    const chatOnly = typed(ON_LINES, [chatSaid("Take your time.", 8)]);
    expect(refusalOf(door, "approve", chatOnly)).toBe(ACCEPT);
  });

  test.each([
    ["on lines of its own", ON_LINES, "yes"],
    ["in sentences", IN_SENTENCES, "Yes."],
    // The first acceptance test of the task, in its own words.
    ["on one line", "1. yes 2. no 3. the second one", "yes"],
  ])("each part %s answers the question with its number", (_how, reply, first) => {
    const files = typed(reply);
    expect(judgePart(door, "approve", files)).toMatchObject({
      accepted: true,
      payload: { option: "approve", chosen: "approve" },
      inChat: {
        quote: "yes",
        message: reply,
        option: "approve",
        questionShownBefore: true,
        part: {
          number: 1,
          text: first,
          question: `Merge the door change? ([the ask](minsky://ask/${ID(1)}))`,
        },
      },
    });
    // The second part says no: it is never stored as the approval, and it is stored as the decline.
    expect(refusalOf(windowAsk, "approve", files)).toBe(NO_CLEAR_YES);
    expect(judgePart(windowAsk, "decline", files)).toMatchObject({
      accepted: true,
      payload: { option: "decline", chosen: "decline" },
      inChat: { part: { number: 2 } },
    });
    expect(judgePart(colour, "green", files)).toMatchObject({
      accepted: true,
      payload: { option: "green", chosen: "green" },
      inChat: { message: reply, part: { number: 3 } },
    });
    expect(refusalOf(colour, "red", files)).toBe(OTHER_OPTION);
  });

  test("a number on one line that may belong to the words before it: nothing for any part", () => {
    const files = typed("1. yes I pick number 2. ok 3. the second one");
    for (const [a, option] of [
      [door, "approve"],
      [windowAsk, "decline"],
      [colour, "green"],
    ] as const) {
      expect(refusalOf(a, option, files)).toBe("reply-split-unclear");
    }
  });

  test("another message of the chat with its own numbered list in between: nothing is stored", () => {
    const files = typed(ON_LINES, [chatSaid(OTHER_LIST, 7)]);
    expect(refusalOf(door, "approve", files)).toBe(TWO_LISTS);
    expect(refusalOf(windowAsk, "decline", files)).toBe(TWO_LISTS);
    expect(refusalOf(colour, "green", files)).toBe(TWO_LISTS);
  });

  test.each([
    ["(1) (2) on one line", "(1) Delete the old branch? (2) Drop the log table?"],
    ["(1) (2), with no question mark", "To confirm: (1) delete the old branch, (2) drop the log."],
    ["Q1: Q2:", "Q1: Delete the old branch\nQ2: Drop the log table"],
    ["#1 #2", "#1 Delete the old branch\n#2 Drop the log table"],
    ["a) b)", "a) Delete the old branch\nb) Drop the log table"],
    ["first, second", "First, I delete the old branch. Second, I drop the log table."],
    ["one plain question", "Shall I delete the old branch and drop the log table?"],
  ])("a later message of the chat he may have answered (%s): nothing is stored", (_how, later) => {
    const files = typed(ON_LINES, [chatSaid(later, 7), chatSaid("Take your time.", 8)]);
    for (const [a, option] of [
      [door, "approve"],
      [windowAsk, "decline"],
      [colour, "green"],
    ] as const) {
      expect(refusalOf(a, option, files)).toBe("later-message-may-be-meant");
    }
    const verdict = judgePart(door, "approve", files);
    expect(verdict.accepted ? "" : verdict.why).toContain("later message");
    expect(verdict.accepted ? "" : verdict.why).toContain(ASK_ONCE_MORE);
  });

  test("questions in a text without a stop reason tie nothing", () => {
    const line = {
      ...chatSaid(QUESTIONS, 6),
      message: {
        role: "assistant",
        stop_reason: null,
        content: [{ type: "text", text: QUESTIONS }],
      },
    };
    const files = [[OPENING, line, fromApp(ON_LINES, 10)]];
    expect(refusalOf(door, "approve", files)).toBe(MAYBE_NOT_SHOWN);
  });

  test("a numbered list another chat sent in between counts; text he never saw does not", () => {
    const otherChat = { fromConnector: true, textNotTyped: true };
    const fromOtherChat = fromApp(OTHER_LIST, 7, otherChat);
    expect(refusalOf(door, "approve", typed(ON_LINES, [fromOtherChat]))).toBe(MAYBE_NOT_SHOWN);
    // A list another chat sent holds no questions either, though it names the asks.
    const askedByOther = [[OPENING, fromApp(QUESTIONS, 6, otherChat), fromApp(ON_LINES, 10)]];
    expect(refusalOf(door, "approve", askedByOther)).toBe(MAYBE_NOT_SHOWN);
    // Nor does a note the chat wrote beside a tool call: whether the app showed it is not known.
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
    expect(refusalOf(door, "approve", typed(ON_LINES, [note(OTHER_LIST, 7)]))).toBe(
      MAYBE_NOT_SHOWN
    );
    const askedInANote = [[OPENING, note(QUESTIONS, 6), fromApp(ON_LINES, 10)]];
    expect(refusalOf(door, "approve", askedInANote)).toBe(MAYBE_NOT_SHOWN);
    const verdict = judgePart(door, "approve", askedInANote);
    expect(verdict.accepted ? "" : verdict.why).toContain(ASK_ONCE_MORE);
    const skillText = marked(OTHER_LIST, 7, { origin: { kind: "human" }, isMeta: true });
    expect(refusalOf(door, "approve", typed(ON_LINES, [skillText]))).toBe(ACCEPT);
    // A message without a list between the questions and the reply changes nothing.
    expect(refusalOf(door, "approve", typed(ON_LINES, [chatSaid("Still working.", 7)]))).toBe(
      ACCEPT
    );
  });

  test('"1. yes, unless it costs something" stores nothing', () => {
    const files = typed("1. yes, unless it costs something");
    expect(refusalOf(door, "approve", files, undefined)).toBe(NO_CLEAR_YES);
  });

  test("a reply without digits that keeps the order stays refused", () => {
    const files = typed("yes, yes, no, the second");
    expect(refusalOf(door, "approve", files)).toBe(OTHER_OPTION);
    expect(refusalOf(windowAsk, "decline", files)).toBe(NO_OPTION);
    expect(refusalOf(colour, "green", files)).toBe(NO_OPTION);
  });

  test("a numbered part with no numbered question before it stores nothing", () => {
    const files = typed("1. yes", [], "Merge the door change? It is ask#401.");
    expect(refusalOf(door, "approve", files, undefined)).toBe("no-numbered-questions");
    // A bare number is still one message, and names the option at that place.
    const bare = [[OPENING, fromApp("1", 10)]];
    expect(
      judgeTypedAnswer(door, { chat: CHAT, quote: "1", option: "approve" }, bare, RECORDER)
    ).toMatchObject({ accepted: true, payload: { option: "approve" } });
  });

  test("the reason says which part was read, and what to do next", () => {
    const verdict = judgePart(windowAsk, "approve", typed(ON_LINES));
    if (verdict.accepted) throw new Error("expected a refusal");
    expect(verdict.why).toContain("part 2 of his numbered reply");
    expect(verdict.why).toContain(ASK_ONCE_MORE);
  });

  test("a long reply is kept around the part that answered, and an answer in free words is the part", () => {
    const name = ask({
      id: ID(4),
      shortId: "ask#404",
      title: "What to call the gate",
      options: undefined,
    });
    // The answer in free words is not the last part: where free words end cannot be told.
    const questions = [
      "1. Merge the door change? (ask#401)",
      "2. What to call the gate? (ask#404)",
      "3. Merge the window change? (ask#402)",
    ].join("\n");
    const thanks = "and thanks for the careful work ".repeat(90);
    const reply = `1. yes ${thanks}\n2. Harbour gate\n3. no`;
    const verdict = judgePart(name, undefined, typed(reply, [], questions), windowAsk);
    const asLast = typed("1. yes\n2. Harbour gate", [], questions);
    expect(refusalOf(name, undefined, asLast, undefined)).toBe("words-around-the-parts");
    if (!verdict.accepted) throw new Error(verdict.why);
    expect(verdict.payload).toEqual({ message: "Harbour gate" });
    expect(verdict.inChat.messageCut).toBe(true);
    expect(verdict.inChat.message).toContain("2. Harbour gate");
    expect(verdict.inChat.part).toMatchObject({ number: 2, text: "Harbour gate" });
  });
});

describe("a message that waited while the chat was busy", () => {
  const NOT_SEEN = "question-not-shown-when-typed";
  const door = approval({ id: "5f0c1d2e-0000-4000-8000-000000000001", shortId: "ask#401" });
  const gate = approval({
    id: "5f0c1d2e-0000-4000-8000-000000000002",
    shortId: "ask#402",
    title: "Merge the gate change",
  });
  const listOf = (a: Ask) => `1. ${a.title}? (${a.shortId})\n2. Which colour for it? (ask#499)`;
  const oneOf = (a: Ask) => `${a.title}? (${a.shortId})`;
  const HAND_OVERS: [string, (reply: string) => unknown[]][] = [
    ["in the middle of a turn", (reply) => overMidTurn(reply, 7, 10)],
    ["at the end of a turn, in a terminal", (reply) => overAtTheEnd(reply, 10)],
    ["at the end of a turn, in the app", (reply) => overAtTheEnd(reply, 10, "sdk")],
  ];
  /** Asked for the door at minute 6, typed at 7, asked for the gate at 9, handed over at 10. */
  const chat = (
    ask: (a: Ask) => string,
    reply: string,
    over: (reply: string) => unknown[],
    first: unknown = chatSaid(ask(door), 6)
  ) => [
    [
      OPENING,
      first,
      enqueued(reply, 7),
      chatWorks(8),
      chatSaid(ask(gate), 9),
      ...over(reply),
      chatSaid("Understood.", 11),
    ],
  ];
  const outcome = (a: Ask, files: unknown[][]): string => {
    const request = { chat: CHAT, quote: "yes", option: "approve" };
    const verdict = judgeTypedAnswer(a, request, files, RECORDER, undefined, []);
    return verdict.accepted ? ACCEPT : verdict.refusal;
  };
  /** A note beside a tool call: whether the app showed it is not known. */
  const note = (text: string) => ({
    ...chatSaid(text, 6),
    message: { role: "assistant", stop_reason: "tool_use", content: [{ type: "text", text }] },
  });

  test.each(HAND_OVERS)(
    "a numbered reply handed over %s answers the list he had seen",
    (_h, over) => {
      const reply = "1. yes\n2. no";
      const files = chat(listOf, reply, over);
      expect(outcome(gate, files)).toBe("ask-not-named");
      expect(outcome(door, files)).toBe(ACCEPT);
      // The list he had seen may not have been shown to him: nothing is tied to either.
      const unsure = chat(listOf, reply, over, note(listOf(door)));
      expect(outcome(door, unsure)).toBe(MAYBE_NOT_SHOWN);
      expect(outcome(gate, unsure)).toBe(MAYBE_NOT_SHOWN);
    }
  );

  test("the refusal says that a tool call of the chat counts as going on (mt#6244)", () => {
    const files = chat(oneOf, "yes", (reply) => overAtTheEnd(reply, 10, "sdk"));
    const request = { chat: CHAT, quote: "yes", option: "approve" };
    const verdict = judgeTypedAnswer(gate, request, files, RECORDER, undefined, []);
    expect(verdict.accepted ? ACCEPT : verdict.why).toContain(
      "and the chat went on before it was handed over (a tool call counts too)."
    );
  });

  test.each(HAND_OVERS)(
    "a bare yes handed over %s answers the question he had seen",
    (_h, over) => {
      const files = chat(oneOf, "yes", over);
      expect(outcome(gate, files)).toBe(NOT_SEEN);
      expect(outcome(door, files)).toBe(ACCEPT);
      const unsure = chat(oneOf, "yes", over, note(oneOf(door)));
      expect(outcome(door, unsure)).toBe(NOT_SEEN);
      expect(outcome(gate, unsure)).toBe(NOT_SEEN);
    }
  );

  test("without a usable time of typing nothing is stored, and the reason says so", () => {
    for (const [ask, reply] of [
      [listOf, "1. yes\n2. no"],
      [oneOf, "yes"],
    ] as const) {
      const files = [[OPENING, chatSaid(ask(door), 6), ...overAtTheEnd(reply, 10)]];
      expect(outcome(door, files)).toBe("typing-time-not-known");
    }
    const files = [[OPENING, chatSaid(oneOf(door), 6), ...overAtTheEnd("yes", 10)]];
    const request = { chat: CHAT, quote: "yes", option: "approve" };
    const verdict = judgeTypedAnswer(door, request, files, RECORDER);
    expect(verdict.accepted ? "" : verdict.why).toContain("when he typed it");
    expect(verdict.accepted ? "" : verdict.why).toContain(ASK_ONCE_MORE);
  });

  test("typed while the chat was idle, it is read as before", () => {
    const idle = [[OPENING, chatSaid("Shall I merge it?", 6), fromApp("yes", 7)]];
    expect(outcome(door, idle)).toBe(ACCEPT);
    // The app sends every message through the queue, also when nothing keeps it waiting.
    const quick = [enqueued("yes", 7), ...overAtTheEnd("yes", 7, "sdk")];
    expect(outcome(door, [[OPENING, chatSaid("Shall I merge it?", 6), ...quick]])).toBe(ACCEPT);
  });

  test("a yes typed before the ask was filed is too old, though handed over later", () => {
    const later = approval({ createdAt: minuteAt(8) });
    const files = chat(oneOf, "yes", (reply) => overAtTheEnd(reply, 10));
    expect(outcome(later, files)).toBe("words-too-old");
  });
});

describe("namesTheAsk", () => {
  test.each([
    ["its number", "See ask#412.", true],
    ["a longer number", "See ask#4123.", false],
    ["its id in a link", "[the ask](minsky://ask/5F0C1D2E-0000-4000-8000-0000000000AA)", true],
    ["its title", "Open: \u201cWhich colour  for the door\u201d", true],
    ["its own words for it", "Which colour do you want?", false],
    ["its title inside a longer word", "Which colour for the doorway?", false],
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
