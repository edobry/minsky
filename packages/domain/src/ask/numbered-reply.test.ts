/** A reply with numbered parts, and which numbered question each part answers. All texts are made up. */
import { describe, expect, test } from "bun:test";

import {
  asksNamedIn,
  numberedQuestions,
  readNumberedReply,
  splitNumberedReply,
} from "./numbered-reply";
import type { Ask } from "./types";

const UNCLEAR = "unclear";
const ONE_MESSAGE = "one message";

/** The parts a text is split into, or why it is not split. */
function partsOf(text: string): string[] | typeof UNCLEAR | typeof ONE_MESSAGE {
  const split = splitNumberedReply(text);
  if (!split.numbered) return ONE_MESSAGE;
  return split.clear ? split.parts.map((part) => part.text) : UNCLEAR;
}

describe("splitNumberedReply", () => {
  test.each([
    ["1. Yes. 2. No. 3. The second one.", ["Yes.", "No.", "The second one."]],
    ["1. yes\n2. no\n3. the second one", ["yes", "no", "the second one"]],
    ["1) yes\n2) no", ["yes", "no"]],
    ["1: yes\n2: no", ["yes", "no"]],
    ["  1. yes\n  2. no", ["yes", "no"]],
    ["Hi,\n1. yes\n2. no", ["yes", "no"]],
    ["1. yes, unless it costs something", ["yes, unless it costs something"]],
    ["1. yes! 2. no? 3. red", ["yes!", "no?", "red"]],
    // A number in the middle of a sentence starts no part when the count does not go on from it.
    ["1. Take option 2. Then go on\n2. yes", ["Take option 2. Then go on", "yes"]],
    // A decimal, a version and a time start no part: no space follows their mark.
    [
      "1. It takes 1.5 hours\n2. v2.1 is fine, at 3:30",
      ["It takes 1.5 hours", "v2.1 is fine, at 3:30"],
    ],
    ["1.\n2. yes", ["", "yes"]],
  ])("%j is split at its numbers", (text, parts) => {
    expect(partsOf(text)).toEqual(parts);
  });

  test.each([
    "yes",
    "2",
    "1.",
    "2. the green one",
    "It takes 1.5 hours. Then v2.1 ships.",
    "yes, yes, no, the second",
    "Take option 1. Thanks",
    "option 2) please",
  ])("%j has no numbered parts and is read as one message", (text) => {
    expect(partsOf(text)).toBe(ONE_MESSAGE);
  });

  test.each([
    // The nearest refused case to a reply on separate lines: the count goes on inside a line.
    "1. yes 2. no 3. the second one",
    "Sure: 1. yes 2. no",
    "1. yes\n2. I would take 3. over the rest",
    "1. yes\n3. no",
    "1. yes\n2. no\n1. and this",
    "2. no\n3. yes",
  ])("%j can be split in more than one way, or does not count from 1", (text) => {
    const split = splitNumberedReply(text);
    expect(partsOf(text)).toBe(UNCLEAR);
    expect(split.numbered && !split.clear ? split.why.length : 0).toBeGreaterThan(20);
  });

  test("keeps the words before the first number and where each part stands", () => {
    const text = "Hi,\n1. yes\n2. no";
    const split = splitNumberedReply(text);
    if (!split.numbered || !split.clear) throw new Error("expected a clear numbered reply");
    expect(split.lead).toBe("Hi,\n");
    expect(split.parts.map((part) => part.number)).toEqual([1, 2]);
    expect(text.slice(split.parts[1]?.at).trim()).toBe("no");
  });
});

describe("numberedQuestions", () => {
  test("reads one numbered list, each question with the lines that belong to it", () => {
    const text = [
      "Two things:",
      "",
      "1. **Merge the door change?** It is green.",
      "   More on it: ask#412",
      "2. Paint it red?",
      "",
      "Thanks.",
    ].join("\n");
    expect(numberedQuestions(text)).toEqual([
      "**Merge the door change?** It is green. More on it: ask#412",
      "Paint it red?",
    ]);
  });

  test.each([
    ["two lists", "Done:\n1. the build\n2. the test\n\nOpen:\n1. Merge it?\n2. Paint it?"],
    ["a list that skips a number", "1. Merge it?\n3. Paint it?"],
    ["a list that does not start at 1", "2. Merge it?\n3. Paint it?"],
  ])("%s is not one list", (_what, text) => {
    expect(numberedQuestions(text)).toBeNull();
  });
});

describe("asksNamedIn", () => {
  test("finds short numbers and links, each ask once", () => {
    const id = "5f0c1d2e-0000-4000-8000-000000000001";
    const text = `See ask#412 and ask#412 again, [here](minsky://ask/${id}) or https://cockpit.example/ask/${id}.`;
    expect(asksNamedIn(text)).toEqual([id, "ask#412"]);
    expect(asksNamedIn("task#412, a mask#9 and 5f0c1d2e-0000-4000-8000-000000000001")).toEqual([]);
  });
});

const idOf = (n: number): string =>
  `5f0c1d2e-0000-4000-8000-0000000000${String(n).padStart(2, "0")}`;
const base = (n: number, over: Partial<Ask>): Ask =>
  ({
    id: idOf(n),
    shortId: `ask#${400 + n}`,
    state: "suspended",
    createdAt: "2026-01-05T10:05:00.000Z",
    metadata: {},
    ...over,
  }) as Ask;
const approval = (n: number, title: string): Ask =>
  base(n, {
    kind: "authorization.approve",
    title,
    question: `${title}?`,
    options: [
      { label: "Merge", value: "approve" },
      { label: "Do not merge", value: "decline" },
    ],
  });

const DOOR = approval(1, "Merge the door change");
const WINDOW = approval(2, "Merge the window change");
const GATE = base(3, {
  kind: "direction.decide",
  title: "Which colour for the gate",
  question: "Paint the gate red or keep it green?",
  options: [
    { label: "Red", value: "red" },
    { label: "Keep green", value: "green" },
  ],
});
const NAME = base(4, {
  kind: "direction.decide",
  title: "What to call the gate",
  question: "What should the gate be called?",
  options: undefined,
});

/** Three questions, each naming its ask in another way: a link, a short number, the exact title. */
const QUESTIONS = [
  "Three things to decide:",
  "",
  `1. Merge the door change? ([details](https://cockpit.example/ask/${DOOR.id}))`,
  "2. Merge the window change? (ask#402)",
  "3. Which colour for the gate: red, or keep green?",
].join("\n");
const TWO_QUESTIONS = `1. Merge the door change? (ask#401)\n2. What to call the gate? (ask#404)`;
const OTHER_LIST = "Next steps:\n1. Build it\n2. Ship it";
const REPLY = "1. yes\n2. no\n3. the second one";

const AROUND = "words-around-the-parts";
const NO_CLEAR_YES = "words-are-no-clear-yes";
const TWO_LISTS = "two-numbered-lists";

interface Call {
  ask: Ask;
  option?: string;
  reply?: string;
  before?: string[];
  /** The ask the last part answers, as the command looks it up. */
  last?: Ask;
}

function read({ ask, option, reply = REPLY, before = [QUESTIONS], last }: Call) {
  const split = splitNumberedReply(reply);
  if (!split.numbered || !split.clear) throw new Error(`not a clear numbered reply: ${reply}`);
  const picked = ask.options?.find((each) => each.value === option);
  return readNumberedReply(ask, picked, split, before, last);
}

const refusalOf = (call: Call): string => {
  const reading = read(call);
  return reading.ok ? "accepted" : reading.refusal;
};

describe("readNumberedReply", () => {
  test("each part answers the question with its number, and is read alone", () => {
    expect(read({ ask: DOOR, option: "approve", last: GATE })).toMatchObject({
      ok: true,
      payload: { option: "approve", chosen: "approve" },
      part: { number: 1, text: "yes" },
    });
    expect(read({ ask: WINDOW, option: "decline", last: GATE })).toMatchObject({
      ok: true,
      payload: { option: "decline" },
      part: { number: 2, text: "no", question: "Merge the window change? (ask#402)" },
    });
    expect(read({ ask: GATE, option: "green" })).toMatchObject({
      ok: true,
      payload: { option: "green", chosen: "green" },
      part: { number: 3, text: "the second one" },
    });
  });

  test("a part is never stored as another answer than the one it gives", () => {
    expect(refusalOf({ ask: WINDOW, option: "approve", last: GATE })).toBe(NO_CLEAR_YES);
    expect(refusalOf({ ask: DOOR, option: "decline", last: GATE })).toBe("words-pick-no-option");
    expect(refusalOf({ ask: GATE, option: "red" })).toBe("words-name-another-option");
  });

  test("a condition or a question inside an earlier part stops only that part", () => {
    const conditional = "1. yes, unless it costs something\n2. no\n3. the second one";
    expect(refusalOf({ ask: DOOR, option: "approve", reply: conditional, last: GATE })).toBe(
      NO_CLEAR_YES
    );
    expect(refusalOf({ ask: WINDOW, option: "decline", reply: conditional, last: GATE })).toBe(
      "accepted"
    );
    expect(refusalOf({ ask: GATE, option: "green", reply: conditional })).toBe("accepted");
    const asking = "1. why that one?\n2. no\n3. the second one";
    expect(refusalOf({ ask: DOOR, option: "approve", reply: asking, last: GATE })).toBe(
      "words-are-a-question"
    );
    expect(refusalOf({ ask: WINDOW, option: "decline", reply: asking, last: GATE })).toBe(
      "accepted"
    );
  });

  test("a reply of one part with a condition stores nothing", () => {
    const reading = read({
      ask: DOOR,
      option: "approve",
      reply: "1. yes, unless it costs something",
    });
    expect(reading).toMatchObject({ ok: false, refusal: NO_CLEAR_YES });
  });

  test.each([
    ["a plain greeting", "Hi,\n1. yes\n2. no\n3. the second one", "accepted"],
    ["a greeting by name", "Good morning Claude!\n1. yes\n2. no\n3. the second one", "accepted"],
    ["a word of agreement", "Ok,\n1. yes\n2. no\n3. the second one", AROUND],
    ["a remark", "About the three things:\n1. yes\n2. no\n3. the second one", AROUND],
    ["a condition", "Only if the build is green:\n1. yes\n2. no\n3. the second one", AROUND],
  ])("%s before the first number: %s -> %s for every part", (_what, reply, expected) => {
    expect(refusalOf({ ask: DOOR, option: "approve", reply, last: GATE })).toBe(expected);
    expect(refusalOf({ ask: WINDOW, option: "decline", reply, last: GATE })).toBe(expected);
    expect(refusalOf({ ask: GATE, option: "green", reply })).toBe(expected);
  });

  test.each([
    ["more words in its sentence", "1. yes\n2. no\n3. the second one, but not today"],
    ["a second sentence", "1. yes\n2. no\n3. the second one. Everything else can wait."],
    ["a second sentence that asks", "1. yes\n2. no\n3. the second one. Or should all of it wait"],
    ["a question instead of an answer", "1. yes\n2. no\n3. which one is cheaper?"],
  ])("the last part carries %s: nothing is stored for any part", (_what, reply) => {
    expect(refusalOf({ ask: DOOR, option: "approve", reply, last: GATE })).toBe(AROUND);
    expect(refusalOf({ ask: WINDOW, option: "decline", reply, last: GATE })).toBe(AROUND);
    expect(refusalOf({ ask: GATE, option: "green", reply })).not.toBe("accepted");
  });

  test("thanks after the last answer change nothing", () => {
    const reply = "1. yes\n2. no\n3. the second one. Thanks!";
    expect(refusalOf({ ask: DOOR, option: "approve", reply, last: GATE })).toBe("accepted");
    expect(refusalOf({ ask: GATE, option: "green", reply })).toBe("accepted");
  });

  test("a last part whose ask could not be looked up must be a bare yes, no or number", () => {
    const short = "1. yes\n2. no";
    expect(refusalOf({ ask: DOOR, option: "approve", reply: short })).toBe("accepted");
    expect(refusalOf({ ask: DOOR, option: "approve" })).toBe("accepted");
    const named = "1. yes\n2. no\n3. keep green";
    expect(refusalOf({ ask: DOOR, option: "approve", reply: named })).toBe(AROUND);
    expect(refusalOf({ ask: DOOR, option: "approve", reply: named, last: GATE })).toBe("accepted");
  });

  test("a last part that answers in free words must hold no no, later or only-if", () => {
    const plain = { reply: "1. yes\n2. Harbour gate", before: [TWO_QUESTIONS] };
    expect(read({ ask: NAME, ...plain })).toMatchObject({
      ok: true,
      payload: { message: "Harbour gate" },
      part: { number: 2 },
    });
    expect(refusalOf({ ask: DOOR, option: "approve", last: NAME, ...plain })).toBe("accepted");
    const later = {
      reply: "1. yes\n2. Harbour gate, but not before Monday",
      before: [TWO_QUESTIONS],
    };
    expect(refusalOf({ ask: DOOR, option: "approve", last: NAME, ...later })).toBe(AROUND);
    expect(refusalOf({ ask: NAME, ...later })).toBe(AROUND);
  });

  test("no numbered questions before the reply: nothing is stored", () => {
    expect(refusalOf({ ask: DOOR, option: "approve", before: [] })).toBe("no-numbered-questions");
  });

  test("another message with its own numbered list after the questions: nothing is stored", () => {
    const before = [OTHER_LIST, QUESTIONS];
    expect(refusalOf({ ask: DOOR, option: "approve", before, last: GATE })).toBe(TWO_LISTS);
    expect(refusalOf({ ask: WINDOW, option: "decline", before, last: GATE })).toBe(TWO_LISTS);
    expect(refusalOf({ ask: GATE, option: "green", before })).toBe(TWO_LISTS);
  });

  test("two numbered lists in the message that asks: nothing is stored", () => {
    const before = [`${OTHER_LIST}\n\nQuestions:\n${QUESTIONS}`];
    expect(refusalOf({ ask: DOOR, option: "approve", before, last: GATE })).toBe(TWO_LISTS);
  });

  test("an ask that no numbered question names gets no part", () => {
    expect(refusalOf({ ask: NAME, reply: "1. yes\n2. no\n3. Harbour gate" })).toBe("ask-not-named");
    expect(refusalOf({ ask: DOOR, option: "approve", before: [OTHER_LIST] })).toBe("ask-not-named");
  });

  test("a question that names two asks, or two questions for one ask, tie nothing", () => {
    const both = [
      `1. Merge the door and the window change? (ask#401, ask#402)\n2. Paint it? (ask#403)`,
    ];
    expect(refusalOf({ ask: DOOR, option: "approve", reply: "1. yes\n2. no", before: both })).toBe(
      "question-names-more-asks"
    );
    const twice = ["1. Merge the door change? (ask#401)\n2. Really merge it? (ask#401)"];
    expect(
      refusalOf({ ask: DOOR, option: "approve", reply: "1. yes\n2. yes", before: twice })
    ).toBe("question-names-more-asks");
  });

  test("more parts than questions: his numbers may not be the chat's, so nothing is stored", () => {
    const reply = "1. yes\n2. no\n3. the second one\n4. yes";
    expect(refusalOf({ ask: DOOR, option: "approve", reply })).toBe("more-parts-than-questions");
    expect(refusalOf({ ask: GATE, option: "green", reply })).toBe("more-parts-than-questions");
  });

  test("a question he gave no part to stays open, and the parts he gave are stored", () => {
    const reply = "1. yes\n2. no";
    expect(refusalOf({ ask: GATE, option: "green", reply })).toBe("no-part-for-the-question");
    expect(refusalOf({ ask: DOOR, option: "approve", reply, last: WINDOW })).toBe("accepted");
    expect(refusalOf({ ask: WINDOW, option: "decline", reply })).toBe("accepted");
  });

  test("every refusal says what to do next", () => {
    const reading = read({ ask: DOOR, option: "approve", before: [] });
    expect(reading.ok ? "" : reading.why).toContain("Ask him once more, in one line.");
  });
});
