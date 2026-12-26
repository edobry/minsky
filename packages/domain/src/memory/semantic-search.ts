import { and, asc, inArray, type SQL } from "drizzle-orm";
import { UUID_RE } from "@minsky/shared/constants";
import { log } from "@minsky/shared/logger";
import { memoriesTable } from "../storage/schemas/memory-embeddings";
import type { MemoryServiceDb, MemoryServiceDeps } from "./memory-service";
import type {
  MemoryRecord,
  MemorySearchIssue,
  MemorySearchOptions,
  MemorySearchResponse,
  MemorySearchResult,
} from "./types";

// The next power of two above the measured corpus. At 1,536 float32 dimensions
// one window scores at most 12 MiB of vector data inside the database.
// Above this size add at most one more window from the index and report partial recall.
export const MEMORY_CANDIDATE_LIMIT = 2048;

export function unavailable(issue: MemorySearchIssue): MemorySearchResponse {
  return { results: [], backend: "none", degraded: true, issue };
}

async function eligibleIds(
  db: MemoryServiceDb,
  predicate: SQL | undefined,
  sourceId?: string
): Promise<string[]> {
  // Fetch only memory IDs. Reserve one slot for the source and one to detect overflow.
  const rows: { id: string }[] = await db
    .select({ id: memoriesTable.id })
    .from(memoriesTable)
    .where(predicate)
    .orderBy(asc(memoriesTable.id))
    .limit(MEMORY_CANDIDATE_LIMIT + 1 + (sourceId ? 1 : 0));
  return rows.map(({ id }) => id).filter((id) => id !== sourceId);
}

interface MemoryQuery {
  query: string;
  options: MemorySearchOptions;
  predicate: SQL | undefined;
  sourceId?: string;
}

/**
 * Exact within the live domain predicate for small sets (ADR-013). No memory
 * metadata is written to the vector index. Fetch bodies only for the winners,
 * repeating the same predicate in case a row changed while we were scoring it.
 */
export async function searchEligibleMemories(
  deps: MemoryServiceDeps,
  { query, options, predicate, sourceId }: MemoryQuery,
  toRecord: (row: Record<string, unknown>) => MemoryRecord
): Promise<MemorySearchResponse> {
  const { db, vectorStorage, embeddingService } = deps;
  if (!vectorStorage.cosineScores) return unavailable("unsupported");
  const operation = sourceId ? "memory-similar" : "memory-search";
  const warnings = deps.embeddingWarnings ?? log;
  try {
    if (sourceId) {
      if (!vectorStorage.hasVector) return unavailable("unsupported");
      if (!(await vectorStorage.hasVector(sourceId))) return unavailable("source-unindexed");
    }

    let vector: number[];
    let norm: number;
    try {
      vector = await embeddingService.generateEmbedding(query, operation);
      norm = Math.hypot(...vector);
      if (!Number.isFinite(norm) || norm === 0) return unavailable("embedding-unavailable");
    } catch {
      // Provider errors can include the private query or source body.
      warnings.warn("Memory embedding unavailable", { operation });
      return unavailable("embedding-unavailable");
    }

    const visible = await eligibleIds(db, predicate, sourceId);
    const ids = new Set(visible.slice(0, MEMORY_CANDIDATE_LIMIT));
    let issue: MemorySearchIssue | undefined;
    if (visible.length > MEMORY_CANDIDATE_LIMIT) {
      // The L2 index is useful for discovery beyond the ID window, never for
      // the cosine floor or final order. Limit and recheck this second batch.
      issue = "candidate-limit";
      try {
        const nearest = await vectorStorage.search(
          vector.map((value) => value / norm),
          { limit: MEMORY_CANDIDATE_LIMIT }
        );
        const extras = nearest
          .slice(0, MEMORY_CANDIDATE_LIMIT)
          .map(({ id }) => id)
          .filter((id) => !ids.has(id) && id !== sourceId && UUID_RE.test(id));
        if (extras.length > 0) {
          const allowed = and(predicate, inArray(memoriesTable.id, extras));
          for (const id of await eligibleIds(db, allowed, sourceId)) ids.add(id);
        }
      } catch {
        // Keep the eligible window and its incomplete status. Never log query parameters.
        warnings.warn("Additional memory candidates unavailable", { operation });
      }
    }

    const scores = await vectorStorage.cosineScores(vector, [...ids]);
    if (scores.length < ids.size) issue ??= "index-gap";
    const floor = Number.isFinite(options.threshold) ? Math.min(options.threshold ?? 0, 1) : 0;
    const winners = scores
      .filter(({ id, cosine }) => ids.has(id) && Number.isFinite(cosine))
      .sort((a, b) => b.cosine - a.cosine || a.id.localeCompare(b.id))
      .map(({ id, cosine }) => ({ id, score: Math.max(0, Math.min(1, cosine)) }))
      .filter(({ score }) => score >= floor)
      .slice(0, Math.max(0, options.limit ?? 10));

    const results: MemorySearchResult[] = [];
    if (winners.length > 0) {
      const selected = inArray(
        memoriesTable.id,
        winners.map(({ id }) => id)
      );
      const rows: Record<string, unknown>[] = await db
        .select()
        .from(memoriesTable)
        .where(and(selected, predicate));
      const byId = new Map(rows.map((row) => [String(row.id), row]));
      for (const { id, score } of winners) {
        const row = byId.get(id);
        if (row) results.push({ record: toRecord(row), score });
        else issue ??= "eligibility-changed";
      }
    }
    return { results, backend: "embeddings", degraded: false, ...(issue && { issue }) };
  } catch {
    // Drivers can echo bound parameters. Preserve the failure without the payload.
    warnings.warn("Memory search storage unavailable", { operation });
    return unavailable("storage-unavailable");
  }
}
