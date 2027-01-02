import { describe, expect, test } from "bun:test";
import { sessionStartOutputMode } from "./session-customizations";

describe("session start output selection", () => {
  const session = { sessionId: "example", taskId: "mt#5472" };
  const resumed = { success: true, session: { ...session, reused: true } };

  test("only reports reuse for a confirmed reattachment", () => {
    expect(sessionStartOutputMode(resumed)).toBe("reused");
    expect(sessionStartOutputMode({ success: true, session })).toBe("created");
  });

  test("keeps machine output independent of whether a workspace was created", () => {
    for (const result of [resumed, { success: true, session }]) {
      expect(sessionStartOutputMode({ ...result, quiet: true })).toBe("quiet");
      expect(sessionStartOutputMode({ ...result, json: true, quiet: true })).toBe("json");
    }
  });

  test("falls back to the full result when success or the workspace is missing", () => {
    expect(sessionStartOutputMode({ ...resumed, success: false })).toBe("json");
    expect(sessionStartOutputMode({ success: true })).toBe("json");
  });
});
