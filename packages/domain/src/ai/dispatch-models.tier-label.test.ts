/**
 * `modelTierLabel` — tier resolution for an arbitrary recorded model id (mt#3845).
 *
 * The defect this exists to prevent: a display path that resolved a recorded id
 * by EXACT match against the one build the registry names per tier rendered a
 * raw id for every other build. The tier is read out of the id instead.
 */
import { describe, test, expect } from "bun:test";
import { modelTierLabel, DISPATCH_MODELS } from "./dispatch-models";

describe("modelTierLabel", () => {
  test("resolves the model each registry entry names to its label", () => {
    for (const model of DISPATCH_MODELS) {
      expect(modelTierLabel(model.modelId)).toBe(model.label);
    }
  });

  test("resolves an id the registry does NOT name — the corpus case", () => {
    // Older builds, which stored transcripts record.
    expect(modelTierLabel("claude-opus-5")).toBe("Opus");
    expect(modelTierLabel("claude-sonnet-4-5-20250929")).toBe("Sonnet");
    expect(modelTierLabel("claude-haiku-9")).toBe("Haiku");
    expect(modelTierLabel("claude-fable-5")).toBe("Fable");
  });

  test("resolves through a vendor prefix", () => {
    expect(modelTierLabel("us.anthropic.claude-opus-5")).toBe("Opus");
  });

  test("is case-insensitive on the tier segment", () => {
    expect(modelTierLabel("claude-OPUS-5")).toBe("Opus");
  });

  test("returns undefined for the synthetic-retry sentinel — never a tier", () => {
    // `<synthetic>` marks a harness-generated retry turn (mt#3260), not a model
    // response. Rendering it as a tier would assert a model spoke when none did.
    expect(modelTierLabel("<synthetic>")).toBeUndefined();
  });

  test("returns undefined for absent, empty, and non-string input", () => {
    expect(modelTierLabel(undefined)).toBeUndefined();
    expect(modelTierLabel(null)).toBeUndefined();
    expect(modelTierLabel("")).toBeUndefined();
    expect(modelTierLabel("   ")).toBeUndefined();
  });

  test("returns undefined for a non-Claude model rather than guessing", () => {
    expect(modelTierLabel("gpt-4o")).toBeUndefined();
    expect(modelTierLabel("gemini-2.5-pro")).toBeUndefined();
  });

  test("does not match a tier word that is not its own segment", () => {
    // The anchoring requirement: a slug that merely CONTAINS a tier word must
    // not resolve on it. Without segment anchors, "opusculum" matches "opus".
    expect(modelTierLabel("claude-opusculum-1")).toBeUndefined();
    expect(modelTierLabel("myclaude-opus")).toBeUndefined();
    expect(modelTierLabel("opus")).toBeUndefined();
  });
});
