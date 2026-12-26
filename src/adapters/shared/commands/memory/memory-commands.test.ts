/**
 * Memory Commands Integration Tests
 *
 * Tests for the 8 memory commands using fake/injectable MemoryServiceSurface.
 * Mirrors the structure of knowledge-commands.test.ts.
 */

import { describe, test, expect } from "bun:test";
import { createSharedCommandRegistry, CommandCategory } from "../../command-registry";
import { registerMemoryCommands, resolveMemoryIdInput, type MemoryCommandsDeps } from "./index";
import type { PersistenceCapabilities } from "@minsky/domain/persistence/types";
import type {
  MemoryRecord,
  MemoryCreateInput,
  MemorySearchResult,
} from "@minsky/domain/memory/types";
import type { MemoryServiceSurface } from "@minsky/domain/memory/memory-service";
import { ASSOCIATION_TYPE_NAMES } from "@minsky/domain/memory/associations";

// ─── Command IDs ──────────────────────────────────────────────────────────────

const SEARCH_CMD = "memory.search";
const GET_CMD = "memory.get";
const LIST_CMD = "memory.list";
const CREATE_CMD = "memory.create";
const UPDATE_CMD = "memory.update";
const DELETE_CMD = "memory.delete";
const SIMILAR_CMD = "memory.similar";
const SUPERSEDE_CMD = "memory.supersede";
const LINEAGE_CMD = "memory.lineage";
const REGISTERED_MSG = "is registered with correct metadata";

// ─── Fake helpers ─────────────────────────────────────────────────────────────

function makeRecord(overrides: Partial<MemoryRecord> = {}): MemoryRecord {
  return {
    id: "mem-1",
    type: "user",
    name: "Test Memory",
    description: "A test memory record",
    content: "edobry prefers strict TypeScript",
    scope: "user",
    projectId: null,
    tags: [],
    sourceAgentId: null,
    sourceSessionId: null,
    confidence: null,
    supersededBy: null,
    metadata: null,
    associations: {},
    createdAt: new Date("2025-01-01"),
    updatedAt: new Date("2025-01-01"),
    lastAccessedAt: null,
    accessCount: 0,
    ...overrides,
  };
}

function makeFakeMemoryService(
  overrides: Partial<{
    searchResults: MemorySearchResult[];
    listResults: MemoryRecord[];
    getResult: MemoryRecord | null;
    createResult: MemoryRecord;
    updateResult: MemoryRecord | null;
    similarResults: MemorySearchResult[];
    supersedeResult: { old: MemoryRecord; replacement: MemoryRecord };
    lineageResult: { chain: MemoryRecord[]; truncated: boolean };
  }> = {}
): MemoryServiceSurface {
  const defaultRecord = makeRecord();
  const defaultReplacement = makeRecord({ id: "mem-2", name: "Replacement" });

  return {
    search: async (_query, _opts) =>
      overrides.searchResults !== undefined
        ? { results: overrides.searchResults, backend: "embeddings", degraded: false }
        : { results: [], backend: "embeddings", degraded: false },

    get: async (_id) => (overrides.getResult !== undefined ? overrides.getResult : defaultRecord),
    getWithStaleness: async (_id) => {
      const record = overrides.getResult !== undefined ? overrides.getResult : defaultRecord;
      return record === null ? null : { record };
    },
    getWithoutAccessTracking: async (_id) =>
      overrides.getResult !== undefined ? overrides.getResult : defaultRecord,

    list: async (_filter) =>
      overrides.listResults !== undefined ? overrides.listResults : [defaultRecord],

    create: async (_input) =>
      overrides.createResult !== undefined ? overrides.createResult : defaultRecord,

    update: async (_id, _input) =>
      overrides.updateResult !== undefined ? overrides.updateResult : defaultRecord,

    delete: async (_id) => {},

    similar: async (_id, _opts) =>
      overrides.similarResults !== undefined ? overrides.similarResults : [],

    supersede: async (_oldId, _newInput, _reason) =>
      overrides.supersedeResult !== undefined
        ? overrides.supersedeResult
        : { old: defaultRecord, replacement: defaultReplacement },

    lineage: async (_id) =>
      overrides.lineageResult !== undefined
        ? overrides.lineageResult
        : { chain: [], truncated: false },
  } satisfies MemoryServiceSurface;
}

function makeDeps(
  serviceOverrides?: Parameters<typeof makeFakeMemoryService>[0]
): MemoryCommandsDeps {
  const service = makeFakeMemoryService(serviceOverrides);
  return { memoryService: service };
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("Memory Commands", () => {
  // ── memory.search ───────────────────────────────────────────────────────────
  describe(SEARCH_CMD, () => {
    test(REGISTERED_MSG, () => {
      const registry = createSharedCommandRegistry();
      registerMemoryCommands(registry, {});
      const cmd = registry.getCommand(SEARCH_CMD);
      expect(cmd).toBeDefined();
      expect(cmd?.name).toBe("search");
      expect(cmd?.parameters["query"]?.required).toBe(true);
      expect(cmd?.parameters["limit"]?.required).toBe(false);
    });

    const marker = "  private-query-marker\n--with-spaces  ";
    const pipeParams = { query: "-", queryStdin: true, limit: 3, allProjects: true };

    function searchFixture(readQueryStdin = async () => marker, fail = false) {
      const registry = createSharedCommandRegistry();
      const calls: { query: string; limit?: number }[] = [];
      const events: unknown[] = [];
      const service = makeFakeMemoryService();
      service.search = async (query, options) => {
        calls.push({ query, limit: options?.limit });
        if (fail) throw new Error(marker);
        return { results: [], backend: "embeddings", degraded: false };
      };
      registerMemoryCommands(registry, {
        memoryService: service,
        readQueryStdin,
        searchLog: {
          debug: (...args) => events.push(args),
          error: (...args) => events.push(args),
        },
      });
      const command = registry.getCommand(SEARCH_CMD);
      if (!command) throw new Error("Missing memory.search command");
      return { command, calls, events };
    }

    test("reads the exact piped query only in CLI mode and forwards the requested limit", async () => {
      const { command, calls, events } = searchFixture();
      expect(command.parameters["queryStdin"]?.mcpHidden).toBe(true);

      await command.execute(pipeParams, { interface: "cli" });

      expect(calls).toEqual([{ query: marker, limit: 3 }]);
      expect(events).toContainEqual([expect.any(String), { queryLength: marker.length, limit: 3 }]);
      expect(JSON.stringify(events)).not.toContain("private-query-marker");
    });

    test("keeps literal CLI and MCP queries distinct from the pipe placeholder", async () => {
      const { command, calls } = searchFixture();
      const literal = { ...pipeParams, queryStdin: false };
      await command.execute(literal, { interface: "cli" });
      await command.execute(pipeParams, { interface: "mcp" });
      expect(calls).toEqual([
        { query: "-", limit: 3 },
        { query: "-", limit: 3 },
      ]);
    });

    test("fails before search on conflicting, empty or unreadable private input", async () => {
      const { command, calls } = searchFixture(async () => "");
      const cli = { interface: "cli" } as const;
      await expect(command.execute({ ...pipeParams, query: marker }, cli)).rejects.toThrow(
        "requires '-'"
      );
      await expect(command.execute(pipeParams, cli)).rejects.toThrow("empty");
      const failure = searchFixture(async () => {
        throw new Error(marker);
      });
      await expect(failure.command.execute(pipeParams, cli)).rejects.toThrow(
        /^Could not read the memory search query from stdin\.$/
      );
      expect(calls).toEqual([]);
      expect(failure.calls).toEqual([]);
    });

    test("reports a degraded search without logging an echoed provider error", async () => {
      const { command, events } = searchFixture(undefined, true);
      const result = await command.execute(pipeParams, { interface: "cli" });
      expect(result).toEqual({ results: [], degraded: true, backend: "none" });
      expect(events).toHaveLength(2);
      expect(JSON.stringify(events)).not.toContain("private-query-marker");
    });

    test("returns search results from service", async () => {
      const hit = makeRecord({ id: "mem-42", name: "Relevant Memory" });
      const searchResults: MemorySearchResult[] = [{ record: hit, score: 0.9 }];
      const registry = createSharedCommandRegistry();
      registerMemoryCommands(registry, makeDeps({ searchResults }));

      const cmd = registry.getCommand(SEARCH_CMD);
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      const result = (await cmd!.execute({ query: "typescript preference" }, {})) as {
        results: MemorySearchResult[];
        backend: string;
        degraded: boolean;
      };

      expect(result.backend).toBe("embeddings");
      expect(result.degraded).toBe(false);
      expect(result.results).toHaveLength(1);
      expect(result.results[0]?.record.id).toBe("mem-42");
      expect(result.results[0]?.score).toBe(0.9);
    });

    test("returns empty results when service returns none", async () => {
      const registry = createSharedCommandRegistry();
      registerMemoryCommands(registry, makeDeps({ searchResults: [] }));

      const cmd = registry.getCommand(SEARCH_CMD);
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      const result = (await cmd!.execute({ query: "nothing" }, {})) as {
        results: MemorySearchResult[];
      };
      expect(result.results).toHaveLength(0);
    });
  });

  // ── memory.get ──────────────────────────────────────────────────────────────
  describe(GET_CMD, () => {
    test(REGISTERED_MSG, () => {
      const registry = createSharedCommandRegistry();
      registerMemoryCommands(registry, {});
      const cmd = registry.getCommand(GET_CMD);
      expect(cmd).toBeDefined();
      expect(cmd?.name).toBe("get");
      expect(cmd?.parameters["id"]?.required).toBe(true);
    });

    test("returns the memory record when found", async () => {
      const record = makeRecord({ id: "mem-77", name: "Found Record" });
      const registry = createSharedCommandRegistry();
      registerMemoryCommands(registry, makeDeps({ getResult: record }));

      const cmd = registry.getCommand(GET_CMD);
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      const result = (await cmd!.execute({ id: "mem-77" }, {})) as MemoryRecord;
      expect(result.id).toBe("mem-77");
      expect(result.name).toBe("Found Record");
    });

    test("throws when memory is not found", async () => {
      const registry = createSharedCommandRegistry();
      registerMemoryCommands(registry, makeDeps({ getResult: null }));

      const cmd = registry.getCommand(GET_CMD);
      // mt#2696 R1: message names how the id was interpreted. "missing-id" is
      // not a valid hex prefix (contains non-hex letters), so it falls
      // through to the generic "not found with id" phrasing rather than the
      // "for id prefix" phrasing reserved for genuinely prefix-shaped input.
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      await expect(cmd!.execute({ id: "missing-id" }, {})).rejects.toThrow(
        'Memory not found with id "missing-id"'
      );
    });

    test("names the id as a prefix (not a raw echo) when the input is a valid hex prefix that resolved but no longer has a live row", async () => {
      // mt#2696 R1 (reviewer finding 2): a prefix that resolved to a full id
      // (via classifyIdInput, which is pure and doesn't need a live DB — this
      // test has no persistence container, so resolveMemoryIdInput passes
      // the raw prefix through unchanged) but then finds no row must name
      // BOTH the original prefix input and how it was interpreted, not just
      // echo the raw input as if it were an opaque id.
      const registry = createSharedCommandRegistry();
      registerMemoryCommands(registry, makeDeps({ getResult: null }));

      const cmd = registry.getCommand(GET_CMD);
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      const err = await cmd!.execute({ id: "d8591800" }, {}).then(
        () => null,
        (e: unknown) => e as Error
      );
      // Exact match (not substring): the pass-through path must NOT claim
      // "(resolved to ...)" — no resolution occurred (mt#2696 R2).
      expect(err?.message).toBe('Memory not found for id prefix "d8591800"');
    });
  });

  // ── memory.list ─────────────────────────────────────────────────────────────
  describe(LIST_CMD, () => {
    test(REGISTERED_MSG, () => {
      const registry = createSharedCommandRegistry();
      registerMemoryCommands(registry, {});
      const cmd = registry.getCommand(LIST_CMD);
      expect(cmd).toBeDefined();
      expect(cmd?.name).toBe("list");
      expect(cmd?.parameters["type"]?.required).toBe(false);
      expect(cmd?.parameters["excludeSuperseded"]?.required).toBe(false);
    });

    test("returns list of records", async () => {
      const records = [makeRecord({ id: "a" }), makeRecord({ id: "b" })];
      const registry = createSharedCommandRegistry();
      registerMemoryCommands(registry, makeDeps({ listResults: records }));

      const cmd = registry.getCommand(LIST_CMD);
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      const result = (await cmd!.execute({}, {})) as { records: MemoryRecord[] };
      expect(result.records).toHaveLength(2);
    });

    test("applies limit to results", async () => {
      const records = [makeRecord({ id: "a" }), makeRecord({ id: "b" }), makeRecord({ id: "c" })];
      const registry = createSharedCommandRegistry();
      registerMemoryCommands(registry, makeDeps({ listResults: records }));

      const cmd = registry.getCommand(LIST_CMD);
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      const result = (await cmd!.execute({ limit: 2 }, {})) as { records: MemoryRecord[] };
      expect(result.records).toHaveLength(2);
    });

    // ── mt#2817: truncation metadata ────────────────────────────────────────
    test("reports {returned, total, truncated} — untruncated case", async () => {
      const records = [makeRecord({ id: "a" }), makeRecord({ id: "b" })];
      const registry = createSharedCommandRegistry();
      registerMemoryCommands(registry, makeDeps({ listResults: records }));

      const cmd = registry.getCommand(LIST_CMD);
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      const result = (await cmd!.execute({}, {})) as {
        records: MemoryRecord[];
        returned: number;
        total: number;
        truncated: boolean;
      };
      expect(result.returned).toBe(2);
      expect(result.total).toBe(2);
      expect(result.truncated).toBe(false);
    });

    test("reports truncated:true when limit caps the result set", async () => {
      const records = [makeRecord({ id: "a" }), makeRecord({ id: "b" }), makeRecord({ id: "c" })];
      const registry = createSharedCommandRegistry();
      registerMemoryCommands(registry, makeDeps({ listResults: records }));

      const cmd = registry.getCommand(LIST_CMD);
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      const result = (await cmd!.execute({ limit: 2 }, {})) as {
        records: MemoryRecord[];
        returned: number;
        total: number;
        truncated: boolean;
      };
      expect(result.returned).toBe(2);
      expect(result.total).toBe(3);
      expect(result.truncated).toBe(true);
    });

    // ── mt#2817: summary projection ─────────────────────────────────────────
    test("summary:true strips content and non-summary fields", async () => {
      const record = makeRecord({
        id: "mem-summary",
        name: "Summary Memory",
        type: "feedback",
        description: "A record with a large body",
        content: "x".repeat(5000),
        tags: ["di-cleanup"],
        scope: "cross_project",
      });
      const registry = createSharedCommandRegistry();
      registerMemoryCommands(registry, makeDeps({ listResults: [record] }));

      const cmd = registry.getCommand(LIST_CMD);
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      const result = (await cmd!.execute({ summary: true }, {})) as {
        records: Array<Record<string, unknown>>;
      };
      expect(result.records).toHaveLength(1);
      const row = result.records[0] as Record<string, unknown>;
      expect(row).toEqual({
        id: "mem-summary",
        name: "Summary Memory",
        type: "feedback",
        description: "A record with a large body",
        tags: ["di-cleanup"],
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
      });
      expect(row.content).toBeUndefined();
      expect(row.scope).toBeUndefined();
    });

    test("summary:false (default) preserves the full record shape, including content", async () => {
      const record = makeRecord({ id: "mem-full", content: "full body text" });
      const registry = createSharedCommandRegistry();
      registerMemoryCommands(registry, makeDeps({ listResults: [record] }));

      const cmd = registry.getCommand(LIST_CMD);
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      const result = (await cmd!.execute({}, {})) as { records: MemoryRecord[] };
      expect(result.records[0]?.content).toBe("full body text");
    });

    // ── mt#2817: since/until forwarding ──────────────────────────────────────
    test("forwards parsed since/until as ISO strings to the service filter", async () => {
      let capturedFilter: Record<string, unknown> | undefined;
      const registry = createSharedCommandRegistry();
      registerMemoryCommands(registry, {
        memoryService: {
          ...makeFakeMemoryService({ listResults: [] }),
          list: async (filter) => {
            capturedFilter = filter as unknown as Record<string, unknown>;
            return [];
          },
        },
      });

      const cmd = registry.getCommand(LIST_CMD);
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      await cmd!.execute({ since: "2026-07-01", until: "2026-07-31" }, {});

      expect(typeof capturedFilter?.since).toBe("string");
      expect(typeof capturedFilter?.until).toBe("string");
      expect(new Date(capturedFilter?.since as string).toISOString()).toBe(
        capturedFilter?.since as string
      );
    });
  });

  // ── memory.create ───────────────────────────────────────────────────────────
  describe(CREATE_CMD, () => {
    test(REGISTERED_MSG, () => {
      const registry = createSharedCommandRegistry();
      registerMemoryCommands(registry, {});
      const cmd = registry.getCommand(CREATE_CMD);
      expect(cmd).toBeDefined();
      expect(cmd?.name).toBe("create");
      expect(cmd?.parameters["content"]?.required).toBe(true);
      expect(cmd?.parameters["force"]?.required).toBe(false);
      // mt#2663: scope is optional at the command layer, defaulting to "project".
      expect(cmd?.parameters["scope"]?.required).toBe(false);
      expect(cmd?.parameters["scope"]?.defaultValue).toBe("project");
    });

    test("rejects derivable content without force", async () => {
      const registry = createSharedCommandRegistry();
      registerMemoryCommands(registry, makeDeps());

      const cmd = registry.getCommand(CREATE_CMD);
      await expect(
        // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
        cmd!.execute(
          {
            type: "user",
            name: "Code fact",
            description: "Derivable from code",
            content: "The function foo in src/bar.ts does X",
            scope: "user",
          },
          {}
        )
      ).rejects.toThrow("mt#960 rubric");
    });

    test("accepts derivable content with force=true and returns record", async () => {
      const created = makeRecord({ id: "forced-1", name: "Forced" });
      const registry = createSharedCommandRegistry();
      registerMemoryCommands(registry, makeDeps({ createResult: created }));

      const cmd = registry.getCommand(CREATE_CMD);
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      const result = (await cmd!.execute(
        {
          type: "user",
          name: "Code fact",
          description: "Derivable from code",
          content: "The function foo in src/bar.ts does X",
          scope: "user",
          force: true,
        },
        {}
      )) as MemoryRecord;
      expect(result.id).toBe("forced-1");
    });

    test("accepts clean content and returns created record", async () => {
      const created = makeRecord({ id: "clean-1", name: "Clean Memory" });
      const registry = createSharedCommandRegistry();
      registerMemoryCommands(registry, makeDeps({ createResult: created }));

      const cmd = registry.getCommand(CREATE_CMD);
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      const result = (await cmd!.execute(
        {
          type: "user",
          name: "Clean Memory",
          description: "A genuine cross-conversation insight",
          content: "edobry prefers incremental commits so failures are recoverable",
          scope: "user",
        },
        {}
      )) as MemoryRecord;
      expect(result.id).toBe("clean-1");
    });

    // mt#2663: an omitted scope must default to "project" at the command
    // layer (the site that produced the live NOT NULL failure), not just at
    // the service/DB layer.
    test("defaults scope to 'project' when omitted from execute() params", async () => {
      let capturedInput: MemoryCreateInput | undefined;
      const registry = createSharedCommandRegistry();
      registerMemoryCommands(registry, {
        memoryService: {
          ...makeFakeMemoryService(),
          create: async (input) => {
            capturedInput = input;
            return makeRecord({ id: "no-scope-1", scope: input.scope });
          },
        },
      });

      const cmd = registry.getCommand(CREATE_CMD);
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      const result = (await cmd!.execute(
        {
          type: "user",
          name: "No scope supplied",
          description: "Regression test for mt#2663",
          content: "edobry omitted scope on this memory.create call",
          // scope intentionally omitted
        },
        {}
      )) as MemoryRecord;

      expect(capturedInput?.scope).toBe("project");
      expect(result.scope).toBe("project");
    });

    test("respects an explicit scope when provided", async () => {
      let capturedInput: MemoryCreateInput | undefined;
      const registry = createSharedCommandRegistry();
      registerMemoryCommands(registry, {
        memoryService: {
          ...makeFakeMemoryService(),
          create: async (input) => {
            capturedInput = input;
            return makeRecord({ id: "explicit-scope-1", scope: input.scope });
          },
        },
      });

      const cmd = registry.getCommand(CREATE_CMD);
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      const result = (await cmd!.execute(
        {
          type: "user",
          name: "Explicit scope",
          description: "Regression test for mt#2663",
          content: "edobry supplied scope=cross_project explicitly",
          scope: "cross_project",
        },
        {}
      )) as MemoryRecord;

      expect(capturedInput?.scope).toBe("cross_project");
      expect(result.scope).toBe("cross_project");
    });
  });

  // ── memory.update ───────────────────────────────────────────────────────────
  describe(UPDATE_CMD, () => {
    test(REGISTERED_MSG, () => {
      const registry = createSharedCommandRegistry();
      registerMemoryCommands(registry, {});
      const cmd = registry.getCommand(UPDATE_CMD);
      expect(cmd).toBeDefined();
      expect(cmd?.name).toBe("update");
      expect(cmd?.parameters["id"]?.required).toBe(true);
      expect(cmd?.parameters["name"]?.required).toBe(false);
    });

    test("returns updated record", async () => {
      const updated = makeRecord({ id: "mem-1", name: "Updated Name" });
      const registry = createSharedCommandRegistry();
      registerMemoryCommands(registry, makeDeps({ updateResult: updated }));

      const cmd = registry.getCommand(UPDATE_CMD);
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      const result = (await cmd!.execute(
        { id: "mem-1", name: "Updated Name" },
        {}
      )) as MemoryRecord;
      expect(result.name).toBe("Updated Name");
    });

    test("throws when memory is not found", async () => {
      const registry = createSharedCommandRegistry();
      registerMemoryCommands(registry, makeDeps({ updateResult: null }));

      const cmd = registry.getCommand(UPDATE_CMD);
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      await expect(cmd!.execute({ id: "missing" }, {})).rejects.toThrow(
        'Memory not found: "missing"'
      );
    });
  });

  // ── memory.delete ───────────────────────────────────────────────────────────
  describe(DELETE_CMD, () => {
    test(REGISTERED_MSG, () => {
      const registry = createSharedCommandRegistry();
      registerMemoryCommands(registry, {});
      const cmd = registry.getCommand(DELETE_CMD);
      expect(cmd).toBeDefined();
      expect(cmd?.name).toBe("delete");
      expect(cmd?.parameters["id"]?.required).toBe(true);
    });

    test("returns { deleted: true, id } on success", async () => {
      const registry = createSharedCommandRegistry();
      registerMemoryCommands(registry, makeDeps());

      const cmd = registry.getCommand(DELETE_CMD);
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      const result = (await cmd!.execute({ id: "mem-99" }, {})) as { deleted: boolean; id: string };
      expect(result.deleted).toBe(true);
      expect(result.id).toBe("mem-99");
    });
  });

  // ── memory.similar ──────────────────────────────────────────────────────────
  describe(SIMILAR_CMD, () => {
    test(REGISTERED_MSG, () => {
      const registry = createSharedCommandRegistry();
      registerMemoryCommands(registry, {});
      const cmd = registry.getCommand(SIMILAR_CMD);
      expect(cmd).toBeDefined();
      expect(cmd?.name).toBe("similar");
      expect(cmd?.parameters["id"]?.required).toBe(true);
      expect(cmd?.parameters["limit"]?.required).toBe(false);
      expect(cmd?.parameters["threshold"]?.required).toBe(false);
    });

    test("preserves partial and unavailable results alongside the legacy results field", async () => {
      const hits = [{ record: makeRecord(), score: 1 }];
      const memoryService: MemoryServiceSurface = {
        ...makeFakeMemoryService(),
        async similarWithStatus(_id, options) {
          if (options?.threshold === 0.8) {
            return {
              results: hits,
              backend: "embeddings",
              degraded: false,
              issue: "candidate-limit",
            };
          }
          return { results: [], backend: "none", degraded: true, issue: "source-unindexed" };
        },
      };
      const registry = createSharedCommandRegistry();
      registerMemoryCommands(registry, { memoryService });
      const command = registry.getCommand(SIMILAR_CMD);
      if (!command) throw new Error("Missing memory.similar");
      const input = { id: "mem#1", allProjects: true };

      expect(await command.execute({ ...input, threshold: 0.8 }, {})).toMatchObject({
        results: hits,
        issue: "candidate-limit",
      });
      expect(await command.execute(input, {})).toMatchObject({
        results: [],
        issue: "source-unindexed",
      });
    });

    test("returns similar results excluding the source id", async () => {
      // Service already filters out source — we verify the command passes results through
      const sourceId = "src-mem";
      const similar: MemorySearchResult[] = [
        { record: makeRecord({ id: "neighbor-1" }), score: 0.88 },
        { record: makeRecord({ id: "neighbor-2" }), score: 0.75 },
      ];
      const registry = createSharedCommandRegistry();
      registerMemoryCommands(registry, makeDeps({ similarResults: similar }));

      const cmd = registry.getCommand(SIMILAR_CMD);
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      const result = (await cmd!.execute({ id: sourceId }, {})) as {
        results: MemorySearchResult[];
      };
      expect(result.results).toHaveLength(2);
      // Source id must not appear in results
      const ids = result.results.map((r) => r.record.id);
      expect(ids).not.toContain(sourceId);
    });

    test("returns empty when no similar memories found", async () => {
      const registry = createSharedCommandRegistry();
      registerMemoryCommands(registry, makeDeps({ similarResults: [] }));

      const cmd = registry.getCommand(SIMILAR_CMD);
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      const result = (await cmd!.execute({ id: "any-id" }, {})) as {
        results: MemorySearchResult[];
      };
      expect(result.results).toHaveLength(0);
    });
  });

  describe("current guidance and replacement commands", () => {
    test("requests current search hits by default and honors both history controls", async () => {
      const flags: (boolean | undefined)[] = [];
      const memoryService: MemoryServiceSurface = {
        ...makeFakeMemoryService(),
        async search(_query, options) {
          flags.push(options?.filter?.excludeSuperseded);
          return { results: [], backend: "embeddings", degraded: false };
        },
      };
      const registry = createSharedCommandRegistry();
      registerMemoryCommands(registry, { memoryService });
      const command = registry.getCommand(SEARCH_CMD);
      if (!command) throw new Error("Missing memory search command");
      const query = "migration decision";

      await command.execute({ query }, {});
      await command.execute({ query, excludeSuperseded: false }, {});
      await command.execute({ query, includeSuperseded: true }, {});

      expect(flags).toEqual([true, false, false]);
      // An explicit exclusion wins when a caller supplies both switches.
      await command.execute({ query, excludeSuperseded: true, includeSuperseded: true }, {});
      expect(flags[3]).toBe(true);
      expect(command.parameters["excludeSuperseded"]?.defaultValue).toBeUndefined();
    });

    function replacementCommand() {
      const inputs: MemoryCreateInput[] = [];
      const memoryService: MemoryServiceSurface = {
        ...makeFakeMemoryService(),
        async supersede(oldId, input) {
          inputs.push(input);
          return { old: makeRecord({ id: oldId }), replacement: makeRecord() };
        },
      };
      const registry = createSharedCommandRegistry();
      registerMemoryCommands(registry, { memoryService });
      const command = registry.getCommand(SUPERSEDE_CMD);
      if (!command) throw new Error("Missing memory supersede command");
      const input = {
        oldId: "mem#123",
        name: "Decision",
        type: "project",
        description: "Revised decision",
        content: "Keep the old link",
        scope: "project",
      };
      return { command, inputs, input };
    }

    test("forwards tracking link replacements and removals in the supersede call", async () => {
      const { command, inputs, input } = replacementCommand();
      const change = { tracksTask: ["mt#2054"] };
      const removal = { tracksTask: [], tasks: [] };

      await command.execute({ ...input, associations: change }, {});
      await command.execute({ ...input, associations: removal }, {});

      expect(inputs.map((row) => row.associations)).toEqual([change, removal]);
      const schema = command.parameters["associations"]?.schema;
      expect(schema?.safeParse(removal).success).toBe(true);
      expect(schema?.safeParse({ tracksTask: "mt#2054" }).success).toBe(false);
    });

    test("rejects invalid tracking ids and unknown writes before replacing a memory", async () => {
      const { command, inputs, input } = replacementCommand();

      await expect(
        command.execute({ ...input, associations: { tracksTask: ["bad-id"] } }, {})
      ).rejects.toThrow(/valid task id/);
      await expect(
        command.execute({ ...input, associations: { tasks: ["mt#2054"] } }, {})
      ).rejects.toThrow(/ADR-012/);
      expect(inputs).toEqual([]);
    });

    test("leaves omitted provenance for the service and forwards explicit changes", async () => {
      const { command, inputs, input } = replacementCommand();
      const changes = {
        projectId: "78134acb-d6c6-42a7-b6aa-5addce860652",
        tags: [],
        sourceAgentId: "replacement agent",
        sourceSessionId: null,
        confidence: 0,
      };

      await command.execute(input, {});
      await command.execute({ ...input, ...changes }, {});

      expect(inputs).toHaveLength(2);
      for (const key of Object.keys(changes)) {
        expect(inputs[0]?.[key as keyof MemoryCreateInput]).toBeUndefined();
      }
      expect(inputs[1]).toMatchObject(changes);
    });
  });

  // ── memory.supersede ────────────────────────────────────────────────────────
  describe(SUPERSEDE_CMD, () => {
    test(REGISTERED_MSG, () => {
      const registry = createSharedCommandRegistry();
      registerMemoryCommands(registry, {});
      const cmd = registry.getCommand(SUPERSEDE_CMD);
      expect(cmd).toBeDefined();
      expect(cmd?.name).toBe("supersede");
      expect(cmd?.parameters["oldId"]?.required).toBe(true);
      expect(cmd?.parameters["reason"]?.required).toBe(false);
    });

    test("returns { old, replacement } from service", async () => {
      const oldRecord = makeRecord({ id: "old-1", name: "Old" });
      const replacement = makeRecord({ id: "new-1", name: "New" });
      const registry = createSharedCommandRegistry();
      registerMemoryCommands(
        registry,
        makeDeps({ supersedeResult: { old: oldRecord, replacement } })
      );

      const cmd = registry.getCommand(SUPERSEDE_CMD);
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      const result = (await cmd!.execute(
        {
          oldId: "old-1",
          type: "user",
          name: "New",
          description: "Updated memory",
          content: "edobry now prefers 4-space indent",
          scope: "user",
          reason: "preference changed",
        },
        {}
      )) as { old: MemoryRecord; replacement: MemoryRecord };

      expect(result.old.id).toBe("old-1");
      expect(result.replacement.id).toBe("new-1");
    });

    test("superseded record's metadata contains the reason", async () => {
      // The service writes metadata.supersession_reason — we verify the command
      // passes reason through (service is fake, so we capture the call).
      const REFINED_REASON = "refined understanding";
      let capturedReason: string | undefined;
      const fakeService: MemoryServiceSurface = {
        ...makeFakeMemoryService(),
        supersede: async (_oldId: string, _newInput: MemoryCreateInput, reason?: string) => {
          capturedReason = reason;
          const old = makeRecord({
            id: "old-1",
            supersededBy: "new-1",
            metadata: { supersession_reason: reason ?? null, superseded_at: "2025-01-01" },
          });
          const replacement = makeRecord({ id: "new-1" });
          return { old, replacement };
        },
      } satisfies MemoryServiceSurface;

      const registry = createSharedCommandRegistry();
      registerMemoryCommands(registry, { memoryService: fakeService });

      const cmd = registry.getCommand(SUPERSEDE_CMD);
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      const result = (await cmd!.execute(
        {
          oldId: "old-1",
          type: "user",
          name: "New",
          description: "Replacement",
          content: "edobry values type safety above all else",
          scope: "user",
          reason: REFINED_REASON,
        },
        {}
      )) as { old: MemoryRecord; replacement: MemoryRecord };

      expect(capturedReason).toBe(REFINED_REASON);
      expect(result.old.metadata?.["supersession_reason"]).toBe(REFINED_REASON);
    });
  });

  // ── memory.lineage ───────────────────────────────────────────────────────────
  describe(LINEAGE_CMD, () => {
    test(REGISTERED_MSG, () => {
      const registry = createSharedCommandRegistry();
      registerMemoryCommands(registry, {});
      const cmd = registry.getCommand(LINEAGE_CMD);
      expect(cmd).toBeDefined();
      expect(cmd?.name).toBe("lineage");
      expect(cmd?.parameters["id"]?.required).toBe(true);
      expect(cmd?.category).toBe(CommandCategory.MEMORY);
    });

    test("returns chain and truncated=false from service", async () => {
      const record1 = makeRecord({ id: "mem-a", name: "Ancestor" });
      const record2 = makeRecord({ id: "mem-b", name: "Descendant" });
      const lineageResult = { chain: [record1, record2], truncated: false };
      const registry = createSharedCommandRegistry();
      registerMemoryCommands(registry, makeDeps({ lineageResult }));

      const cmd = registry.getCommand(LINEAGE_CMD);
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      const result = (await cmd!.execute({ id: "mem-a" }, {})) as {
        chain: MemoryRecord[];
        truncated: boolean;
      };

      expect(result.truncated).toBe(false);
      expect(result.chain).toHaveLength(2);
      expect(result.chain[0]?.id).toBe("mem-a");
      expect(result.chain[1]?.id).toBe("mem-b");
    });

    test("passes truncated=true through when chain was truncated", async () => {
      const record1 = makeRecord({ id: "mem-x", name: "Truncated chain start" });
      const lineageResult = { chain: [record1], truncated: true };
      const registry = createSharedCommandRegistry();
      registerMemoryCommands(registry, makeDeps({ lineageResult }));

      const cmd = registry.getCommand(LINEAGE_CMD);
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      const result = (await cmd!.execute({ id: "mem-x" }, {})) as {
        chain: MemoryRecord[];
        truncated: boolean;
      };

      expect(result.truncated).toBe(true);
      expect(result.chain).toHaveLength(1);
    });
  });
});

// ---------------------------------------------------------------------------
// resolveMemoryIdInput — mem#N short id resolution (mt#2966)
//
// Mirrors asks.test.ts's "resolveAskIdInput (mt#2965)" describe block. The
// memory resolver's DB bridge (`resolveMemoryDbForPrefix`) gates on
// `persistence instanceof PersistenceProvider` (unlike ask's duck-typed
// `getAskDb`) — pre-existing mt#2696 behavior, unchanged by mt#2966 — so the
// fake `container.get("persistence")` here must be a real PersistenceProvider
// subclass instance, not a plain object literal.
// ---------------------------------------------------------------------------

describe("resolveMemoryIdInput (mt#2966)", () => {
  const MEMORY_UUID = "11111111-1111-1111-1111-111111111111";
  const PERSISTENCE_TYPES_MODULE = "@minsky/domain/persistence/types";

  /**
   * Build a fake `CommandExecutionContext` satisfying
   * `resolveMemoryDbForPrefix`'s narrow usage
   * (`ctx.container.has("persistence")` + `ctx.container.get("persistence")`
   * returning a real `PersistenceProvider` subclass instance) whose
   * `getDatabaseConnection()` resolves to `select()` — injectable so tests
   * can either return canned rows (resolution tests) or observe whether the
   * query ran at all (the mismatched-prefix short-circuit test).
   */
  async function fakeCtx(select: () => { from: (table: unknown) => unknown }) {
    const { PersistenceProvider } = await import(PERSISTENCE_TYPES_MODULE);

    class FakePersistenceProvider extends PersistenceProvider {
      readonly capabilities = { sql: true } as unknown as PersistenceCapabilities;
      getCapabilities() {
        return this.capabilities;
      }
      async initialize() {}
      async close() {}
      getConnectionInfo() {
        return "fake";
      }
      async getDatabaseConnection() {
        return { select };
      }
    }

    const provider = new FakePersistenceProvider();
    return {
      container: {
        has: (key: string) => key === "persistence",
        get: (_key: string) => provider,
      },
    } as any;
  }

  /** Resolve `select()` to a fixed set of candidate rows regardless of the query condition. */
  function fakeCtxWithRows(rows: Array<{ id: string; label?: string }>) {
    return fakeCtx(() => ({
      from: (_table: unknown) => ({
        where: (_cond: unknown) => Promise.resolve(rows),
      }),
    }));
  }

  test("passes a full uuid through unchanged", async () => {
    const ctx = await fakeCtxWithRows([]);
    const id = await resolveMemoryIdInput(MEMORY_UUID, ctx);
    expect(id).toBe(MEMORY_UUID);
  });

  test("resolves mem#7 to the row's uuid via the short_id column", async () => {
    const ctx = await fakeCtxWithRows([{ id: MEMORY_UUID, label: "my memory" }]);
    const id = await resolveMemoryIdInput("mem#7", ctx);
    expect(id).toBe(MEMORY_UUID);
  });

  test("REGRESSION (mt#2696 unchanged): an unambiguous 8-char hex prefix still resolves", async () => {
    const ctx = await fakeCtxWithRows([{ id: MEMORY_UUID, label: "my memory" }]);
    const id = await resolveMemoryIdInput(MEMORY_UUID.slice(0, 8), ctx);
    expect(id).toBe(MEMORY_UUID);
  });

  test("rejects a mismatched-entity short id (e.g. ask#3) without querying the DB", async () => {
    let queried = false;
    const ctx = await fakeCtx(() => {
      queried = true;
      return { from: () => ({ where: () => Promise.resolve([]) }) };
    });

    await expect(resolveMemoryIdInput("ask#3", ctx)).rejects.toThrow(/short id prefix mismatch/i);
    expect(queried).toBe(false);
  });

  test("throws a clean not-found error for a mem#N with no matching row", async () => {
    const ctx = await fakeCtxWithRows([]);
    await expect(resolveMemoryIdInput("mem#999", ctx)).rejects.toThrow(/not found/i);
  });
});

// ─── ADR-012 association vocabulary + tracksTask derivation (mt#4448) ─────────

describe("memory.create — association vocabulary and derivation (mt#4448)", () => {
  /**
   * A fake that CAPTURES the create input, so the derived `associations` can be asserted.
   * The shared `makeFakeMemoryService` above discards it. Injected rather than spied: the
   * command takes its service through deps, so observing the call needs no patching.
   */
  const NOT_REGISTERED = "memory.create not registered";

  /** Fetch the create command, failing loudly if registration regressed. */
  function createCommand(deps: MemoryCommandsDeps) {
    const registry = createSharedCommandRegistry();
    registerMemoryCommands(registry, deps);
    const cmd = registry.getCommand(CREATE_CMD);
    if (!cmd) throw new Error(NOT_REGISTERED);
    return cmd;
  }

  function makeCapturingDeps(): {
    deps: MemoryCommandsDeps;
    captured: { input?: MemoryCreateInput };
  } {
    const captured: { input?: MemoryCreateInput } = {};
    const base = makeFakeMemoryService();
    const service: MemoryServiceSurface = {
      ...base,
      create: async (input) => {
        captured.input = input;
        return makeRecord();
      },
    };
    return { deps: { memoryService: service }, captured };
  }

  async function runCreate(
    params: Record<string, unknown>
  ): Promise<{ input?: MemoryCreateInput }> {
    const { deps, captured } = makeCapturingDeps();
    const cmd = createCommand(deps);
    await cmd.execute({ type: "user", name: "m", description: "d", scope: "user", ...params }, {});
    return captured;
  }

  // AT4 — a retirement clause in the body populates tracksTask with no explicit argument.
  test("AT4: a 'Tracking task: mt#N' clause derives tracksTask without an associations arg", async () => {
    const captured = await runCreate({
      content: "Bridge until the real fix lands. Tracking task: mt#4448",
    });
    expect(captured.input?.associations?.["tracksTask"]).toEqual(["mt#4448"]);
  });

  test("AT4: a 'Budget: retire when mt#N ships' clause also derives it", async () => {
    const captured = await runCreate({
      content: "Workaround for the flaky path. Budget: retire when mt#1709 ships.",
    });
    expect(captured.input?.associations?.["tracksTask"]).toEqual(["mt#1709"]);
  });

  // AT5 — the negative control for derivation: no clause, no association.
  test("AT5: content with no retirement clause leaves associations empty", async () => {
    const captured = await runCreate({
      content: "edobry prefers incremental commits so failures are recoverable",
    });
    expect(captured.input?.associations ?? {}).toEqual({});
  });

  test("AT5: a BARE task mention is not a retirement clause and derives nothing", async () => {
    // The precision half. A looser extractor would mint the same noise this task just
    // removed from the backfill (9438 ids across 1146 records).
    const captured = await runCreate({
      content: "This came up while working on mt#4448 and mt#1709, but tracks neither.",
    });
    expect(captured.input?.associations ?? {}).toEqual({});
  });

  test("an explicit tracksTask argument always wins over derivation", async () => {
    const captured = await runCreate({
      content: "Tracking task: mt#4448",
      associations: { tracksTask: ["mt#9999"] },
    });
    expect(captured.input?.associations?.["tracksTask"]).toEqual(["mt#9999"]);
  });

  test("an explicit EMPTY tracksTask suppresses derivation rather than being overwritten", async () => {
    const captured = await runCreate({
      content: "Tracking task: mt#4448",
      associations: { tracksTask: [] },
    });
    expect(captured.input?.associations?.["tracksTask"]).toEqual([]);
  });

  test("an out-of-vocabulary key is rejected, naming the nearest valid type", async () => {
    const cmd = createCommand(makeCapturingDeps().deps);
    await expect(
      cmd.execute(
        {
          type: "user",
          name: "m",
          description: "d",
          scope: "user",
          content: "a genuine insight worth keeping",
          associations: { tasks: ["mt#4317"] },
        },
        {}
      )
    ).rejects.toThrow('Did you mean "relatedTask"');
  });

  test("force=true does NOT bypass the vocabulary check", async () => {
    // force covers the mt#960 derivation heuristic only. An override here would restore
    // the condition the mt#4448 census measured.
    const cmd = createCommand(makeCapturingDeps().deps);
    await expect(
      cmd.execute(
        {
          type: "user",
          name: "m",
          description: "d",
          scope: "user",
          content: "a genuine insight worth keeping",
          associations: { prs: ["3200"] },
          force: true,
        },
        {}
      )
    ).rejects.toThrow("not an ADR-012 association type");
  });
});

// ─── The PARAMETER SCHEMA itself (mt#4528) ───────────────────────────────────

describe("memory.create associations PARAMETER SCHEMA (mt#4528)", () => {
  /**
   * These parse the registered parameter's Zod schema DIRECTLY, and that is the whole point.
   *
   * Every test above calls `cmd.execute(...)`, which runs the handler body — and the handler
   * body is BENEATH the shared registry's parameter parse. So the runtime validator had 21
   * tests while the schema had none, and when mt#4448 tightened the schema to
   * `z.record(z.enum(...))` nothing here could see that Zod 4 treats an enum-keyed `record`
   * as EXHAUSTIVE. Every valid partial map was rejected in production; typecheck, lint, 445
   * tests and a reviewer APPROVE all passed over it.
   *
   * The defect lived in the one layer with no coverage. These tests are that layer.
   */
  function associationsSchema() {
    const registry = createSharedCommandRegistry();
    registerMemoryCommands(registry, makeDeps());
    const cmd = registry.getCommand(CREATE_CMD);
    const schema = cmd?.parameters["associations"]?.schema;
    if (!schema) throw new Error("memory.create has no associations parameter schema");
    return schema;
  }

  test("a single valid key is ACCEPTED — the regression case", () => {
    expect(associationsSchema().safeParse({ tracksTask: ["mt#4448"] }).success).toBe(true);
  });

  test("several valid keys are accepted", () => {
    const r = associationsSchema().safeParse({
      tracksTask: ["mt#1"],
      relatedTask: ["mt#2"],
      citedInReview: ["PR#3"],
    });
    expect(r.success).toBe(true);
  });

  test("an empty map is accepted", () => {
    expect(associationsSchema().safeParse({}).success).toBe(true);
  });

  test("every vocabulary key is individually accepted on its own", () => {
    // Guards the exhaustiveness bug directly: under `z.record` each of these fails because
    // the other seven are absent.
    for (const key of ASSOCIATION_TYPE_NAMES) {
      const r = associationsSchema().safeParse({ [key]: ["mt#1"] });
      expect({ key, ok: r.success }).toEqual({ key, ok: true });
    }
  });

  test("an out-of-vocabulary key is still REJECTED", () => {
    // The property the tightening was for — it must survive the fix.
    expect(associationsSchema().safeParse({ tasks: ["mt#4317"] }).success).toBe(false);
  });

  test("a valid key alongside an invalid one is rejected", () => {
    const r = associationsSchema().safeParse({ tracksTask: ["mt#1"], tasks: ["mt#2"] });
    expect(r.success).toBe(false);
  });

  test("a non-array value under a valid key is rejected", () => {
    expect(associationsSchema().safeParse({ tracksTask: "mt#1" }).success).toBe(false);
  });
});

describe("memory.update associations PARAMETER SCHEMA — removal must stay possible (mt#4528 SC4)", () => {
  /**
   * The update schema is deliberately NOT enum-keyed (PR #3295 R1): an empty array REMOVES a
   * key under this command's merge semantics, and the keys most needing removal are exactly
   * the out-of-vocabulary ones. An enum here would reject the very key you are deleting and
   * make the divergent records uncleanable through the supported write path.
   *
   * That was asserted in a comment and in domain-level `validateAssociations` tests, and NOT
   * at this schema — which is the same layer the mt#4528 defect lived in. The reviewer caught
   * it as SC4 Not Met, correctly: verifying the layer BENEATH the schema is what caused this
   * regression in the first place.
   */
  function updateAssociationsSchema() {
    const registry = createSharedCommandRegistry();
    registerMemoryCommands(registry, makeDeps());
    const cmd = registry.getCommand(UPDATE_CMD);
    const schema = cmd?.parameters["associations"]?.schema;
    if (!schema) throw new Error("memory.update has no associations parameter schema");
    return schema;
  }

  test("an empty array under an OUT-OF-VOCABULARY key is accepted — this is key removal", () => {
    expect(updateAssociationsSchema().safeParse({ tasks: [] }).success).toBe(true);
    expect(updateAssociationsSchema().safeParse({ docs: [], prs: [] }).success).toBe(true);
  });

  test("an empty array under a vocabulary key is accepted", () => {
    expect(updateAssociationsSchema().safeParse({ tracksTask: [] }).success).toBe(true);
  });

  test("a normal vocabulary write is accepted", () => {
    expect(updateAssociationsSchema().safeParse({ tracksTask: ["mt#1"] }).success).toBe(true);
  });

  test("a non-array value is still rejected", () => {
    expect(updateAssociationsSchema().safeParse({ tracksTask: "mt#1" }).success).toBe(false);
  });

  test("update's schema is NOT the create schema — they diverge deliberately", () => {
    // If someone later "unifies" these, this fails and points at the reason.
    const createRegistry = createSharedCommandRegistry();
    registerMemoryCommands(createRegistry, makeDeps());
    const createSchema = createRegistry.getCommand(CREATE_CMD)?.parameters["associations"]?.schema;
    if (!createSchema) throw new Error("memory.create has no associations parameter schema");

    expect(createSchema.safeParse({ tasks: [] }).success).toBe(false);
    expect(updateAssociationsSchema().safeParse({ tasks: [] }).success).toBe(true);
  });
});

// ─── projectId PARAMETER SCHEMA (mt#4668, SC5) ────────────────────────────────
//
// `memories.project_id` moved from `text` to a `uuid` FK against `projects.id` (mt#4668).
// A malformed value must be rejected HERE — at the schema the MCP/CLI dispatch layer parses
// BEFORE `execute()` runs (`convertMcpArgsToParameters` / `normalizeCliParameters`) — with a
// message naming the parameter, rather than reaching the driver as a raw `22P02 invalid input
// syntax for type uuid`. Mirrors the associations-schema tests above: `cmd.execute(...)` in
// every other describe block in this file calls the handler body directly and bypasses that
// dispatch-layer parse, so only a direct `schema.safeParse(...)` on the registered parameter
// actually exercises the boundary SC5 requires.
describe("memory commands projectId PARAMETER SCHEMA (mt#4668, SC5)", () => {
  const VALID_UUID = "3ac3d147-2b6f-4cf9-a52a-2b6e32d3c5fe";
  const MALFORMED = "not-a-uuid";

  function projectIdSchema(commandId: string) {
    const registry = createSharedCommandRegistry();
    registerMemoryCommands(registry, makeDeps());
    const cmd = registry.getCommand(commandId);
    const schema = cmd?.parameters["projectId"]?.schema;
    if (!schema) throw new Error(`${commandId} has no projectId parameter schema`);
    return schema;
  }

  // memory.search / memory.list: plain `z.string().uuid()`, no `.nullable()` — projectId is a
  // read-side FILTER, never a value being written, so there's no "clear it" case to support.
  for (const commandId of [SEARCH_CMD, LIST_CMD]) {
    test(`${commandId}: a malformed projectId is rejected`, () => {
      expect(projectIdSchema(commandId).safeParse(MALFORMED).success).toBe(false);
    });

    test(`${commandId}: a well-formed uuid is accepted`, () => {
      expect(projectIdSchema(commandId).safeParse(VALID_UUID).success).toBe(true);
    });
  }

  // memory.create / memory.update / memory.supersede: `.nullable()` too — a write path, where
  // an explicit `null` clears the field (see each command's execute() body above).
  for (const commandId of [CREATE_CMD, UPDATE_CMD, SUPERSEDE_CMD]) {
    test(`${commandId}: a malformed projectId is rejected`, () => {
      expect(projectIdSchema(commandId).safeParse(MALFORMED).success).toBe(false);
    });

    test(`${commandId}: a well-formed uuid is accepted`, () => {
      expect(projectIdSchema(commandId).safeParse(VALID_UUID).success).toBe(true);
    });

    test(`${commandId}: null is accepted (clears the field)`, () => {
      expect(projectIdSchema(commandId).safeParse(null).success).toBe(true);
    });
  }
});
