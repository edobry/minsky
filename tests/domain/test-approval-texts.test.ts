// mt#6230: two rule texts about corrected test expectations must not disagree.
//
// Item 5 of `test-expectations.mdc` says a corrected expectation needs no approval.
// `tests.mdc` is compiled whole into AGENTS.md (Codex), where item 5's rule is not, and
// it still asked for approval before adjusting tests. Asking before a test is deleted or
// an assertion loosened is a different thing and stays allowed.

import { describe, test, expect } from "bun:test";
import { expectedOn, flat, missingFrom, read, SHORT_TEXTS } from "./always-loaded-text";

const readFlat = (relPath: string): string => flat(read(relPath));

/** A demand for approval ahead of adjusting a test or an expectation. */
const APPROVAL_BEFORE_ADJUSTING =
  /approval[^.]{0,40}\bbefore (adjusting|updating|changing|correcting) (a |an |the )?(test|expectation)/i;

/** The same demand with the change named first, or "ask" in place of "approval". */
const ADJUSTING_AFTER_APPROVAL =
  /(before (adjusting|updating|changing|correcting) (a |an |the )?(test|expectation|assertion)[^.]{0,60}\b(approval|ask)\b|\bask\b[^.]{0,60}\bbefore (adjusting|updating|changing|correcting) (a |an |the )?(test|expectation|assertion))/i;

describe("a corrected test expectation needs no approval, on every surface (mt#6230)", () => {
  test("the pattern catches the sentence this replaced", () => {
    const replaced =
      "If behavior legitimately changed, document it and get explicit user approval before adjusting tests.";

    expect(APPROVAL_BEFORE_ADJUSTING.test(replaced)).toBe(true);
  });

  test("the reversed-order pattern catches a made-up sentence", () => {
    for (const madeUp of [
      "Before changing a test, get approval from the principal.",
      "Ask the user before updating assertions.",
    ]) {
      expect(ADJUSTING_AFTER_APPROVAL.test(madeUp)).toBe(true);
    }
  });

  test("item 5 of test-expectations.mdc grants it", () => {
    expect(readFlat(".minsky/rules/test-expectations.mdc")).toContain(
      "Correcting an expectation to match documented or intended behavior does not need the principal's approval."
    );
  });

  // The short text grants the same in its own words.
  const granted = [
    "correcting an expectation needs no approval",
    "(a corrected expectation is not one)",
  ];
  // Item 5 covers intended behavior even before documentation catches up.
  const grantedShort = [
    "correcting expectations to match documented or intended behavior needs no approval",
    "(a corrected expectation is not one)",
  ];

  function expectGrant(text: string, sentences: string[]): void {
    expect(text).not.toMatch(APPROVAL_BEFORE_ADJUSTING);
    expect(text).not.toMatch(ADJUSTING_AFTER_APPROVAL);
    expect(missingFrom(text, sentences)).toEqual([]);
  }

  for (const surface of [".minsky/rules/tests.mdc", "AGENTS.md"]) {
    test(`${surface} says the same`, () => {
      expectGrant(readFlat(surface), expectedOn(surface, granted, grantedShort));
    });
  }

  for (const [name, text] of SHORT_TEXTS) {
    test(`${name} says the same`, () => {
      expectGrant(flat(text), grantedShort);
    });
  }
});
