// mt#6230: two rule texts about corrected test expectations must not disagree.
//
// Item 5 of `test-expectations.mdc` says a corrected expectation needs no approval.
// `tests.mdc` is compiled whole into AGENTS.md (Codex), where item 5's rule is not, and
// it still asked for approval before adjusting tests. Asking before a test is deleted or
// an assertion loosened is a different thing and stays allowed.

/* eslint-disable custom/no-real-fs-in-tests -- the test's purpose is to compare the real
   rule sources with the generated file an agent reads. */

import { describe, test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const REPO_ROOT = join(import.meta.dir, "../..");

const readFlat = (relPath: string): string =>
  (readFileSync(join(REPO_ROOT, relPath), "utf8") as string).replace(/\s+/g, " ");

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

  for (const surface of [".minsky/rules/tests.mdc", "AGENTS.md"]) {
    test(`${surface} says the same`, () => {
      const text = readFlat(surface);

      expect(text).not.toMatch(APPROVAL_BEFORE_ADJUSTING);
      expect(text).not.toMatch(ADJUSTING_AFTER_APPROVAL);
      expect(text).toContain("correcting an expectation needs no approval");
      expect(text).toContain("(a corrected expectation is not one)");
    });
  }
});
