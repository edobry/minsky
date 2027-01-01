import { describe, expect, test } from "bun:test";
import { noteContainsQuestionSentence } from "./note-question-sentence";

describe("noteContainsQuestionSentence", () => {
  test("a note with a question sentence is detected", () => {
    expect(noteContainsQuestionSentence("Are there any downsides? That seems fine, right?")).toBe(
      true
    );
  });

  test("a note without a question sentence is silent", () => {
    expect(noteContainsQuestionSentence("ok")).toBe(false);
    expect(noteContainsQuestionSentence("Proceed when ready.")).toBe(false);
  });
});
