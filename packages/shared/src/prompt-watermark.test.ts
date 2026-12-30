import { describe, expect, test } from "bun:test";
import { findSessionPromptMismatch, markPrompt, matchesSessionPrompt } from "./prompt-watermark";

const GENERATED = markPrompt("You are working in Minsky session `abc`.\n\nDo the work.", "session");
const DISPATCH_STAMP = "<!-- minsky:dispatch:v1 parent=x tool_use=y -->";

describe("matchesSessionPrompt", () => {
  test("accepts the generated prompt as it is", () => {
    expect(matchesSessionPrompt(GENERATED)).toBe(true);
  });

  // A caller that copies a prompt can end it differently than the generator did
  test.each([
    ["a line break", "\n"],
    ["a Windows line break", "\r\n"],
    ["several line breaks", "\n\n\n"],
    ["spaces", "   "],
    ["a tab", "\t"],
  ])("accepts %s after the marker", (_name, tail) => {
    expect(matchesSessionPrompt(`${GENERATED}${tail}`)).toBe(true);
  });

  test("accepts a line break after the historical dispatch stamp", () => {
    expect(matchesSessionPrompt(`${GENERATED}\n${DISPATCH_STAMP}\n`)).toBe(true);
  });

  test.each([
    ["text on a new line after the marker", `${GENERATED}\n\nNote`],
    ["text on the marker's own line", `${GENERATED} Note`],
    ["one changed character", GENERATED.replace("Do the work.", "Do the work!")],
    ["a space added before the prompt", ` ${GENERATED}`],
    ["a space added before the marker", GENERATED.replace("\n\n<!--", " \n\n<!--")],
    ["a non-breaking space after the marker", `${GENERATED}\u00a0`],
    ["a zero-width space after the marker", `${GENERATED}\u200b`],
  ])("refuses %s", (_name, prompt) => {
    expect(matchesSessionPrompt(prompt)).toBe(false);
  });
});

describe("findSessionPromptMismatch", () => {
  const changed = GENERATED.replace("Do the work.", "Do the work!");

  test("finds none in a prompt that only gained a line break", () => {
    expect(findSessionPromptMismatch(`${GENERATED}\n`)).toBeNull();
  });

  test.each([
    ["has no marker", "Do the work."],
    ["has a marker without a checksum", "<!-- minsky:prompt:v1 -->\nDo the work."],
    ["lost the end of its marker", GENERATED.slice(0, -5)],
  ])("reports no-marker when the prompt %s", (_name, prompt) => {
    expect(findSessionPromptMismatch(prompt)).toEqual({ kind: "no-marker" });
  });

  test("reports the text that follows an unchanged prompt", () => {
    expect(findSessionPromptMismatch(`${GENERATED}\n\nNote\n`)).toEqual({
      kind: "text-after-marker",
      textAfterMarker: "\n\nNote",
    });
  });

  test("reports a repeated marker as text after the first one", () => {
    const marker = GENERATED.slice(GENERATED.lastIndexOf("<!--"));
    expect(findSessionPromptMismatch(`${GENERATED}\n${marker}`)).toEqual({
      kind: "text-after-marker",
      textAfterMarker: `\n${marker}`,
    });
  });

  test("reports a changed body", () => {
    expect(findSessionPromptMismatch(changed)).toEqual({
      kind: "body-changed",
      textAfterMarker: "",
    });
  });

  test("takes a quoted marker for the prompt's own when that one is missing", () => {
    const quoting = "Check `<!-- minsky:prompt:v1 sha256=0123456789abcdef -->` lines.";
    expect(findSessionPromptMismatch(quoting)).toEqual({
      kind: "body-changed",
      textAfterMarker: "` lines.",
    });
  });

  test("reports a changed body together with text after the marker", () => {
    expect(findSessionPromptMismatch(`${changed}\nNote`)).toEqual({
      kind: "body-changed",
      textAfterMarker: "\nNote",
    });
  });
});
