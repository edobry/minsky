import { describe, it, expect } from "bun:test";
import { extractAssociations, mergeAssociations } from "../../scripts/backfill-memory-associations";

describe("backfill-memory-associations", () => {
  describe("extractAssociations", () => {
    it("tracks a reference that appears only in the memory description", () => {
      const result = extractAssociations("No task in this body.", "Tracking: mt#1709", []);

      expect(result).toEqual({ tracksTask: ["mt#1709"] });
    });

    it("extracts 'Tracking task: mt#XXXX' pattern", () => {
      const content = "Some content.\n\nTracking task: mt#2053. Budget expires in 5 days.";
      const result = extractAssociations(content, null, []);
      expect(result.tracksTask).toEqual(["mt#2053"]);
    });

    it("tracks both the retirement condition and the explicit tracking task", () => {
      const content = "Budget: retire when mt#1034 ships; tracking task: mt#1588.";
      const result = extractAssociations(content, null, []);
      expect(result).toEqual({ tracksTask: ["mt#1034", "mt#1588"] });
    });

    it("extracts 'Budget: ... tracking task:' pattern", () => {
      const content = "**Budget:** retire when >=3 in 14d; tracking task: mt#1503.";
      const result = extractAssociations(content, null, []);
      expect(result.tracksTask).toEqual(["mt#1503"]);
    });

    it("tracks only the retirement condition in a bridge memory", () => {
      const content = "Bridge until mt#1034 ships. See also mt#1035.";
      const result = extractAssociations(content, null, ["bridge"]);
      expect(result).toEqual({ tracksTask: ["mt#1034"] });
    });

    it("ignores a bridge-memory tag without a retirement condition", () => {
      const content = "This bridges mt#500.";
      const result = extractAssociations(content, null, ["bridge-memory", "other-tag"]);
      expect(result).toEqual({});
    });

    it("keeps the tracking task and ignores a separate reference for context", () => {
      const content = "Tracking task: mt#100.\n\nSee mt#200 for context.";
      const result = extractAssociations(content, null, []);
      expect(result).toEqual({ tracksTask: ["mt#100"] });
    });

    it("ignores incidental task references", () => {
      const content = "Originated from mt#1551. Related to mt#1086 and mt#1610.";
      const result = extractAssociations(content, null, []);
      expect(result).toEqual({});
    });

    it("does not duplicate: tracked task is not also related", () => {
      const content = "Tracking task: mt#999. See mt#999 for details.";
      const result = extractAssociations(content, null, []);
      expect(result.tracksTask).toEqual(["mt#999"]);
      expect(result.relatedTask).toBeUndefined();
    });

    it("returns empty object when no patterns match", () => {
      const content = "This memory has no task references at all.";
      const result = extractAssociations(content, null, []);
      expect(result).toEqual({});
    });

    it("handles multiple tracking tasks", () => {
      const content = "Tracking task: mt#100.\nAlso tracking task: mt#200.";
      const result = extractAssociations(content, null, []);
      expect(result.tracksTask).toEqual(["mt#100", "mt#200"]);
    });
  });

  describe("mergeAssociations", () => {
    it("adds new keys without affecting existing", () => {
      const existing = { tracksTask: ["mt#100"] };
      const extracted = { relatedTask: ["mt#200"] };
      const result = mergeAssociations(existing, extracted);
      expect(result).toEqual({
        tracksTask: ["mt#100"],
        relatedTask: ["mt#200"],
      });
    });

    it("merges values for existing keys (union)", () => {
      const existing = { tracksTask: ["mt#100"] };
      const extracted = { tracksTask: ["mt#200"] };
      const result = mergeAssociations(existing, extracted);
      expect(result.tracksTask).toEqual(["mt#100", "mt#200"]);
    });

    it("does not duplicate existing values", () => {
      const existing = { tracksTask: ["mt#100"] };
      const extracted = { tracksTask: ["mt#100"] };
      const result = mergeAssociations(existing, extracted);
      expect(result.tracksTask).toEqual(["mt#100"]);
    });

    it("preserves manually-set associations", () => {
      const existing = { originatesRule: ["hook-files.mdc"] };
      const extracted = { tracksTask: ["mt#999"] };
      const result = mergeAssociations(existing, extracted);
      expect(result).toEqual({
        originatesRule: ["hook-files.mdc"],
        tracksTask: ["mt#999"],
      });
    });

    it("returns existing unchanged when extracted is empty", () => {
      const existing = { tracksTask: ["mt#100"] };
      const result = mergeAssociations(existing, {});
      expect(result).toEqual({ tracksTask: ["mt#100"] });
    });
  });
});
