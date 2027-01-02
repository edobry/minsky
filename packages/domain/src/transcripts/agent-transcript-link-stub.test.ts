import { describe, expect, test } from "bun:test";

import {
  CLAUDE_CODE_HARNESS,
  isLinkWriterPlaceholderStub,
  linkWriterStubHarnessForHookModule,
  transcriptRowIsEmpty,
} from "./agent-transcript-link-stub";
import { CODEX_HARNESS } from "./transcript-source";

describe("transcriptRowIsEmpty", () => {
  test("treats null, undefined and [] as empty", () => {
    expect(transcriptRowIsEmpty(null)).toBe(true);
    expect(transcriptRowIsEmpty(undefined)).toBe(true);
    expect(transcriptRowIsEmpty([])).toBe(true);
    expect(transcriptRowIsEmpty([{ type: "user" }])).toBe(false);
  });
});

describe("linkWriterStubHarnessForHookModule", () => {
  test("maps Codex hook install paths to codex harness", () => {
    expect(
      linkWriterStubHarnessForHookModule(
        "file:///Users/me/Projects/minsky/.codex/hooks/stamp-session-creator-link.ts"
      )
    ).toBe(CODEX_HARNESS);
    expect(
      linkWriterStubHarnessForHookModule(
        "file:///Users/me/Projects/minsky/.claude/hooks/stamp-session-creator-link.ts"
      )
    ).toBe(CLAUDE_CODE_HARNESS);
  });
});

describe("isLinkWriterPlaceholderStub", () => {
  test("flags empty claude_code rows only", () => {
    expect(isLinkWriterPlaceholderStub({ harness: CLAUDE_CODE_HARNESS, transcript: null })).toBe(
      true
    );
    expect(isLinkWriterPlaceholderStub({ harness: CODEX_HARNESS, transcript: null })).toBe(false);
    expect(isLinkWriterPlaceholderStub({ harness: "unknown", transcript: [] })).toBe(true);
    expect(
      isLinkWriterPlaceholderStub({
        harness: CLAUDE_CODE_HARNESS,
        transcript: [{ type: "user" }],
      })
    ).toBe(false);
  });
});
