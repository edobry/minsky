import { describe, expect, test } from "bun:test";

import { principalAuthoredText } from "./principal-authored-text";

const TYPED = "Please add a dry-run flag to the migration script.";

describe("principalAuthoredText", () => {
  test("keeps the prompt and drops reminder blocks around it", () => {
    const text = `<system-reminder>\nContents of CLAUDE.md ...\n</system-reminder>\n${TYPED}\n<system-reminder id="abc">later notice</system-reminder>`;
    expect(principalAuthoredText(text)).toBe(TYPED);
  });

  test("drops a reminder block whose closing tag repeats the id", () => {
    const text = `<system-reminder id="abc">a report</system-reminder id="abc">\n${TYPED}`;
    expect(principalAuthoredText(text)).toBe(TYPED);
  });

  test("drops a subagent hand-back block", () => {
    const text = `${TYPED}\n<agent-message from="a1">You should have checked first.</agent-message>`;
    expect(principalAuthoredText(text)).toBe(TYPED);
  });

  test("a compaction summary is not the principal speaking", () => {
    const summary =
      "This session is being continued from a previous conversation that ran out of context. " +
      "All user messages: 'why did you do that?'";
    expect(principalAuthoredText(summary)).toBe("");
  });

  test("a hand-back delivered outside a reminder block is not the principal speaking", () => {
    const handBack = `Another Claude session sent a message: <agent-message from="a1">report</agent-message>`;
    expect(principalAuthoredText(handBack)).toBe("");
  });

  test("an ordinary prompt is returned unchanged", () => {
    expect(principalAuthoredText(TYPED)).toBe(TYPED);
  });
});
