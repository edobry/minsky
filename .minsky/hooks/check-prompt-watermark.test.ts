import { describe, test, expect } from "bun:test";
import { markPrompt } from "@minsky/shared/prompt-watermark";
import {
  isSessionWork,
  hasWatermark,
  isReadOnlySubagentType,
  shouldDeny,
  refusalReason,
  SESSION_WRITE_TOOLS,
} from "./check-prompt-watermark";

/** Shared fixture: a prompt referencing a session workspace path (no watermark). */
const SESSION_WORK_PROMPT = "cd /Users/x/.local/state/minsky/sessions/abc-123 && ls";

/** The same session work as the generator would hand it out, with its checksum marker. */
const GENERATED_PROMPT = markPrompt(SESSION_WORK_PROMPT, "session");

// ---------------------------------------------------------------------------
// mt#2653: import.meta.main guard regression check
//
// Prior to mt#2653, the module ran its I/O (readInput() — blocks on stdin)
// and process.exit(0) at the top level, unconditionally on import. Importing
// it from a test would hang waiting on stdin (or exit the test process
// outright). Reaching the assertion below proves the runtime logic is now
// gated behind `if (import.meta.main)` and the import is side-effect free.
// ---------------------------------------------------------------------------

describe("check-prompt-watermark — module import safety", () => {
  test("importing the module performs no I/O and does not exit", async () => {
    const mod = await import("./check-prompt-watermark");
    // A real assertion on the imported surface (not a placeholder) — proves
    // the module resolved to the expected exports rather than merely "not
    // throwing".
    expect(typeof mod.shouldDeny).toBe("function");
    expect(mod.SESSION_WRITE_TOOLS.length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// isSessionWork
// ---------------------------------------------------------------------------

describe("isSessionWork", () => {
  test("detects a session workspace path", () => {
    expect(isSessionWork(SESSION_WORK_PROMPT)).toBe(true);
  });

  test("detects a fully-qualified session write tool name", () => {
    expect(isSessionWork("Now call mcp__minsky__session_commit with all: true")).toBe(true);
  });

  test("does not match plain English mentions of 'session'", () => {
    expect(isSessionWork("Please start a new session and commit your changes.")).toBe(false);
  });

  test("every declared session write tool is individually detected", () => {
    for (const tool of SESSION_WRITE_TOOLS) {
      expect(isSessionWork(`Call ${tool} now`)).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// hasWatermark
// ---------------------------------------------------------------------------

describe("hasWatermark", () => {
  test("a marker without a digest no longer validates for dispatch", () => {
    expect(hasWatermark("<!-- minsky:prompt:v1 -->\nDo the work.")).toBe(false);
  });

  test("returns false when watermark is absent", () => {
    expect(hasWatermark("Do the work.")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// isReadOnlySubagentType
// ---------------------------------------------------------------------------

describe("isReadOnlySubagentType", () => {
  test("recognizes each declared read-only type", () => {
    for (const t of ["Explore", "claude-code-guide", "auditor", "Plan"]) {
      expect(isReadOnlySubagentType(t)).toBe(true);
    }
  });

  test("returns false for a write-capable type", () => {
    expect(isReadOnlySubagentType("general-purpose")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// shouldDeny
// ---------------------------------------------------------------------------

describe("shouldDeny", () => {
  test("denies session work without watermark", () => {
    expect(shouldDeny(SESSION_WORK_PROMPT, "general-purpose")).toBe(true);
  });

  test("denies a hand-written prompt with a legacy marker in either position", () => {
    // Legacy watermarks still classify transcripts but cannot authorize new dispatches.
    const legacy = "<!-- minsky:prompt:v1 -->";
    for (const prompt of [
      `${legacy}\n${SESSION_WORK_PROMPT}`,
      `${SESSION_WORK_PROMPT}\n${legacy}`,
    ]) {
      expect(shouldDeny(prompt, "general-purpose")).toBe(true);
    }
  });

  test("permits non-session prompts", () => {
    expect(shouldDeny("Summarize this file.", "general-purpose")).toBe(false);
  });

  test("permits session work for a read-only subagent type even without watermark", () => {
    expect(shouldDeny(SESSION_WORK_PROMPT, "Explore")).toBe(false);
  });

  // An Agent call whose prompt ends one newline later than the generator wrote it
  test("permits a generated prompt that only gained a line break after its marker", () => {
    expect(shouldDeny(`${GENERATED_PROMPT}\n`, "general-purpose")).toBe(false);
  });

  test("denies a generated prompt with text added after its marker", () => {
    expect(shouldDeny(`${GENERATED_PROMPT}\n\nAlso do this.`, "general-purpose")).toBe(true);
  });

  test("denies a generated prompt with one changed character", () => {
    const changed = GENERATED_PROMPT.replace("abc-123", "abc-124");
    expect(shouldDeny(changed, "general-purpose")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// refusalReason: the refusal names the kind of difference
// ---------------------------------------------------------------------------

describe("refusalReason", () => {
  const reasonFor = (prompt: string) => refusalReason(prompt, "general-purpose");
  const changed = GENERATED_PROMPT.replace("abc-123", "abc-124");

  test("is null when the call may go ahead", () => {
    expect(reasonFor(`${GENERATED_PROMPT}\n`)).toBeNull();
    expect(reasonFor("Summarize this file.")).toBeNull();
    expect(refusalReason(SESSION_WORK_PROMPT, "Explore")).toBeNull();
  });

  test("says that there is no marker", () => {
    expect(reasonFor(SESSION_WORK_PROMPT)).toContain("no complete checksum marker");
  });

  test("says that text follows the marker, and quotes it", () => {
    const reason = reasonFor(`${GENERATED_PROMPT}\n\nAlso do this.`);
    expect(reason).toContain("Text follows the checksum marker");
    expect(reason).toContain("Also do this.");
  });

  // Nobody can see these by reading the two texts side by side
  test.each([
    ["a zero-width space", "\u200b", "\\u{200b}"],
    ["a non-breaking space", "\u00a0", "\\u{a0}"],
  ])("writes out %s after the marker", (_name, character, written) => {
    expect(reasonFor(`${GENERATED_PROMPT}${character}`)).toContain(written);
  });

  test("says that the text before the marker changed", () => {
    const reason = reasonFor(changed);
    expect(reason).toContain("changed before its checksum marker");
    expect(reason).not.toContain("follows the marker");
  });

  test("names both when the body changed and text follows", () => {
    const reason = reasonFor(`${changed}\nAlso do this.`);
    expect(reason).toContain("changed before its checksum marker");
    expect(reason).toContain("Text also follows the marker");
  });
});
