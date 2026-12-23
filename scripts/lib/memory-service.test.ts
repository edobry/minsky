import { describe, expect, test } from "bun:test";
import { buildMemoryService, type MemoryServiceFactories } from "./memory-service";

const EMBEDDING_FAILURE = "embedding factory failed";

const fakeBootstrap = async () => ({
  persistence: {} as never,
  connection: {} as never,
});

function recordingFactories(failEmbedding = false) {
  const calls: string[] = [];
  const factories: MemoryServiceFactories = {
    createEmbeddingService: async () => {
      calls.push("embedding");
      if (failEmbedding) throw new Error(EMBEDDING_FAILURE);
      return {};
    },
    createVectorStorage: async () => {
      calls.push("vector");
      return {};
    },
    createMemoryService: () => {
      calls.push("service");
      return {} as never;
    },
  };
  return { calls, factories };
}

describe("buildMemoryService init order", () => {
  test("embedding-first creates embedding service before vector storage", async () => {
    const { calls, factories } = recordingFactories();
    await buildMemoryService("Backfill", "embedding-first", factories, fakeBootstrap);
    expect(calls).toEqual(["embedding", "vector", "service"]);
  });

  test("vector-first creates vector storage before embedding service", async () => {
    const { calls, factories } = recordingFactories();
    await buildMemoryService("Normalization", "vector-first", factories, fakeBootstrap);
    expect(calls).toEqual(["vector", "embedding", "service"]);
  });

  test("embedding-first short-circuits on embedding failure before touching vector storage", async () => {
    const { calls, factories } = recordingFactories(true);
    await expect(
      buildMemoryService("Backfill", "embedding-first", factories, fakeBootstrap)
    ).rejects.toThrow(EMBEDDING_FAILURE);
    expect(calls).toEqual(["embedding"]);
  });

  test("vector-first creates vector storage even when embedding fails", async () => {
    const { calls, factories } = recordingFactories(true);
    await expect(
      buildMemoryService("Normalization", "vector-first", factories, fakeBootstrap)
    ).rejects.toThrow(EMBEDDING_FAILURE);
    expect(calls).toEqual(["vector", "embedding"]);
  });
});
