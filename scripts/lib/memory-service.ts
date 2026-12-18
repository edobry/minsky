/**
 * Builds a `MemoryService` wired to the configured Postgres + vector storage +
 * embedding service, for the one-shot memory-association scripts under
 * `scripts/` (mt#5366). Opens a connection only; mutates nothing by itself.
 */

import "reflect-metadata";
import type { MemoryServiceSurface, MemoryServiceDb } from "@minsky/domain/memory/memory-service";
import { bootstrapPersistence } from "./backfill-common";

/**
 * `label` is the subject of the persistence error messages (see
 * `bootstrapPersistence`), so each script keeps its own wording.
 */
export async function buildMemoryService(label = "Backfill"): Promise<MemoryServiceSurface> {
  const { createEmbeddingServiceFromConfig } = await import(
    "@minsky/domain/ai/embedding-service-factory"
  );
  const { createVectorStorageForDomain } = await import(
    "@minsky/domain/storage/vector/vector-storage-factory"
  );
  const { MemoryService } = await import("@minsky/domain/memory");

  const { persistence, connection } = await bootstrapPersistence(label);

  return new MemoryService({
    db: connection as MemoryServiceDb,
    vectorStorage: await createVectorStorageForDomain("memory", 1536, persistence),
    embeddingService: await createEmbeddingServiceFromConfig(),
  });
}
