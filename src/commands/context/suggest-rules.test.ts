import { describe, expect, it } from "bun:test";
import { createSuggestRulesCommand, toTextSuggestion } from "./suggest-rules";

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
    expect(help).not.toMatch(/distance|embeddings search|keyword fallback/i);
  });
});
