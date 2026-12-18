/**
 * Builds a `MemoryService` wired to the configured Postgres + vector storage +
 * embedding service, for the one-shot memory-association scripts under
 * `scripts/` (mt#5366). Opens a connection only; mutates nothing by itself.
 */

import "reflect-metadata";
import type { PersistenceProvider } from "@minsky/domain/persistence/types";
import type { MemoryServiceSurface, MemoryServiceDb } from "@minsky/domain/memory/memory-service";
import { bootstrapPersistence } from "./backfill-common";

/**
 * Which collaborator is created first. The scripts differ, and a failure in
 * the first one short-circuits the second, so the order is observable:
 * - `embedding-first`: backfill-memory-associations, rederive-memory-associations
 * - `vector-first`: normalize-memory-associations
 */
export type MemoryServiceInitOrder = "embedding-first" | "vector-first";

/** The collaborator factories; injectable so the init order can be tested. */
export interface MemoryServiceFactories {
  createEmbeddingService: () => Promise<unknown>;
  createVectorStorage: (persistence: PersistenceProvider) => Promise<unknown>;
  createMemoryService: (deps: {
    db: MemoryServiceDb;
    vectorStorage: unknown;
    embeddingService: unknown;
  }) => MemoryServiceSurface;
}

async function loadDefaultFactories(): Promise<MemoryServiceFactories> {
  const { createEmbeddingServiceFromConfig } = await import(
    "@minsky/domain/ai/embedding-service-factory"
  );
  const { createVectorStorageForDomain } = await import(
    "@minsky/domain/storage/vector/vector-storage-factory"
  );
  const { MemoryService } = await import("@minsky/domain/memory");
  return {
    createEmbeddingService: () => createEmbeddingServiceFromConfig(),
    createVectorStorage: (persistence) => createVectorStorageForDomain("memory", 1536, persistence),
    createMemoryService: (deps) =>
      new MemoryService(deps as ConstructorParameters<typeof MemoryService>[0]),
  };
}

/**
 * `label` is the subject of the persistence error messages (see
 * `bootstrapPersistence`), so each script keeps its own wording.
 */
export async function buildMemoryService(
  label: string,
  order: MemoryServiceInitOrder,
  factories?: MemoryServiceFactories,
  bootstrap: typeof bootstrapPersistence = bootstrapPersistence
): Promise<MemoryServiceSurface> {
  const f = factories ?? (await loadDefaultFactories());
  const { persistence, connection } = await bootstrap(label);

  let embeddingService: unknown;
  let vectorStorage: unknown;
  if (order === "embedding-first") {
    embeddingService = await f.createEmbeddingService();
    vectorStorage = await f.createVectorStorage(persistence);
  } else {
    vectorStorage = await f.createVectorStorage(persistence);
    embeddingService = await f.createEmbeddingService();
  }

  return f.createMemoryService({
    db: connection as MemoryServiceDb,
    vectorStorage,
    embeddingService,
  });
}
