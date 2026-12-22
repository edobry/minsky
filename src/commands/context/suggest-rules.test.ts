import { describe, expect, it } from "bun:test";
import {
  createSuggestRulesCommand,
  parseNumberOption,
  toTextResponse,
  toTextSuggestion,
} from "./suggest-rules";

describe("context suggest-rules (mt#6031)", () => {
  it("reports each hit's own score and a confidence that follows it", () => {
    const suggestions = [0.9, 0.5, 0.15].map((score) => toTextSuggestion({ id: "a", score }));
    expect(suggestions.map((s) => [s.relevanceScore, s.confidenceLevel])).toEqual([
      [0.9, "high"],
      [0.5, "medium"],
      [0.15, "low"],
    ]);
  });

  it("describes the options without vector distance or embeddings search", () => {
    const help = createSuggestRulesCommand().helpInformation();
    expect(help).not.toMatch(/distance|embeddings|keyword fallback/i);
  });

  it("says in its answer that only part of the rules could be searched", () => {
    const response = toTextResponse(
      "git safety",
      {
        matches: [],
        searchedBy: "rule-files-text",
        rulesSearched: 3,
        degraded: true,
        degradedReason: "could not read: /rules/git-safety.mdc",
      },
      1
    );
    expect(response.degraded).toBe(true);
    expect(response.degradedReason).toContain("git-safety.mdc");
  });

  it("refuses a number option that is not a number", () => {
    expect(() => parseNumberOption("--threshold", "high")).toThrow(
      '--threshold must be a number, got "high"'
    );
    expect(() => parseNumberOption("--threshold", "")).toThrow("--threshold");
    expect(parseNumberOption("--threshold", "0.4")).toBe(0.4);
  });
});
