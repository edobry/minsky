import "reflect-metadata";
import { expect, test } from "bun:test";
import { FakePersistenceProvider } from "../../persistence/fake-persistence-provider";
import {
  CommandCategory,
  createSharedCommandRegistry,
} from "../../../../../src/adapters/shared/command-registry";
import { ToolSearchCatalog } from "./tool-search-catalog";
import { ToolSimilarityService } from "./tool-similarity-service";

const sharedKey = "session_edit-file";
const readId = "session.read_file";
const sharedId = "session.edit-file";
const hiddenId = "session.inspect";
const taskId = "tasks.list";
const zircon = "zircon";
const readKey = "session_read_file";
const rows = [
  { id: readId, description: "Read zircon", keys: [readId, readKey] },
  { id: sharedId, description: "Edit zircon", keys: [sharedId, sharedKey] },
  { id: taskId, description: "List zircon", keys: [taskId, "tasks_list"] },
];

function hiddenRegistry() {
  const registry = createSharedCommandRegistry();
  registry.registerCommand({
    id: hiddenId,
    name: zircon,
    description: "Private fixture",
    category: CommandCategory.SESSION,
    parameters: {},
    execute: async () => {
      throw new Error("A lookup cannot invoke a command");
    },
  });
  return registry;
}

test("the shared-only top hit cannot displace the only allowed keyword result", async () => {
  const catalog = new ToolSearchCatalog(rows.filter((row) => row.id === readId));
  const service = new ToolSimilarityService(new FakePersistenceProvider(), {
    registry: hiddenRegistry(),
    catalog,
  });
  expect(await service.searchByText(zircon, 1)).toEqual([{ id: readId, score: 0.5 }]);
});

test("semantic search scores only visible category IDs once and orders before limiting", async () => {
  const queries: string[] = [];
  const requests: string[][] = [];
  const catalog = new ToolSearchCatalog(rows);
  const service = new ToolSimilarityService(new FakePersistenceProvider(), {
    registry: hiddenRegistry(),
    catalog,
    scoring: {
      embedding: {
        generateEmbedding: async (query: string) => {
          queries.push(query);
          return [1, 0];
        },
      },
      storage: {
        cosineScores: async (vector: number[], ids: readonly string[]) => {
          requests.push([...ids]);
          if (vector[0] !== 1) throw new Error("Unexpected query");
          return [
            { id: hiddenId, cosine: 1 },
            { id: "deleted", cosine: 1 },
            { id: taskId, cosine: 1 },
            { id: sharedId, cosine: 0.6 },
            { id: readId, cosine: 0.8 },
            { id: readId, cosine: 0.2 },
            { id: readKey, cosine: 1 },
          ];
        },
      },
    },
  });
  const hits = await service.searchByText("text query", 1, undefined, CommandCategory.SESSION);
  expect(queries).toEqual(["text query"]);
  expect(requests).toEqual([[sharedId, readId]]);
  expect(hits).toEqual([{ id: readId, score: 0.8 }]);
});

test("a shared seed uses only existing query material and excludes itself before scoring", async () => {
  const registry = hiddenRegistry();
  registry.registerCommand({
    id: sharedId,
    name: "edit-file",
    description: "Edit zircon",
    category: CommandCategory.SESSION,
    parameters: {},
    execute: async () => ({}),
  });
  const queries: string[] = [];
  const requested: string[][] = [];
  const service = new ToolSimilarityService(new FakePersistenceProvider(), {
    registry,
    catalog: new ToolSearchCatalog(rows),
    scoring: {
      embedding: {
        generateEmbedding: async (value) => {
          queries.push(value);
          return [1, 0];
        },
      },
      storage: {
        cosineScores: async (_, ids) => {
          requested.push([...ids]);
          return [
            { id: sharedId, cosine: 1 },
            { id: taskId, cosine: 0.4 },
            { id: readId, cosine: 0.6 },
          ];
        },
      },
    },
  });
  const result = await service.similarToTool(sharedId, 1);
  expect(queries).toEqual(["edit-file Edit zircon SESSION"]);
  expect(requested).toEqual([[readId, taskId]]);
  expect(result).toEqual([{ id: readId, score: 0.6 }]);
  expect(await service.similarToTool(hiddenId)).toEqual([]);
  expect(await service.similarToTool("missing")).toEqual([]);
  for (const key of [readId, readKey, sharedKey]) {
    const neighbors = await service.similarToTool(key, 1);
    expect(neighbors).toHaveLength(1);
    expect(neighbors[0]?.id).not.toBe(key === sharedKey ? sharedId : readId);
  }
  expect(queries).toHaveLength(1);
});

test("an empty semantic result still permits a local native match without querying twice", async () => {
  let calls = 0;
  const service = new ToolSimilarityService(new FakePersistenceProvider(), {
    registry: hiddenRegistry(),
    catalog: new ToolSearchCatalog(rows),
    scoring: {
      embedding: {
        generateEmbedding: async () => {
          calls += 1;
          return [1, 0];
        },
      },
      storage: { cosineScores: async () => [] },
    },
  });
  expect(await service.searchByText("read zircon", 1)).toEqual([{ id: readId, score: 1 }]);
  for (const key of [readId, readKey]) {
    expect(await service.searchByText(key, 1)).toEqual([{ id: readId, score: 1 }]);
  }
  expect(await service.searchByText(readKey, 1, undefined, CommandCategory.TASKS)).toEqual([]);
  expect(calls).toBe(1);
});

test("unsupported and failed semantic scoring fall back, empty success leaves shared hits empty", async () => {
  const registry = hiddenRegistry();
  const catalog = new ToolSearchCatalog([
    { id: hiddenId, description: "Private fixture", keys: [hiddenId] },
  ]);
  const requests: string[] = [];
  for (const kind of ["unsupported", "empty", "failed", "invalid"]) {
    const service = new ToolSimilarityService(new FakePersistenceProvider(), {
      registry,
      catalog,
      scoring: {
        embedding: {
          generateEmbedding: async () => {
            requests.push(kind);
            return kind === "invalid" ? [0, 0] : [1, 0];
          },
        },
        storage:
          kind === "unsupported"
            ? {}
            : {
                cosineScores: async () => {
                  if (kind === "failed") throw new Error("Synthetic failure");
                  return [];
                },
              },
      },
    });
    const result = await service.searchByText("private", 1);
    expect(result.map((entry) => entry.id)).toEqual(kind === "empty" ? [] : [hiddenId]);
  }
  expect(requests).toEqual(["empty", "failed", "invalid"]);
});

test("lexical tokens reach direct tools even when no keyword qualifies", async () => {
  const service = new ToolSimilarityService(new FakePersistenceProvider(), {
    registry: hiddenRegistry(),
    catalog: new ToolSearchCatalog([{ id: readId, description: "Go", keys: [readId] }]),
  });
  const result = await service.searchByText("go");
  expect(result.map(({ id }) => id)).toEqual([readId]);
  expect(result[0]?.score).toBeGreaterThan(0);
  expect(await service.searchByText(" ")).toEqual([]);
});

test("invalid and tied store results are bounded and sorted before converting scores", async () => {
  const service = new ToolSimilarityService(new FakePersistenceProvider(), {
    registry: hiddenRegistry(),
    catalog: new ToolSearchCatalog(rows),
    scoring: {
      embedding: { generateEmbedding: async () => [1, 0] },
      storage: {
        cosineScores: async () => [
          { id: readId, cosine: -1 },
          { id: sharedId, cosine: -0.5 },
          { id: taskId, cosine: Number.NaN },
          { id: taskId, cosine: -0.5 },
        ],
      },
    },
  });
  expect(await service.searchByText("quartz", 3)).toEqual([
    { id: sharedId, score: 0 },
    { id: taskId, score: 0 },
    { id: readId, score: 0 },
  ]);
});

test("duplicate and malformed declarations cannot supply or redirect a seed", () => {
  const colliding = new ToolSearchCatalog(
    [
      ...rows,
      { id: "alias.conflict", description: "Unrelated", keys: ["alias.conflict", readKey] },
      { id: "invalid.thing", description: "Unregistered", keys: ["other"] },
      { id: " ", description: "Missing", keys: [" "] },
      { id: " padded ", description: "Malformed", keys: [" padded "] },
      { id: "wrong.type", description: "Broken", keys: null },
    ].map((value) => JSON.parse(JSON.stringify(value)))
  );
  expect(colliding.resolve(readKey)).toBeUndefined();
  expect(colliding.resolve(readId)?.id).toBe(readId);
  expect(colliding.resolve("other")).toBeUndefined();
  expect(colliding.resolve(" padded ")).toBeUndefined();
  expect(colliding.resolve("wrong.type")).toBeUndefined();
  const repeated = new ToolSearchCatalog([
    ...rows,
    { id: readId, description: "Stale", keys: [readId] },
  ]);
  expect(repeated.resolve(readId)).toBeUndefined();
  expect(repeated.resolve(readKey)).toBeUndefined();
});

test("an empty index still finds the server replacement of a shared definition", async () => {
  const registry = hiddenRegistry();
  const description = "Current zircon";
  const catalog = new ToolSearchCatalog(
    [{ id: hiddenId, description, keys: [hiddenId] }],
    registry
  );
  const queries: string[] = [];
  const service = new ToolSimilarityService(new FakePersistenceProvider(), {
    registry,
    catalog,
    scoring: {
      embedding: {
        generateEmbedding: async (query) => {
          queries.push(query);
          return [1, 0];
        },
      },
      storage: { cosineScores: async () => [] },
    },
  });
  expect(await service.searchByText(zircon, 1)).toEqual([{ id: hiddenId, score: 0.5 }]);
  expect(await service.searchByText("private", 1)).toEqual([]);
  expect(queries).toEqual([zircon, "private"]);
});

test("rank lexical and keyword matches together before limiting local results", async () => {
  // Short words match the first definition only through lexical tokens.
  // The second gets the weaker task intent match for "to" in "todo".
  const go = "native.go";
  const catalog = new ToolSearchCatalog([
    { id: taskId, description: "List items", keys: [taskId] },
    { id: go, description: "Go to", keys: [go] },
  ]);
  for (const scoring of [
    undefined,
    {
      embedding: { generateEmbedding: async () => [1, 0] },
      storage: { cosineScores: async () => [] },
    },
  ]) {
    const service = new ToolSimilarityService(new FakePersistenceProvider(), {
      registry: hiddenRegistry(),
      catalog,
      scoring,
    });
    const query = "go to";
    const page = await service.searchByText(query, 2);
    expect(page.map((hit) => hit.id)).toEqual([go, taskId]);
    expect(page[0]?.score).toBeGreaterThan(page[1]?.score ?? 0);
    expect(await service.searchByText(query, 1)).toEqual(page.slice(0, 1));
  }
});
