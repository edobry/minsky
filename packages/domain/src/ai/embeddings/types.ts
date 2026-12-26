import type { UsageOperation } from "@minsky/domain/ai/internal-usage";

export interface EmbeddingService {
  generateEmbedding(content: string, operation?: UsageOperation): Promise<number[]>;
  generateEmbeddings(contents: string[], operation?: UsageOperation): Promise<number[][]>;
}
