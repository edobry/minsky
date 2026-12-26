import { describe, test, expect } from "bun:test";
import {
  createEmbeddingServiceFromConfig,
  createPrimaryEmbeddingServiceFromConfig,
} from "./embedding-service-factory";
import { GeminiEmbeddingService } from "@minsky/domain/ai/embedding-service-gemini";
import { InternalUsageMeter, type InternalUsageEvent } from "@minsky/domain/ai/internal-usage";
import { EmbeddingsHealthTracker } from "@minsky/domain/ai/embeddings-health-tracker";
import { LocalEmbeddingService } from "@minsky/domain/ai/embedding-service-local";
import type { EmbeddingService } from "./embeddings/types";

function provider(name: string, fail?: Error): EmbeddingService & { name: string } {
  const answer = async <T>(value: T): Promise<T> => {
    if (fail) throw fail;
    return value;
  };
  return {
    name,
    generateEmbedding: () => answer([1, 0]),
    generateEmbeddings: (contents: string[]) => answer(contents.map(() => [1, 0])),
  };
}

describe("embedding usage", () => {
  const marker = "private-input-sentinel";
  const operation = "memory-index";
  const input = [marker, "second"];

  test("local hashing counts a batch once and does not claim remote usage", async () => {
    const events: InternalUsageEvent[] = [];
    const meter = new InternalUsageMeter(
      (event) => events.push(event),
      () => 123
    );
    const local = new LocalEmbeddingService(3, false, meter);

    const batch = await local.generateEmbeddings(input, operation);

    expect(batch.map((vector) => vector.length)).toEqual([3, 3]);
    expect(events).toMatchObject([
      {
        provider: "local",
        route: "local",
        model: "local-hash",
        operation,
        inputs: 2,
        inputTokens: null,
      },
    ]);
    expect(JSON.stringify(events)).not.toContain(marker);
  });

  test("Gemini counts the separate requests it makes and distinguishes missing usage", async () => {
    const events: InternalUsageEvent[] = [];
    let calls = 0;
    const service = new GeminiEmbeddingService(marker, 1, undefined, undefined, {
      meter: new InternalUsageMeter(
        (event) => events.push(event),
        () => 123
      ),
      send: async () => {
        calls++;
        return Response.json({
          embedding: { values: [calls] },
          usageMetadata: calls === 1 ? { promptTokenCount: 4 } : undefined,
        });
      },
    });

    expect(await service.generateEmbeddings(input, operation)).toEqual([[1], [2]]);
    expect(events).toMatchObject([
      { provider: "google", operation, inputs: 1, inputTokens: 4, retry: false },
      { provider: "google", operation, inputs: 1, inputTokens: null, retry: false },
    ]);
    expect(JSON.stringify(events)).not.toContain(marker);
  });

  test("the quota fallback preserves operation labels for singles and batches", async () => {
    const events: InternalUsageEvent[] = [];
    const local = new LocalEmbeddingService(
      3,
      false,
      new InternalUsageMeter(
        (event) => events.push(event),
        () => 123
      )
    );
    const service = await createEmbeddingServiceFromConfig({
      readConfig: () => ({ embeddings: { provider: "openai", fallbackProvider: "local" } }),
      createProvider: async (name) =>
        name === "local" ? local : provider(name, new Error("insufficient_quota")),
    });

    try {
      await service.generateEmbedding(marker, "memory-search");
      await service.generateEmbeddings(input, operation);
      expect(events).toMatchObject([
        { provider: "local", operation: "memory-search", inputs: 1 },
        { provider: "local", operation, inputs: 2 },
      ]);
    } finally {
      EmbeddingsHealthTracker.resetForTest();
    }
  });
});

describe("createPrimaryEmbeddingServiceFromConfig", () => {
  test("creates the primary provider and never the configured fallback", async () => {
    const created: string[] = [];
    const service = await createPrimaryEmbeddingServiceFromConfig({
      readConfig: () => ({ embeddings: { provider: "openai", fallbackProvider: "gemini" } }),
      createProvider: async (name) => {
        created.push(name);
        return provider(name);
      },
    });

    expect(created).toEqual(["openai"]);
    expect((service as { name?: string }).name).toBe("openai");
  });

  test("a quota error from the primary surfaces: nothing is sent anywhere else", async () => {
    // The default service answers this error by moving to the fallback
    // provider. A caller that took the primary alone must see the error.
    const quota = new Error("429 insufficient_quota");
    const created: string[] = [];
    const service = await createPrimaryEmbeddingServiceFromConfig({
      readConfig: () => ({ embeddings: { provider: "openai", fallbackProvider: "gemini" } }),
      createProvider: async (name) => {
        created.push(name);
        return provider(name, name === "openai" ? quota : undefined);
      },
    });

    await expect(service.generateEmbeddings(["a sentence"])).rejects.toThrow("insufficient_quota");
    expect(created).toEqual(["openai"]);
  });

  test("with no embeddings provider set, the primary is the AI default provider, then openai", async () => {
    const named = async (config: Parameters<typeof createPrimaryEmbeddingServiceFromConfig>[0]) =>
      ((await createPrimaryEmbeddingServiceFromConfig(config)) as { name?: string }).name;
    const createProvider = async (name: string) => provider(name);

    expect(
      await named({ readConfig: () => ({ ai: { defaultProvider: "gemini" } }), createProvider })
    ).toBe("gemini");
    expect(await named({ readConfig: () => ({}), createProvider })).toBe("openai");
  });
});
