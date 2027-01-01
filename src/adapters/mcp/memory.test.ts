import { describe, expect, test } from "bun:test";
import type { MemoryRecord, MemorySearchResult } from "@minsky/domain/memory/types";
import { MCP_CATEGORY_ADAPTERS } from "../../commands/mcp/discovery-config.ts";
import { CommandMapper } from "../../mcp/command-mapper.ts";
import { CONNECTOR_CLIENT_NAME, listedSchema } from "../../mcp/connector-caller.ts";
import type { MinskyMCPServer, ToolDefinition } from "../../mcp/server.ts";
import { CommandCategory, createSharedCommandRegistry } from "../shared/command-registry.ts";
import { registerMemoryCommands } from "../shared/commands/memory/index.ts";

const SEARCH = "memory.search";
const GET = "memory.get";
const query = { query: "paper boats" };
const view = { ...query, modelView: true };
const revision = new Date("2026-11-25T12:34:56.000Z");

function hit(rank: number, content = "Fold the corners. ".repeat(60)): MemorySearchResult {
  const record: MemoryRecord = {
    id: `34ddfa44-6ad9-4812-adce-${String(rank).padStart(12, "0")}`,
    shortId: `mem#${rank}`,
    name: `Fold ${rank}`,
    description: `Directions for fold ${rank}`,
    content,
    type: "reference",
    scope: "user",
    projectId: null,
    tags: ["origami"],
    sourceAgentId: null,
    sourceSessionId: null,
    confidence: null,
    metadata: { color: "blue" },
    associations: { relatedTask: ["mt#42"] },
    supersededBy: null,
    createdAt: revision,
    updatedAt: revision,
    lastAccessedAt: null,
    accessCount: 0,
  };
  return { record, score: 1 / rank };
}

const lead = hit(1);
const next = hit(2);
const answer = { results: [lead, next], backend: "embeddings", degraded: false };

function omitted({ record, score }: MemorySearchResult) {
  const { content, ...rest } = record;
  expect(content.length).toBeGreaterThan(0);
  return { score, record: { ...rest, contentOmitted: true } };
}

type Adapter = typeof import("./memory.ts").registerMemoryTools;

function fixture(result: unknown = answer, recovery: unknown = next.record) {
  const registry = createSharedCommandRegistry();
  registerMemoryCommands(registry);
  const calls: Record<string, unknown>[] = [];
  const isolated = {
    getCommandsByCategory: (category: CommandCategory) =>
      registry.getCommandsByCategory(category).map((command) => ({
        ...command,
        requiresSetup: false,
        execute: async (params: Record<string, unknown>) => {
          calls.push(params);
          if (command.id === SEARCH) return result;
          if (command.id === GET) return recovery;
          throw new Error("Unexpected command");
        },
      })),
  };
  const tools = new Map<string, ToolDefinition>();
  const mapper = new CommandMapper({
    addTool: (tool: ToolDefinition) => tools.set(tool.name, tool),
  } as unknown as MinskyMCPServer);
  const adapters: Adapter[] = MCP_CATEGORY_ADAPTERS[CommandCategory.MEMORY] ?? [];
  for (const register of adapters) register(mapper, undefined, isolated);
  const search = tools.get(SEARCH);
  const get = tools.get(GET);
  if (!search?.handler || !get?.handler) throw new Error("Missing memory handlers");
  const offered = [...tools.values()].filter(
    ({ inputSchema }) =>
      inputSchema &&
      "properties" in inputSchema &&
      inputSchema.properties &&
      typeof inputSchema.properties === "object" &&
      "modelView" in inputSchema.properties
  );
  expect(offered.map(({ name }) => name)).toEqual([SEARCH]);
  return {
    search: search.handler,
    get: get.handler,
    calls,
    schema: search.inputSchema,
    registry,
    tool: search,
  };
}

describe("memory.search discovery", () => {
  test("both client listings explain how to recover a missing body", () => {
    const { tool } = fixture();
    for (const name of ["codex", CONNECTOR_CLIENT_NAME]) {
      const schema = listedSchema(tool, { name });
      expect(schema).toMatchObject({ properties: { modelView: { type: "boolean" } } });
      const listing = JSON.stringify({ name, description: tool.description, schema });
      expect(listing).toContain("contentOmitted");
      expect(listing).toMatch(/memory_get.*id.*updatedAt.*without modelView/);
      expect(listing).toContain("refs_status");
    }
  });

  test("advertises recovery on the MCP search alone and leaves the shared input alone", async () => {
    const { search, calls, schema, registry } = fixture();
    expect(registry.getCommand(SEARCH)?.parameters).not.toHaveProperty("modelView");
    expect(schema).toMatchObject({
      properties: {
        modelView: {
          type: "boolean",
          description: expect.stringMatching(/memory_get.*id.*updatedAt/i),
        },
      },
    });
    expect(await search(query)).toBe(answer);
    expect(await search({ ...query, modelView: false })).toBe(answer);
    expect(await search(view)).toEqual({ ...answer, results: [lead, omitted(next)] });
    expect(calls).toHaveLength(3);
    const [normal, disabled, selected] = calls;
    if (!normal || !disabled || !selected) throw new Error("Expected three memory searches");
    expect(normal).not.toHaveProperty("modelView");
    expect(disabled).toEqual(normal);
    expect(selected).toEqual(normal);
    await expect(search({ ...query, modelView: "maybe" })).rejects.toThrow("modelView");
    expect(calls).toHaveLength(3);
  });

  test("keeps order, exact metadata, all freshness verdicts and short bodies", async () => {
    const stale = {
      ...hit(3),
      staleness: {
        outcome: "stale",
        source: "text",
        completedTasks: [{ id: "mt#22", status: "DONE" }],
        unresolvedTasks: [],
        note: "Read the replacement before acting.",
      },
    };
    const small = hit(4, "short");
    const later = hit(5, "折り紙 🛶".repeat(14));
    const current = {
      ...hit(6),
      staleness: { ...stale.staleness, outcome: "current", completedTasks: [] },
    };
    const unresolved = {
      ...hit(7),
      staleness: { ...current.staleness, outcome: "unresolved", unresolvedTasks: ["mt#23"] },
    };
    const original = {
      ...answer,
      backend: "lexical",
      results: [lead, next, stale, small, later, current, unresolved],
    };
    const before = structuredClone(original);
    const { search } = fixture(original);
    const projected = await search(view);
    expect(projected).toEqual({
      ...original,
      results: [lead, omitted(next), stale, small, omitted(later), current, unresolved],
    });
    expect(original).toEqual(before);
    expect(JSON.stringify(projected).length).toBeLessThan(JSON.stringify(original).length);
    expect(await search(query)).toBe(original);
  });

  test("still omits trailing bodies when a documented search issue is present", async () => {
    for (const issue of ["index-gap", "candidate-limit", "eligibility-changed"] as const) {
      const raw = { ...answer, issue };
      const before = structuredClone(raw);
      const { search } = fixture(raw);
      const projected = await search(view);
      expect(projected).toEqual({ ...raw, results: [lead, omitted(next)] });
      expect(raw).toEqual(before);
      expect(JSON.stringify(projected).length).toBeLessThan(JSON.stringify(raw).length);
    }
  });

  test("passes through a documented issue when any hit on the page is incomplete", async () => {
    const raw = {
      ...answer,
      issue: "index-gap" as const,
      results: [lead, { ...next, warning: "partial" }],
    };
    expect(await fixture(raw).search(view)).toBe(raw);
  });

  test("passes through history requests and all non-current replies", async () => {
    const { search } = fixture();
    for (const flags of [
      { includeSuperseded: true },
      { excludeSuperseded: false },
      { includeSuperseded: true, excludeSuperseded: true },
    ]) {
      expect(await search({ ...view, ...flags })).toBe(answer);
    }
    for (const raw of [
      { ...answer, backend: "none" },
      { ...answer, backend: "other" },
      { ...answer, degraded: true },
      { ...answer, warning: "partial result" },
      { ...answer, issue: "storage-unavailable" },
      { ...answer, results: [lead, { ...next, warning: "partial" }] },
      { ...answer, results: [lead, next, null] },
      { ...answer, results: [lead, next, lead] },
      { ...answer, results: [lead, next, { ...hit(3), score: NaN }] },
      { ...answer, results: [lead, hit(3, "ok")] },
      { ...answer, results: [lead] },
      { ...answer, results: [] },
      { success: false, error: "unavailable" },
    ]) {
      expect(await fixture(raw).search(view)).toBe(raw);
    }
  });

  test("leaves incomplete, ambiguous and unrecognized records untouched", async () => {
    for (const patch of [
      { id: "short" },
      { updatedAt: null },
      { updatedAt: "yesterday" },
      { updatedAt: new Date("invalid") },
      { description: "  " },
      { content: undefined },
      { contentOmitted: false },
      { supersededBy: lead.record.id },
      { warning: "unknown shape" },
    ]) {
      const raw = { ...answer, results: [lead, { ...next, record: { ...next.record, ...patch } }] };
      expect(await fixture(raw).search(view)).toBe(raw);
    }
  });

  test("recovers only the omitted body from the same ID and revision", async () => {
    const original = { ...answer, results: [lead, next] };
    for (const found of [
      { ...next.record, accessCount: 12 },
      { ...next.record, updatedAt: new Date(revision.valueOf() + 1) },
      lead.record,
      null,
    ]) {
      const { search, get, calls } = fixture(original, found);
      const projected = await search(view);
      expect(calls).toHaveLength(1);
      expect(projected).toEqual({ ...answer, results: [lead, omitted(next)] });
      const index = (projected as { results: ReturnType<typeof omitted>[] }).results[1];
      if (!index?.record.contentOmitted) throw new Error("Missing omission marker");
      const { contentOmitted, ...saved } = index.record;
      const fetched = (await get({ id: saved.id })) as MemoryRecord | null;
      expect(calls[1]).toMatchObject({ id: saved.id });
      const matched =
        contentOmitted &&
        fetched?.id === saved.id &&
        fetched.updatedAt.valueOf() === saved.updatedAt.valueOf();
      if (found?.accessCount === 12) {
        if (!matched || !fetched) throw new Error("Expected unchanged version");
        expect({ ...saved, content: fetched.content }).toEqual(next.record);
      } else {
        expect(matched).toBe(false);
        expect(await search(query)).toBe(original);
      }
    }
  });
});
