import { SimilaritySearchService } from "../../similarity/similarity-search-service";
import { EmbeddingsSimilarityBackend } from "../../similarity/backends/embeddings-backend";
import { LexicalSimilarityBackend } from "../../similarity/backends/lexical-backend";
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
  disableEmbeddings?: boolean;
  persistenceProvider: PersistenceProvider;
}

export async function createToolSimilarityCore(options: ToolSimilarityCoreOptions) {
  const registry = options.registry ?? sharedCommandRegistry;
  let embeddings: EmbeddingsSimilarityBackend | null = null;
  if (!options.registry && !options.disableEmbeddings) {
    const cfg = getConfiguration();
    const model = cfg?.embeddings?.model || "text-embedding-3-small";
    const dimension = getEmbeddingDimension(model, 1536);
    try {
      const embedding = await createEmbeddingServiceFromConfig();
      const storage = await createToolsVectorStorageFromConfig(
        dimension,
        options.persistenceProvider
      );
      embeddings = new EmbeddingsSimilarityBackend(embedding, storage);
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
        return registry.getCommand(id) as { id: string } | null;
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
