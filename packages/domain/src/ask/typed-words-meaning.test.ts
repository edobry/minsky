/**
 * An answer that allows something counts only when every word of it is known
 * to be harmless there. These messages are made up.
 */
import { describe, expect, test } from "bun:test";

import { bareAnswerOf, isKnownBesideAYes, readTheMessage } from "./typed-words-meaning";
import type { Ask } from "./types";

const approval = (over: Partial<Ask> = {}): Ask =>
  ({
    id: "5f0c1d2e-0000-4000-8000-0000000000bb",
    shortId: "ask#413",
    kind: "authorization.approve",
    state: "suspended",
    title: "Merge the door change",
    question: "Merge it?",
    options: [
      { label: "Merge", value: "approve" },
      { label: "Do not merge", value: "decline" },
    ],
    createdAt: "2026-01-05T10:05:00.000Z",
    metadata: {},
    ...over,
  }) as Ask;

const DIRECTION = "direction.decide";
const WITH_OPTIONS = approval();
const BARE = approval({ options: undefined });
/** A choice whose first option says yes: it allows something although the ask is no approval. */
const YES_OPTION = approval({
  kind: DIRECTION,
  title: "Send the sign",
  question: "Send it?",
  options: [
    { label: "Yes, send it", value: "yes" },
    { label: "Keep it here", value: "keep" },
  ],
});

/** Both shapes of an approval, read for the approving answer. */
const asApproval = (message: string) => [
  readTheMessage(WITH_OPTIONS, WITH_OPTIONS.options?.[0], message),
  readTheMessage(BARE, undefined, message),
  readTheMessage(YES_OPTION, YES_OPTION.options?.[0], message),
];

/** They begin with agreement and end in a refusal, a delay, a condition or a doubt. */
const TAKEN_BACK = [
  "ok scrap that",
  "yes well actually leave it",
  "sure, once pigs fly",
  "ok hold your horses",
  "Okay, let me think about it",
  "Okay, leave it",
  "Fine, drop it",
  "ok, forget it",
  "OK, I disagree",
  "ok, shelve it",
  "yes, in a fortnight",
  "sure, over my dead body",
  "ok, bin the whole idea",
  "yeah, right",
  "fine. Park it.",
  "ok, sleep on it",
  "yes, pending legal",
  "ok, give me a minute",
  "sure, when the cows come home",
  "ok. Kill it.",
  "alright, back to the drawing board",
  "ok, I have my doubts",
  "yes, modulo the tests",
  "okay, table this",
  "sure, in your dreams",
  "ok, I am torn",
  "yes, sometime next year",
  "ok, ditch the plan",
  "approved, said nobody ever",
  "ok, I would sit on it",
  "yes, subject to the usual checks",
  "ok, we will see",
  "sure thing, eventually",
  "go ahead and abandon it",
  "do it over my objection",
  "lgtm, minus the last commit",
  "ok, roll it back",
  "yes, assuming nothing breaks",
  "ok, ask Dana",
  "yes, half of it",
];

/** Plain agreement, with or without the option's or the title's own words. */
const HARMLESS = [
  "yes",
  "Yes.",
  "OK!",
  "ok, go ahead",
  "Sure, do it.",
  "yes please",
  "ok thanks",
  "Approved.",
  "lgtm",
  "go for it",
  "yes, merge it",
  "ok, merge the door change",
  "Sounds good, go ahead.",
  "yes, as you recommended",
  "ok then, do it",
  "that works for me",
  "Yes, please do. Thank you!",
  "ok - ship it",
];

const FENCE = "```";
const NO_CLEAR_YES = "words-are-no-clear-yes";

/**
 * A plain yes with something beside it that is no plain word: a code block,
 * quoted text, an emoji, a symbol. Every word in them is harmless, so only the
 * rule that nothing of a message is left out can refuse them.
 */
const NOT_ONLY_WORDS = [
  `yes\n${FENCE}\nnot until the tests pass\n${FENCE}`,
  `ok\n${FENCE}\nthanks\n${FENCE}`,
  `ok ${FENCE}thanks${FENCE}`,
  "yes `please`",
  '"ok"',
  "yes 'please'",
  "> thanks\nyes",
  "ok \u{1F44E}",
  "yes \u{1F6D1}",
  "sure \u{1F44D}",
  "ok \u2705",
  "yes \u2764\uFE0F",
  "ok :(",
  "ok ;-;",
  "ok -.-",
  "yes*",
  "**yes**",
  "yes ~",
  "ok \u2192 thanks",
  "ok\u200B",
  "<b>yes</b>",
];

/** Labels that start like a refusal on a value that approves. A guard reads the value. */
const NO_LABELS = ["No objection, merge", "Don't wait for CI, merge now", "Block nothing, merge"];
const A_NO = ["no", "No.", "don't", "nope", "nah"];

describe("an answer that allows something", () => {
  test("the lists are long enough to mean something", () => {
    expect(TAKEN_BACK.length).toBeGreaterThanOrEqual(25);
    expect(HARMLESS.length).toBeGreaterThanOrEqual(15);
    expect(NOT_ONLY_WORDS.length).toBeGreaterThanOrEqual(20);
  });

  test.each(NOT_ONLY_WORDS)("%j holds more than plain words and allows nothing", (message) => {
    for (const reading of asApproval(message)) {
      expect(reading).toMatchObject({ ok: false, refusal: NO_CLEAR_YES });
    }
  });

  test("the refusal names the part that is no word", () => {
    const [withOptions, bare] = asApproval("ok \u{1F44E}");
    for (const reading of [withOptions, bare]) {
      if (!reading || reading.ok) throw new Error("accepted");
      expect(reading.why).toContain('"\u{1F44E}"');
    }
  });

  test.each(NO_LABELS)('a no never picks the approving option labelled "%s"', (label) => {
    const merge = approval({
      options: [
        { label, value: "approve" },
        { label: "Hold", value: "hold" },
      ],
    });
    const send = approval({
      kind: DIRECTION,
      title: "Send the sign",
      options: [
        { label, value: "yes" },
        { label: "Keep it here", value: "keep" },
      ],
    });
    for (const ask of [merge, send]) {
      for (const message of A_NO) {
        expect(readTheMessage(ask, ask.options?.[0], message)).toMatchObject({
          ok: false,
          refusal: NO_CLEAR_YES,
        });
      }
    }
  });

  test.each(NO_LABELS)('a plain yes picks the approving option labelled "%s"', (label) => {
    const merge = approval({
      options: [
        { label, value: "approve" },
        { label: "Do not merge", value: "decline" },
      ],
    });
    for (const message of ["yes", "Yes.", "ok, go ahead", "the first one"]) {
      expect(readTheMessage(merge, merge.options?.[0], message)).toEqual({
        ok: true,
        payload: { option: "approve", chosen: "approve" },
      });
    }
  });

  test("a label that says yes makes its option one that allows, whatever its value", () => {
    const cancel = approval({
      title: "Cancel the run",
      options: [
        { label: "Yes, cancel the run", value: "decline" },
        { label: "Let it finish", value: "wait" },
      ],
    });
    const first = cancel.options?.[0];
    for (const message of A_NO) {
      expect(readTheMessage(cancel, first, message)).toMatchObject({
        ok: false,
        refusal: NO_CLEAR_YES,
      });
    }
    // Its place picks it. Its label cannot: "cancel" says no, also as a word of the label.
    expect(readTheMessage(cancel, first, "yes, the first one")).toEqual({
      ok: true,
      payload: { option: "decline", chosen: "decline" },
    });
    expect(readTheMessage(cancel, first, "yes, cancel the run")).toMatchObject({
      ok: false,
      refusal: NO_CLEAR_YES,
    });
  });

  test("on an approval a no is stored only from a message with nothing unknown in it", () => {
    const merge = approval();
    const decline = merge.options?.[1];
    for (const message of ["no", "No.", "no, don't", "not yet", "no thanks", "do not merge", "2"]) {
      expect(readTheMessage(merge, decline, message)).toEqual({
        ok: true,
        payload: { option: "decline", chosen: "decline" },
      });
    }
    const unknown = ["No objection", "no \u{1F44D}", `no ${FENCE}thanks${FENCE}`, "no?!", '"no"'];
    for (const message of unknown) {
      expect(readTheMessage(merge, decline, message)).toMatchObject({ ok: false });
    }
  });

  test.each(TAKEN_BACK)('"%s" allows nothing', (message) => {
    for (const reading of asApproval(message)) {
      expect(reading).toMatchObject({ ok: false, refusal: "words-are-no-clear-yes" });
    }
  });

  test.each(HARMLESS)('"%s" is a yes', (message) => {
    expect(readTheMessage(WITH_OPTIONS, WITH_OPTIONS.options?.[0], message).ok).toBe(true);
    expect(readTheMessage(BARE, undefined, message)).toEqual({
      ok: true,
      payload: { approved: true },
    });
  });

  test("the refusal names the word that was in the way", () => {
    const [withOptions, bare] = asApproval("ok, shelve it");
    for (const reading of [withOptions, bare]) {
      if (!reading || reading.ok) throw new Error("accepted");
      expect(reading.why).toContain('"shelve"');
      expect(reading.why).toContain("Ask him once more, in one line.");
    }
  });

  test("a word of the title or the label is known, unless it says no or later", () => {
    const park = approval({
      title: "Stop the old job later, not now",
      options: [
        { label: "Stop it later", value: "approve" },
        { label: "Do not stop it", value: "decline" },
      ],
    });
    const first = park.options?.[0];
    expect(readTheMessage(park, first, "ok, the old job").ok).toBe(true);
    for (const message of ["ok, later", "ok, not now", "ok, stop", "ok, stop it later"]) {
      expect(readTheMessage(park, first, message).ok).toBe(false);
      expect(readTheMessage({ ...park, options: undefined }, undefined, message).ok).toBe(false);
    }
    // Its place in the list still picks it.
    expect(readTheMessage(park, first, "yes, option 1").ok).toBe(true);
  });

  test("generated: a word of agreement and any word that is on no list allows nothing", () => {
    // A fixed seed, so a failure can be repeated.
    let seed = 20261222;
    const next = (below: number): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % below;
    };
    const letters = "abcdefghijklmnopqrstuvwxyz";
    const made = Array.from({ length: 400 }, () =>
      Array.from({ length: 3 + next(7) }, () => letters[next(letters.length)]).join("")
    );
    const real =
      "shelve bin park kill ditch table torn fortnight pending modulo abandon objection minus " +
      "half dreams horses pigs cows nobody whatever meh ugh nevertheless reconsider withdraw " +
      "postpone defer rethink veto object hesitate reluctant premature risky dangerous broken " +
      "tuesday yesterday banana seven quickly elsewhere somebody everything";
    const titleWords = new Set(["merge", "the", "door", "change"]);
    const unknown = [...made, ...real.split(" ")].filter(
      (word) => !isKnownBesideAYes(word) && !titleWords.has(word)
    );
    expect(unknown.length).toBeGreaterThan(400);
    const yeses = ["yes", "ok", "okay", "sure", "approved", "lgtm", "go ahead", "do it", "fine"];
    let read = 0;
    for (const word of unknown) {
      const yes = yeses[next(yeses.length)];
      for (const message of [`${yes} ${word}`, `${yes}, ${word} it`, `${word}, ${yes}`]) {
        for (const reading of asApproval(message)) {
          read += 1;
          if (reading.ok) throw new Error(`"${message}" was read as a yes`);
        }
      }
    }
    expect(read).toBeGreaterThan(3600);
  });

  test("punctuation changes nothing, a question mark does", () => {
    expect(readTheMessage(BARE, undefined, "ok... go ahead!!").ok).toBe(true);
    expect(readTheMessage(BARE, undefined, "ok... go ahead?")).toMatchObject({
      ok: false,
      refusal: "words-are-a-question",
    });
  });

  test("a question mark asks wherever it stands in a sentence", () => {
    for (const message of ["ok?!", "yes (?)", "ok ? thanks"]) {
      for (const reading of asApproval(message)) {
        expect(reading).toMatchObject({ ok: false, refusal: "words-are-a-question" });
      }
    }
  });

  test("a choice with no permission in it keeps its rule: the option must be named", () => {
    const colour = approval({
      kind: DIRECTION,
      title: "Which colour for the door",
      options: [
        { label: "Red", value: "red" },
        { label: "Keep green", value: "green" },
      ],
    });
    const red = colour.options?.[0];
    expect(readTheMessage(colour, red, "Make it red, please.").ok).toBe(true);
    expect(readTheMessage(colour, red, "ok scrap that").ok).toBe(false);
    expect(readTheMessage(colour, red, "red, but leave it for now").ok).toBe(false);
  });
});

describe("bareAnswerOf", () => {
  const options = [
    { label: "Red", value: "red" },
    { label: "Keep green (recommended)", value: "green" },
  ];

  test.each([
    ["yes", "yes"],
    ["Yes.", "yes"],
    ["ok!", "yes"],
    ["go ahead", "yes"],
    ["no", "no"],
    ["Nope.", "no"],
    ["2", "number"],
    ["the second one", "place"],
    ["option 2", "place"],
    ["the last one", "place"],
    ["Keep green", "label"],
    ["keep green (recommended)", "label"],
    ["Red!", "label"],
  ])("%j is exactly one answer", (text, kind) => {
    expect(String(bareAnswerOf(text, options))).toBe(kind);
  });

  test.each([
    "yes, please",
    "yes but not today",
    "the second one, forget the rest",
    "keep green, leave the others",
    "green",
    "3",
    "the third one",
    "yes?",
    '"yes"',
    "yes :)",
    "wait",
    "",
    "...",
  ])("%j is more than an answer, or none", (text) => {
    expect(bareAnswerOf(text, options)).toBeUndefined();
  });

  test("without the options no label counts, and a place is not checked against their number", () => {
    expect(bareAnswerOf("keep green")).toBeUndefined();
    expect(bareAnswerOf("the third one")).toBe("place");
    expect(bareAnswerOf("7")).toBe("number");
  });
});
