import { describe, expect, test } from "bun:test";
import { getTableConfig } from "drizzle-orm/pg-core";
import { asksTable } from "./ask-schema";

const { indexes } = getTableConfig(asksTable);

function keys(name: string) {
  return indexes
    .find((index) => index.config.name === name)
    ?.config.columns.map((column) => ("name" in column ? column.name : null));
}

describe("conversation Ask lookup", () => {
  test("indexes the exact filer before state without restricting the prepared query", () => {
    const name = "idx_asks_filer_state";
    const matches = indexes.filter((index) => index.config.name === name);
    expect(matches).toHaveLength(1);
    expect(keys(name)).toEqual(["filed_by_agent_id", "state"]);
    expect(matches[0]?.config.unique).toBe(false);
    expect(matches[0]?.config.where).toBeUndefined();
  });

  test("keeps the shared queue, task and workspace lookups", () => {
    expect(keys("idx_asks_state_kind")).toEqual(["state", "kind"]);
    expect(keys("idx_asks_parent_task_id")).toEqual(["parent_task_id"]);
    expect(keys("idx_asks_parent_session_id")).toEqual(["parent_session_id"]);
  });
});
