/** A reply with numbered parts, and which numbered question each part answers. All texts are made up. */
import { describe, expect, test } from "bun:test";

import { asksNamedIn } from "./ask-naming";
import {
  numberedQuestions,
  readNumberedReply,
  splitNumberedReply,
  tieToQuestion,
} from "./numbered-reply";
import type { Ask } from "./types";

const REPLY = "1. yes\n2. no\n3. the second one";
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
    [REPLY, ["yes", "no", "the second one"]],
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
    // On one line: a number inside the line starts a part when the words before it are a whole answer.
    ["1. yes 2. no 3. the second one", ["yes", "no", "the second one"]],
    ["1) yes 2) no", ["yes", "no"]],
    ["1. yes, 2. no; 3. keep green", ["yes,", "no;", "keep green"]],
    ["1. the first one 2. go ahead 3. no", ["the first one", "go ahead", "no"]],
    // A count starts no part: "3." does not go on from part 1.
    ["1. take 2 of 3. yes", ["take 2 of 3. yes"]],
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
    // The nearest refused cases to a reply on one line: the number may belong to the words before it.
    "1. I pick number 2. ok",
    "1. do step 2. then tell me",
    "1. red 2. yes",
    "1. ok on 2. March",
    "1. It takes 1.5 hours 2. no",
    // A number inside a line that surely starts part 2, and a line that starts with "2." as well.
    "1. yes 2. no\n2. maybe",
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

describe("numberedQuestions, read like a reply", () => {
  test("questions numbered inside one line are split at the end of a sentence", () => {
    expect(
      numberedQuestions("1. Paint the gate? 2. Merge the door change? (ask#401)\n\nThanks.")
    ).toEqual(["Paint the gate?", "Merge the door change? (ask#401)"]);
    // A number inside an item that cannot go on the count is part of its words.
    expect(numberedQuestions("1. Shall I do step 2. first?\n2. Paint it?")).toEqual([
      "Shall I do step 2. first?",
      "Paint it?",
    ]);
  });

  test.each([
    [
      "a count that goes on inside a line, not after the end of a sentence",
      "1. Paint the gate 2. Merge the door change (ask#401)",
    ],
    [
      "a number that may start a question or belong to the words before it",
      "1. Shall I do step 2. first?",
    ],
  ])("%s cannot be read in one way", (_what, text) => {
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
const NAME_FIRST = `1. What to call the gate? (ask#404)\n2. Merge the door change? (ask#401)`;
const OTHER_LIST = "Next steps:\n1. Build it\n2. Ship it";
const PR_45 = approval(5, "Merge PR #45");
const TO_PRODUCTION = approval(6, "Merge the door change to production");
/** The asks that are open, as the command reads them from the store. */
const OPEN: readonly Ask[] = [DOOR, WINDOW, GATE, NAME];
const MORE_ASKS = "question-names-more-asks";
const NO_PART = "no-part-for-the-question";
const SPLIT_OF_QUESTIONS = "questions-split-unclear";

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
  /** The other asks that are open; null when the command could not read them. */
  others?: readonly Ask[] | null;
}

function read({ ask, option, reply = REPLY, before = [QUESTIONS], last, others = OPEN }: Call) {
  const split = splitNumberedReply(reply);
  if (!split.numbered || !split.clear) throw new Error(`not a clear numbered reply: ${reply}`);
  const picked = ask.options?.find((each) => each.value === option);
  return readNumberedReply(ask, picked, split, before, last, others ?? undefined);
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
    ["words that are on no list", "1. yes\n2. no\n3. the second one, forget the rest"],
    ["words about the other parts", "1. yes\n2. no\n3. the second one, everything else next week"],
    ["its label and more", "1. yes\n2. no\n3. keep green, leave the others"],
    ["thanks", "1. yes\n2. no\n3. the second one. Thanks!"],
    ["one word of its label", "1. yes\n2. no\n3. green"],
  ])("the last part carries %s: nothing is stored for any part", (_what, reply) => {
    expect(refusalOf({ ask: DOOR, option: "approve", reply, last: GATE })).toBe(AROUND);
    expect(refusalOf({ ask: WINDOW, option: "decline", reply, last: GATE })).toBe(AROUND);
    expect(refusalOf({ ask: GATE, option: "green", reply })).not.toBe("accepted");
  });

  test("the last part is exactly its answer: a yes, a no, a number, or the label or place of one option", () => {
    const exact = ["the second one.", "Keep green!", "2", "option 2", "the last one", "no", "ok."];
    for (const lastPart of exact) {
      const reply = `1. yes\n2. no\n3. ${lastPart}`;
      expect(refusalOf({ ask: DOOR, option: "approve", reply, last: GATE })).toBe("accepted");
    }
    // A place the ask does not have is no answer.
    const fifth = "1. yes\n2. no\n3. the fifth one";
    expect(refusalOf({ ask: DOOR, option: "approve", reply: fifth, last: GATE })).toBe(AROUND);
  });

  test("a last part whose ask could not be looked up must be a bare yes, no or number", () => {
    const short = "1. yes\n2. no";
    expect(refusalOf({ ask: DOOR, option: "approve", reply: short })).toBe("accepted");
    expect(refusalOf({ ask: DOOR, option: "approve" })).toBe("accepted");
    const named = "1. yes\n2. no\n3. keep green";
    expect(refusalOf({ ask: DOOR, option: "approve", reply: named })).toBe(AROUND);
    expect(refusalOf({ ask: DOOR, option: "approve", reply: named, last: GATE })).toBe("accepted");
  });

  test("an answer in free words is stored from a part that is not the last; as the last part it stops all", () => {
    const asFirst = { reply: "1. Harbour gate\n2. yes", before: [NAME_FIRST] };
    expect(read({ ask: NAME, ...asFirst, last: DOOR })).toMatchObject({
      ok: true,
      payload: { message: "Harbour gate" },
      part: { number: 1 },
    });
    expect(refusalOf({ ask: DOOR, option: "approve", ...asFirst })).toBe("accepted");
    // Where free words end cannot be told, so as the last part they may be meant for every part.
    const asLast = { reply: "1. yes\n2. Harbour gate", before: [TWO_QUESTIONS] };
    expect(refusalOf({ ask: DOOR, option: "approve", last: NAME, ...asLast })).toBe(AROUND);
    expect(refusalOf({ ask: NAME, ...asLast })).toBe(AROUND);
    const andMore = {
      reply: "1. yes\n2. Harbour gate, everything else next week",
      before: [TWO_QUESTIONS],
    };
    expect(refusalOf({ ask: DOOR, option: "approve", last: NAME, ...andMore })).toBe(AROUND);
  });

  test("questions numbered inside one line: a part is tied to its own question, never to the next", () => {
    const before = ["1. Paint the gate? 2. Merge the door change? (ask#401)"];
    // He answered the first question only, and the door is named by the second.
    expect(refusalOf({ ask: DOOR, option: "approve", reply: "1. yes", before })).toBe(NO_PART);
    expect(refusalOf({ ask: DOOR, option: "approve", reply: "1. no\n2. yes", before })).toBe(
      "accepted"
    );
    expect(refusalOf({ ask: DOOR, option: "approve", reply: "1. yes\n2. no", before })).toBe(
      NO_CLEAR_YES
    );
  });

  test("questions that can be read in two ways tie nothing, for any part", () => {
    const before = [
      "1. Paint the gate 2. Merge the door change (ask#401) 3. Merge the window change (ask#402)",
    ];
    const reply = "1. yes\n2. yes\n3. no";
    expect(refusalOf({ ask: DOOR, option: "approve", reply, before })).toBe(SPLIT_OF_QUESTIONS);
    expect(refusalOf({ ask: WINDOW, option: "decline", reply, before })).toBe(SPLIT_OF_QUESTIONS);
    const reading = read({ ask: DOOR, option: "approve", reply, before });
    expect(reading.ok ? "" : reading.why).toContain("more than one way");
  });

  test("a title names its ask only as a whole, between characters that are no letters or digits", () => {
    const one = { reply: "1. yes", option: "approve" };
    expect(refusalOf({ ask: PR_45, ...one, before: ["1. Merge PR #45?\n2. Paint it?"] })).toBe(
      "accepted"
    );
    // The nearest refused cases: one more digit after the title, one more letter before it.
    expect(refusalOf({ ask: PR_45, ...one, before: ["1. Merge PR #451?\n2. Paint it?"] })).toBe(
      "ask-not-named"
    );
    expect(refusalOf({ ask: PR_45, ...one, before: ["1. Unmerge PR #45?\n2. Paint it?"] })).toBe(
      "ask-not-named"
    );
  });

  test("a title that the title of another open ask holds, or that holds it, names nothing", () => {
    const others = [DOOR, TO_PRODUCTION, GATE];
    const call = { reply: "1. yes", option: "approve", others };
    const byTitle = ["1. Merge the door change to production?\n2. Paint it?"];
    expect(refusalOf({ ask: DOOR, ...call, before: byTitle })).toBe(MORE_ASKS);
    expect(refusalOf({ ask: TO_PRODUCTION, ...call, before: byTitle })).toBe(MORE_ASKS);
    expect(refusalOf({ ask: DOOR, ...call, before: ["1. Merge the door change?"] })).toBe(
      MORE_ASKS
    );
    // Named by its short number, the longer one is tied for certain, and the shorter one not at all.
    const byNumber = ["1. Merge the door change to production? (ask#406)\n2. Paint it?"];
    expect(refusalOf({ ask: TO_PRODUCTION, ...call, before: byNumber })).toBe("accepted");
    expect(refusalOf({ ask: DOOR, ...call, before: byNumber })).toBe(MORE_ASKS);
    // The words of the longer title beside a link to the shorter one: which of the two is meant?
    const crossed = ["1. Merge the door change to production? (ask#401)\n2. Paint it?"];
    expect(refusalOf({ ask: DOOR, ...call, before: crossed })).toBe(MORE_ASKS);
  });

  test("a question that holds the titles of two asks names neither, by any mix of title and link", () => {
    const one = { reply: "1. yes", option: "approve" };
    const titles = ["1. Merge the door change, and Merge the window change with it?\n2. Paint it?"];
    expect(refusalOf({ ask: DOOR, ...one, before: titles })).toBe(MORE_ASKS);
    expect(refusalOf({ ask: WINDOW, ...one, before: titles })).toBe(MORE_ASKS);
    const mixed = [
      "1. Merge the door change (ask#401), and Merge the window change with it?\n2. Paint it?",
    ];
    expect(refusalOf({ ask: DOOR, ...one, before: mixed })).toBe(MORE_ASKS);
    expect(refusalOf({ ask: WINDOW, ...one, before: mixed })).toBe(MORE_ASKS);
  });

  test("when the other open asks could not be read, a title alone names nothing; a link still does", () => {
    expect(refusalOf({ ask: GATE, option: "green", others: null })).toBe(MORE_ASKS);
    expect(refusalOf({ ask: DOOR, option: "approve", others: null, last: GATE })).toBe("accepted");
    expect(refusalOf({ ask: GATE, option: "green" })).toBe("accepted");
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

  test.each([
    ["before it", `(1) Delete the branch (2) Drop the table\n\n${QUESTIONS}`],
    ["after it", `${QUESTIONS}\n\nQ1: Delete the branch\nQ2: Drop the table`],
    ["inside a question", `${QUESTIONS} a) now b) later`],
    ["inside a question, with numbers", `${QUESTIONS} 1) now 2) later`],
  ])("a list in another style in the message that asks, %s: nothing is stored", (_where, text) => {
    const split = splitNumberedReply(REPLY);
    if (!split.numbered || !split.clear) throw new Error("expected parts");
    expect(tieToQuestion(DOOR, split.parts, [text], [])).toMatchObject({
      ok: false,
      refusal: "two-numbered-lists",
    });
    expect(tieToQuestion(DOOR, split.parts, [QUESTIONS], [])).toMatchObject({ ok: true });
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
      MORE_ASKS
    );
    const twice = ["1. Merge the door change? (ask#401)\n2. Really merge it? (ask#401)"];
    expect(
      refusalOf({ ask: DOOR, option: "approve", reply: "1. yes\n2. yes", before: twice })
    ).toBe(MORE_ASKS);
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
