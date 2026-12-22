import { describe, it, expect } from "bun:test";
import { elementAt } from "@minsky/shared/array-safety";
import { ToolSimilarityService } from "./tool-similarity-service";
import { FakePersistenceProvider } from "../../persistence/fake-persistence-provider";
import {
  CommandCategory,
  type SharedCommand,
} from "../../../../../src/adapters/shared/command-registry";

function command(
  name: string,
  description: string,
  category = CommandCategory.CORE
): SharedCommand {
  return {
    id: `${category}.${name}`,
    name,
    description,
    category,
    parameters: {},
    execute: async () => {
      throw new Error("Search must not execute commands");
    },
  };
}

const target = command("debug", "Inspect tests for task management", CommandCategory.TASKS);
const sibling = command("inspect", "Inspect management");
const distractor = command("trace", "Debug failures");
const strongest = command("commit", "Commit changes");
const repeated = command("changes", "List changes");
const named = command("recommit", "Retry");
const weakest = command("preview", "Show changes");

function createService(...commands: SharedCommand[]) {
  return new ToolSimilarityService(new FakePersistenceProvider(), {
    disableEmbeddings: true,
    registry: {
      getAllCommands: () => [...commands],
      getCommand: (id) => commands.find((tool) => tool.id === id),
    },
  });
}

describe("ToolSimilarityService → SimilaritySearchService (lexical fallback)", () => {
  it("searchByText returns top-k ordered results via core", async () => {
    const service = createService(weakest, named, repeated, strongest);
    const results = await service.searchByText("commit changes", 3);
    expect(Array.isArray(results)).toBe(true);
    expect(results.map((result) => result.id)).toEqual([strongest.id, repeated.id, named.id]);
    expect(elementAt(results, 0).score).toBeGreaterThan(elementAt(results, 1).score);
    expect(elementAt(results, 1).score).toBeGreaterThan(elementAt(results, 2).score);
    const all = await service.searchByText("commit changes", 4);
    expect(all.map((result) => result.id)).toContain(weakest.id);
    results.forEach((r) => {
      expect(typeof r.id).toBe("string");
      expect(typeof r.score).toBe("number");
    });
  });

  it("findRelevantTools returns enriched results with tool metadata", async () => {
    const service = createService(distractor, target);
    const results = await service.findRelevantTools({
      query: "debug failing tests",
      limit: 2,
    });

    expect(Array.isArray(results)).toBe(true);
    expect(results.map((result) => result.tool)).toEqual([target, distractor]);
    results.forEach((result) => {
      expect(typeof result.toolId).toBe("string");
      expect(typeof result.relevanceScore).toBe("number");
      expect(result.tool).toBeDefined();
      expect(result.tool.id).toBe(result.toolId);
      expect(result.tool.description).toBeDefined();
      expect(result.tool.category).toBeDefined();
      expect(typeof result.reason).toBe("string");
    });
  });

  it("similarToTool finds tools similar to given tool ID", async () => {
    const service = createService(target, sibling);

    const targetToolId = target.id;
    const results = await service.similarToTool(targetToolId, 2);

    expect(Array.isArray(results)).toBe(true);
    expect(results.map((result) => result.id)).toEqual([sibling.id]);
    results.forEach((r) => {
      expect(r.id).not.toBe(targetToolId);
      expect(typeof r.id).toBe("string");
      expect(typeof r.score).toBe("number");
    });
  });

  it("respects category filtering in findRelevantTools", async () => {
    const service = createService(distractor, target);
    const results = await service.findRelevantTools({
      query: "debug test",
      categories: [CommandCategory.TASKS],
      limit: 5,
    });

    const unfiltered = await service.findRelevantTools({ query: "debug test", limit: 5 });
    expect(unfiltered.map((result) => result.toolId)).toContain(distractor.id);
    expect(results.map((result) => result.toolId)).toEqual([target.id]);
    results.forEach((result) => {
      expect(result.tool.category).toBe(CommandCategory.TASKS);
    });
  });

  it("respects threshold filtering in findRelevantTools", async () => {
    const service = createService(sibling, target);

    const highThresholdResults = await service.findRelevantTools({
      query: "task management",
      threshold: 0.9, // Very high threshold
      limit: 10,
    });

    const lowThresholdResults = await service.findRelevantTools({
      query: "task management",
      threshold: 0.1, // Low threshold
      limit: 10,
    });

    expect(highThresholdResults.map((result) => result.toolId)).toEqual([target.id]);
    expect(lowThresholdResults.map((result) => result.toolId)).toEqual([target.id, sibling.id]);
    expect(highThresholdResults.length).toBeLessThanOrEqual(lowThresholdResults.length);

    // All high threshold results should meet the threshold
    highThresholdResults.forEach((result) => {
      expect(result.relevanceScore).toBeGreaterThanOrEqual(0.9);
    });
  });
});
