import { SimilaritySearchService } from "../../similarity/similarity-search-service";
import type { EmbeddingService } from "../../ai/embeddings/types";
import type { VectorStorage } from "../../storage/vector/types";
import type { SimilarityBackend } from "../../similarity/types";
import {
  EmbeddingsSimilarityBackend,
  EMBEDDINGS_BACKEND_NAME,
} from "../../similarity/backends/embeddings-backend";
import { LexicalSimilarityBackend } from "../../similarity/backends/lexical-backend";
import type { SearchTool } from "./tool-search-catalog";
import { ToolKeywordBackend } from "./tool-keyword-backend";
import { createEmbeddingServiceFromConfig } from "../../ai/embedding-service-factory";
import { createToolsVectorStorageFromConfig } from "../../storage/vector/vector-storage-factory";
import { getEmbeddingDimension } from "../../ai/embedding-models";
import { getConfiguration } from "../../configuration";
import {
  sharedCommandRegistry,
  type CommandRegistry,
} from "../../../../../src/adapters/shared/command-registry";
import type { PersistenceProvider } from "../../persistence/types";

export interface ToolSimilarityCoreOptions {
  /** A custom registry selects local search because the vector index covers shared commands. */
  registry?: Pick<CommandRegistry, "getCommand" | "getAllCommands">;
  candidates?: SearchTool[];
  scoring?: ToolScoring;
  disableEmbeddings?: boolean;
  persistenceProvider: PersistenceProvider;
}

interface ToolScoring {
  embedding: Pick<EmbeddingService, "generateEmbedding">;
  storage: Pick<VectorStorage, "cosineScores">;
}

/** Score exactly the registered candidates, independent of stale rows in the shared index. */
function catalogEmbeddings(
  { embedding, storage }: ToolScoring,
  ids: ReadonlySet<string>
): SimilarityBackend {
  return {
    name: EMBEDDINGS_BACKEND_NAME,
    isAvailable: async () => typeof storage.cosineScores === "function",
    async search(query) {
      if (!storage.cosineScores || ids.size === 0) return [];
      try {
        const vector =
          query.queryVector ??
          (await embedding.generateEmbedding(query.queryText ?? "", "similarity-search"));
        const norm = Math.hypot(...vector);
        if (!Number.isFinite(norm) || norm === 0) throw new Error("Invalid search vector");
        const scores = await storage.cosineScores(vector, [...ids]);
        const best = new Map<string, number>();
        for (const { id, cosine } of scores) {
          if (!ids.has(id) || !Number.isFinite(cosine)) continue;
          const previous = best.get(id);
          if (previous === undefined || previous < cosine) best.set(id, cosine);
        }
        // Order by signed cosine first. Tool scores expose the same non-negative range
        // as the unit-vector conversion in the ordinary embeddings backend.
        return [...best]
          .sort(([a, left], [b, right]) => right - left || (a < b ? -1 : a > b ? 1 : 0))
          .slice(0, query.limit)
          .map(([id, cosine]) => ({ id, score: Math.max(0, Math.min(1, cosine)) }));
      } catch {
        // The fallback service logs errors. The provider's message can contain query text.
        throw new Error("Unable to score the current tool catalog");
      }
    },
  };
}

export async function createToolSimilarityCore(options: ToolSimilarityCoreOptions) {
  const selected = options.candidates?.map((row) => [row.id, row] as const);
  const entries = selected && new Map(selected);
  const registry = entries
    ? {
        getAllCommands: () => Array.from(entries.values()),
        getCommand: (id: string) => entries.get(id),
      }
    : (options.registry ?? sharedCommandRegistry);
  let embeddings: SimilarityBackend | null = null;
  const ids = entries && new Set(entries.keys());
  if (ids && options.scoring && !options.disableEmbeddings) {
    embeddings = catalogEmbeddings(options.scoring, ids);
  } else if (!options.registry && !options.disableEmbeddings) {
    const cfg = getConfiguration();
    const model = cfg?.embeddings?.model || "text-embedding-3-small";
    const dimension = getEmbeddingDimension(model, 1536);
    try {
      const embedding = await createEmbeddingServiceFromConfig();
      const storage = await createToolsVectorStorageFromConfig(
        dimension,
        options.persistenceProvider
      );
      embeddings = ids
        ? catalogEmbeddings({ embedding, storage }, ids)
        : new EmbeddingsSimilarityBackend(embedding, storage);
    } catch {
      embeddings = null; // Treat embeddings as unavailable when misconfigured in tests
    }
  }

  // Tool-specific keyword backend for intent-based matching
  const keywords = new ToolKeywordBackend(registry);

  // Build lexical resolvers from the same registry as keyword search
  const lexical = new LexicalSimilarityBackend({
    getById: async (id: string) => {
      try {
        return registry.getCommand(id) ?? null;
      } catch {
        return null;
      }
    },
    listCandidateIds: async () => {
      const tools = registry.getAllCommands();
      return tools.map((t) => t.id);
    },
    getContent: async (id: string) => {
      const tool = registry.getCommand(id);
      if (!tool) return "";

      // Extract same content as ToolEmbeddingService for consistency
      const parts = [tool.name, tool.description, tool.category.toLowerCase()];

      // Add parameter names and descriptions if available
      if (tool.parameters) {
        Object.entries(tool.parameters).forEach(([paramName, paramDef]) => {
          parts.push(paramName);
          if (paramDef.description) {
            parts.push(paramDef.description);
          }
        });
      }

      return parts.filter(Boolean).join(" ");
    },
  });

  // Fallback order: embeddings -> ai (future) -> keywords -> lexical
  const backends = [embeddings, /* ai (future) */ keywords, lexical].filter(
    (b): b is NonNullable<typeof b> => b != null
  );
  return new SimilaritySearchService(backends);
}
