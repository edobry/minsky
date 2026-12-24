/**
 * Which queued lines hold the principal's words (mt#5947). All texts are made up.
 */
import { describe, expect, test } from "bun:test";

import { belongsInTranscript, queuedPrincipalText } from "./queued-message";

const queued = (attachment: Record<string, unknown>) => ({
  type: "attachment",
  uuid: "line-1",
  timestamp: "2026-01-01T10:00:00.000Z",
  attachment: { type: "queued_command", ...attachment },
});
const HUMAN = { kind: "human" };
const HIS_WORDS = "wait for the tests";

describe("queuedPrincipalText", () => {
  test("gives the text of a message he queued", () => {
    const line = queued({ prompt: `  ${HIS_WORDS}  `, origin: HUMAN, humanTurn: true });

    expect(queuedPrincipalText(line)).toBe(HIS_WORDS);
  });

  test("reads a prompt made of blocks and leaves out the app's reminder and pictures", () => {
    const prompt = [
      { type: "text", text: "<system-reminder>The date has changed.</system-reminder>" },
      { type: "image", source: { type: "base64", data: "AAAA" } },
      { type: "text", text: HIS_WORDS },
    ];

    expect(queuedPrincipalText(queued({ prompt, origin: HUMAN }))).toBe(HIS_WORDS);
  });

  test.each([
    ["another chat", { kind: "peer" }],
    ["a coordinator", { kind: "coordinator" }],
    ["an automatic notice", { kind: "task-notification" }],
  ])("is null for a message from %s", (_, origin) => {
    expect(queuedPrincipalText(queued({ prompt: "the build is done", origin }))).toBeNull();
  });

  test("goes by `commandMode` where an older version wrote no origin", () => {
    const notice = queued({ prompt: "shell 3 ended", commandMode: "task-notification" });
    const typed = queued({ prompt: HIS_WORDS, commandMode: "prompt" });

    expect(queuedPrincipalText(notice)).toBeNull();
    expect(queuedPrincipalText(typed)).toBe(HIS_WORDS);
  });

  test("is null when the app wrote all of the text", () => {
    const prompt = "<system-reminder>The date has changed.</system-reminder>";

    expect(queuedPrincipalText(queued({ prompt, origin: HUMAN }))).toBeNull();
  });

  test("is null for lines of other kinds", () => {
    const user = { type: "user", origin: HUMAN, message: { role: "user", content: "hello" } };
    const note = { type: "attachment", attachment: { type: "note", content: "hello" } };
    const copy = { type: "api-request-blob", attachment: { type: "queued_command", prompt: "x" } };

    expect([user, note, copy, null, "text"].map(queuedPrincipalText)).toEqual(
      Array.from({ length: 5 }, () => null)
    );
  });
});

describe("belongsInTranscript", () => {
  test("holds for user and assistant lines and for his queued messages only", () => {
    const lines = [
      { type: "user", message: { content: "hello" } },
      { type: "assistant", message: { content: [] } },
      queued({ prompt: HIS_WORDS, origin: HUMAN }),
      queued({ prompt: "the build is done", origin: { kind: "peer" } }),
      { type: "attachment", attachment: { type: "note" } },
      { type: "system", content: "x" },
    ];

    expect(lines.map(belongsInTranscript)).toEqual([true, true, true, false, false, false]);
  });
});
