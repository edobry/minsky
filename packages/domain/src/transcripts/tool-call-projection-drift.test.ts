import { describe, expect, test } from "bun:test";
import { compareToolCallProjection } from "./tool-call-projection-drift";
import { computeArgFingerprint } from "./tool-call-projection-fields";

const toolName = "Read";
const tool = { toolName, server: null };
const at = (turnIndex: number, ordinal = 0) => ({ turnIndex, ordinal });
const call = (input: unknown) => ({ name: toolName, input });
const turn = (turnIndex: number, toolCalls: unknown) => ({
  turnIndex,
  toolCalls,
  startedAt: null,
  endedAt: null,
});
const stored = (turnIndex: number, ordinal: number, input: unknown) => ({
  ...tool,
  ...at(turnIndex, ordinal),
  argFingerprint: computeArgFingerprint(input),
  timestamp: null,
});
const input = { path: "sample", limit: 1 };

describe("compareToolCallProjection", () => {
  test("finds the extra occurrence and displaced call even when counts match", () => {
    expect(
      compareToolCallProjection(
        [turn(0, [call(input), call(input)]), turn(1, [])],
        [stored(0, 0, input), stored(1, 0, input)]
      )
    ).toEqual({
      skippedNonArray: 0,
      differences: [{ ...tool, sourceOnly: [at(0, 1)], projectionOnly: [at(1)], missingTurns: [] }],
    });
  });
  test("reports a changed argument in both directions without returning it", () => {
    expect(
      compareToolCallProjection([turn(1, [call(input)])], [stored(1, 0, { path: "other" })])
        .differences
    ).toEqual([{ ...tool, sourceOnly: [at(1)], projectionOnly: [at(1)], missingTurns: [] }]);
  });
  test("matches normalized workspace paths, MCP names and original ordinals past malformed blocks", () => {
    const path = (digit: string) => `/tmp/sessions/${digit.repeat(36)}/sample`;
    expect(
      compareToolCallProjection(
        [turn(1, [null, {}, { name: "mcp__demo__Read", input: { path: path("1"), limit: 1 } }])],
        [{ ...stored(1, 2, { limit: 1, path: path("2") }), server: "demo" }]
      ).differences
    ).toEqual([]);
  });
  test("distinguishes a missing turn from a malformed source protected by the writer", () => {
    expect(
      compareToolCallProjection([turn(1, "[]")], [stored(1, 0, input), stored(2, 0, input)])
    ).toEqual({
      skippedNonArray: 1,
      differences: [{ ...tool, sourceOnly: [], projectionOnly: [at(2)], missingTurns: [at(2)] }],
    });
  });
  test("matches the projection writer's timestamp comparison", () => {
    const changed = { ...stored(0, 0, input), timestamp: new Date(0) };
    expect(compareToolCallProjection([turn(0, [call(input)])], [changed]).differences).toEqual([
      { ...tool, sourceOnly: [at(0)], projectionOnly: [at(0)], missingTurns: [] },
    ]);
  });
  test("accepts empty input", () => {
    expect(compareToolCallProjection([], [])).toEqual({ skippedNonArray: 0, differences: [] });
  });
});
