import { describe, expect, test } from "bun:test";
import { createTasksPeerEvidenceCommand, normalizeTaskIdsParam } from "./peer-evidence-command";
import type { CommandExecutionContext } from "../../command-registry";

const MCP = { interface: "mcp", format: "json" } as CommandExecutionContext;

const baseParams = {
  taskIds: ["mt#6942"],
  staleThresholdMs: undefined,
  eventsPerTask: undefined,
  workspacesPerTask: undefined,
  projectScope: undefined,
};

describe("normalizeTaskIdsParam", () => {
  test("splits comma-separated CLI strings and trims", () => {
    expect(normalizeTaskIdsParam("mt#1, mt#2")).toEqual(["mt#1", "mt#2"]);
    expect(normalizeTaskIdsParam(["mt#3", "mt#4"])).toEqual(["mt#3", "mt#4"]);
  });
});

describe("tasks.peer.evidence command (mt#6942)", () => {
  test("registers readsPresence and returns the claims note when persistence is absent", async () => {
    const command = createTasksPeerEvidenceCommand(() => undefined);
    expect(command.id).toBe("tasks.peer.evidence");
    expect(command.readsPresence).toBe(true);
    const answer = await command.execute(baseParams, MCP);
    expect(answer.note).toContain("A claim is a signal");
    expect(answer.guidance).toContain("tasks_search");
    expect(answer.entries).toHaveLength(1);
    expect(answer.entries[0]?.claims.available).toBe(false);
  });
});
