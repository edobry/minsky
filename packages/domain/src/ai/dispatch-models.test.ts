/**
 * Tests for the dispatchable-model registry (mt#3040).
 */
import { describe, test, expect } from "bun:test";
import {
  DISPATCH_MODELS,
  DEFAULT_DISPATCH_MODEL_ID,
  isDispatchModelId,
  resolveDispatchModelArg,
  modelVersionLabel,
  modelMismatch,
  modelTierLabel,
} from "./dispatch-models";

const SONNET = "claude-sonnet-5-6";
const OPUS = "claude-opus-5-6";

describe("dispatch-models registry", () => {
  test("names the version in use for each entry, never a short alias (mt#5990)", () => {
    expect(DISPATCH_MODELS.map((m) => [m.id, m.modelId])).toEqual([
      ["sonnet", SONNET],
      ["opus", OPUS],
      ["haiku", "claude-haiku-5-5"],
      ["fable", "claude-fable-5-2"],
    ]);
  });

  test("default model id is a registered model", () => {
    expect(DEFAULT_DISPATCH_MODEL_ID).toBe("sonnet");
    expect(isDispatchModelId(DEFAULT_DISPATCH_MODEL_ID)).toBe(true);
  });

  test("every entry's label is the tier of the model it names", () => {
    for (const m of DISPATCH_MODELS) {
      expect(modelTierLabel(m.modelId)).toBe(m.label);
    }
  });

  test("model ids are unique", () => {
    const ids = DISPATCH_MODELS.map((m) => m.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  test("isDispatchModelId accepts registered ids and rejects everything else", () => {
    expect(isDispatchModelId("fable")).toBe(true);
    expect(isDispatchModelId("opus")).toBe(true);
    expect(isDispatchModelId("gpt-4o")).toBe(false);
    expect(isDispatchModelId("")).toBe(false);
    expect(isDispatchModelId(null)).toBe(false);
    expect(isDispatchModelId(42)).toBe(false);
  });

  test("resolveDispatchModelArg maps id to the full model name, undefined for unknown", () => {
    expect(resolveDispatchModelArg("fable")).toBe("claude-fable-5-2");
    expect(resolveDispatchModelArg("sonnet")).toBe(SONNET);
    expect(resolveDispatchModelArg("claude-sonnet-5")).toBeUndefined();
    expect(resolveDispatchModelArg("nonesuch")).toBeUndefined();
  });

  describe("modelVersionLabel", () => {
    test("names the version in the id itself, old or current", () => {
      expect(modelVersionLabel(OPUS)).toBe("Opus 5.6");
      expect(modelVersionLabel("claude-opus-4-8")).toBe("Opus 4.8");
      expect(modelVersionLabel("claude-sonnet-5")).toBe("Sonnet 5");
      expect(modelVersionLabel("claude-haiku-4-5-20251001")).toBe("Haiku 4.5");
      expect(modelVersionLabel("claude-sonnet-4-20250514")).toBe("Sonnet 4");
      expect(modelVersionLabel("claude-opus-5-6[1m]")).toBe("Opus 5.6");
    });

    test("is undefined for what it cannot read, so callers show the raw value", () => {
      for (const id of ["opus", "gpt-4o", "<synthetic>", "claude-opus-5-6-preview", ""]) {
        expect(modelVersionLabel(id)).toBeUndefined();
      }
      expect(modelVersionLabel(null)).toBeUndefined();
    });
  });

  describe("modelMismatch (mt#5990)", () => {
    test("reports the expected model when the run reports another version", () => {
      expect(modelMismatch(OPUS, "claude-opus-5-5")).toBe(OPUS);
      expect(modelMismatch("opus", "claude-opus-5-5")).toBe(OPUS);
    });

    test("is undefined when they agree, ignoring date and context suffixes", () => {
      expect(modelMismatch(OPUS, "claude-opus-5-6[1m]")).toBeUndefined();
      expect(modelMismatch("claude-haiku-4-5", "claude-haiku-4-5-20251001")).toBeUndefined();
      expect(modelMismatch("sonnet", SONNET)).toBeUndefined();
    });

    test("is undefined when either side is unknown", () => {
      expect(modelMismatch(null, "claude-opus-5-5")).toBeUndefined();
      expect(modelMismatch(OPUS, null)).toBeUndefined();
      expect(modelMismatch(OPUS, "<synthetic>")).toBeUndefined();
      expect(modelMismatch("opusplan", "claude-opus-5-5")).toBeUndefined();
    });
  });
});
