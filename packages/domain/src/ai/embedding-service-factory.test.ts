import { describe, test, expect } from "bun:test";
import { createPrimaryEmbeddingServiceFromConfig } from "./embedding-service-factory";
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
