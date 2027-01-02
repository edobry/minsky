import { describe, expect, test } from "bun:test";
import { getTableConfig } from "drizzle-orm/pg-core";
import {
  subagentInvocationsTable,
  subagentInvocationOutcomeEnum,
  type ObservedSubagentInvocationOutcome,
  type TerminalSubagentInvocationOutcome,
} from "./subagent-invocations-schema";

describe("worker lifecycle evidence", () => {
  const { columns, indexes } = getTableConfig(subagentInvocationsTable);

  test("older invocations need no invented provider observations", () => {
    const optional = columns.filter((c) => !c.notNull && !c.hasDefault).map((c) => c.name);
    expect(optional).toEqual(
      expect.arrayContaining([
        "runtime_provider",
        "runtime_attempt_id",
        "runtime_state",
        "runtime_observed_at",
        "prepared_at",
      ])
    );
  });

  test("provider attempts and parent tool calls each have a unique key", () => {
    const keys = indexes
      .filter((index) => index.config.unique)
      .map((index) => index.config.columns.map((column) => "name" in column && column.name));
    expect(keys).toContainEqual(["parent_agent_session_id", "parent_tool_use_id"]);
    expect(keys).toContainEqual(["runtime_provider", "runtime_attempt_id"]);
  });

  test("a stop with an unknown workspace result is observable outside the classifier", () => {
    const stop: ObservedSubagentInvocationOutcome = "stopped-unclassified";
    expect(subagentInvocationOutcomeEnum.enumValues).toContain(stop);
    // @ts-expect-error Only the provider can report a stop without classifying the workspace.
    const classified: TerminalSubagentInvocationOutcome = stop;
    expect(classified as string).toBe(stop);
  });
});
