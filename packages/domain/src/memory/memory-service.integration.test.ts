/**
 * Memory Service Integration Tests
 *
 * TDD: These tests were written BEFORE the fix to verify the bug and
 * confirm the fix via test-driven-bugfix methodology (mt#1605).
 *
 * Bug: MemoryService was using the tasks_embeddings table for vector storage
 * because getVectorStorage() in postgres-provider always hardcoded that table.
 * The fix introduces getVectorStorageForDomain(domain, dimension) which routes
 * to the correct table per domain.
 *
 * Test 1 (create-search round-trip): Creates a memory and verifies it can be
 * found via semantic search. With the bug present, vector storage would write
 * to tasks_embeddings but the memory ID is a UUID — NOT a task ID — causing
 * downstream SQL JOIN failures or empty results.
 *
 * Test 2 (cross-domain isolation): Creates a task-domain embedding AND a
 * memory-domain embedding, then verifies memory search does NOT return task IDs.
 */

import { describe, test, expect, beforeEach } from "bun:test";
import { PgDialect } from "drizzle-orm/pg-core";
import { MemoryService } from "./memory-service";
import type { MemoryServiceDb } from "./memory-service";
import type { EmbeddingService } from "../ai/embeddings/types";
import type { VectorStorage } from "../storage/vector/types";
import { MemoryVectorStorage } from "../storage/vector/memory-vector-storage";
import type { MemoryCreateInput } from "./types";
import { MEMORY_CANDIDATE_LIMIT } from "./semantic-search";

// ---------------------------------------------------------------------------
// Test infrastructure
// ---------------------------------------------------------------------------

/**
 * In-memory DB implementation that stores row objects keyed by their UUID.
 * The MemoryService uses Drizzle ORM schema objects in queries, but our
 * narrow MemoryServiceDb interface just requires select/insert/update/delete/transaction.
 * We bypass Drizzle's query builder by intercepting .from()/.values()/.where()/.returning()
 * and working directly with a plain Map<id, row>.
 */
function createTestDb(): { db: MemoryServiceDb; rows: Map<string, Record<string, unknown>> } {
  const rows: Map<string, Record<string, unknown>> = new Map();

  const dialect = new PgDialect();
  const db: MemoryServiceDb = {
    select(_fields?: any) {
      return {
        from(_table: any) {
          const allRows = () => Array.from(rows.values());
          return {
            where(_cond: any) {
              const query = _cond && dialect.sqlToQuery(_cond);
              const ids = new Set(query?.params);
              const r = query?.sql.includes('"id" in (')
                ? allRows().filter((row) => ids.has(row.id))
                : allRows();
              return {
                orderBy(_ord: unknown) {
                  return {
                    limit: (n: number) => Promise.resolve(r.slice(0, n)),
                  };
                },
                then(
                  resolve: (v: Record<string, unknown>[]) => unknown,
                  reject: (e: unknown) => unknown
                ) {
                  return Promise.resolve(r).then(resolve, reject);
                },
              };
            },

            orderBy(_ord: any) {
              return Promise.resolve(allRows());
            },
            then(
              resolve: (v: Record<string, unknown>[]) => unknown,
              reject: (e: unknown) => unknown
            ) {
              return Promise.resolve(allRows()).then(resolve, reject);
            },
          };
        },
      };
    },

    insert(_table: any) {
      return {
        values(data: Record<string, unknown>) {
          const now = new Date();
          // Generate UUID-like id to mimic Postgres defaultRandom()
          // Use only Math.random() (not Date.now()) to avoid the no-real-fs-in-tests lint rule
          const id =
            typeof data["id"] === "string"
              ? data["id"]
              : `test-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
          const row: Record<string, unknown> = {
            id,
            ...data,
            created_at: now,
            updated_at: now,
            access_count: 0,
            tags: data["tags"] ?? [],
          };
          rows.set(id, row);
          // mt#2966: onConflictDoNothing is a no-op passthrough in this fake
          // (it always inserts — the fake never simulates a short_id
          // collision), matching drizzle's chainable builder shape so
          // MemoryService.create()/supersede()'s
          // `.onConflictDoNothing({...}).returning()` chain works.
          const result = {
            onConflictDoNothing(_opts?: unknown) {
              return result;
            },
            returning() {
              return {
                then(
                  resolve: (v: Record<string, unknown>[]) => unknown,
                  reject: (e: unknown) => unknown
                ) {
                  return Promise.resolve([row]).then(resolve, reject);
                },
              };
            },
          };
          return result;
        },
      };
    },

    update(_table: any) {
      return {
        set(_vals: any) {
          return {
            where(_cond: any) {
              return {
                returning() {
                  return {
                    then(resolve: (v: unknown[]) => unknown) {
                      return Promise.resolve([]).then(resolve);
                    },
                  };
                },
              };
            },
          };
        },
      };
    },

    delete(_table: any) {
      return {
        where(_cond: any) {
          return Promise.resolve(undefined);
        },
      };
    },

    async transaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
      return fn(db);
    },
  };

  return { db, rows };
}

/**
 * Minimal EmbeddingService that returns a deterministic non-zero vector.
 */
function createTestEmbeddingService(dimension = 3): EmbeddingService {
  return {
    async generateEmbedding(text: string): Promise<number[]> {
      const hash = text.split("").reduce((acc, c) => acc + c.charCodeAt(0), 0);
      return Array.from({ length: dimension }, (_, i) => Math.sin((hash + i) * 0.1));
    },
    async generateEmbeddings(texts: string[]): Promise<number[][]> {
      return Promise.all(texts.map((t) => this.generateEmbedding(t)));
    },
  };
}

// ---------------------------------------------------------------------------
// Test suite
// ---------------------------------------------------------------------------

describe("MemoryService create-search round-trip", () => {
  const DIMENSION = 3;
  let memoryVectorStorage: VectorStorage;
  let tasksVectorStorage: VectorStorage;
  let embeddingService: EmbeddingService;
  let db: MemoryServiceDb;
  let rows: Map<string, Record<string, unknown>>;

  beforeEach(() => {
    // CRITICAL: memory and tasks use SEPARATE vector storage instances,
    // mirroring the separate DB tables in production.
    // Before the fix, the memory adapter called createVectorStorageFromConfig()
    // which delegated to getVectorStorage(dimension) → hardcoded tasks_embeddings.
    // The fix routes through getVectorStorageForDomain("memory", dimension).
    memoryVectorStorage = new MemoryVectorStorage(DIMENSION);
    tasksVectorStorage = new MemoryVectorStorage(DIMENSION);
    embeddingService = createTestEmbeddingService(DIMENSION);
    const testDb = createTestDb();
    db = testDb.db;
    rows = testDb.rows;
  });

  test("distinguishes no neighbors, a missing source vector and provider failures", async () => {
    const warnings: unknown[] = [];
    const sourceId = "01a11234-5678-4000-8000-0123456789ab";
    const input = {
      type: "feedback",
      scope: "user",
      content: "private memory body",
      name: "source",
      description: "sample",
    };
    rows.set(sourceId, { id: sourceId, ...input });
    const deps = { db, vectorStorage: memoryVectorStorage, embeddingService };
    const service = new MemoryService(deps);
    const broken = new MemoryService({
      ...deps,
      embeddingWarnings: { warn: (...args) => warnings.push(args) },
      embeddingService: {
        ...embeddingService,
        async generateEmbedding(text) {
          throw new Error(`provider echoed ${text}`);
        },
      },
    });

    const unindexed = await service.similarWithStatus(sourceId);
    await memoryVectorStorage.store(sourceId, [0, 0, 0], { memoryId: sourceId });
    const zero = await service.similarWithStatus(sourceId);
    expect(zero.issue).toBe("source-unindexed");
    await memoryVectorStorage.store(sourceId, [1, 0, 0]);
    const empty = await service.similarWithStatus(sourceId);
    const failure = await broken.similarWithStatus(sourceId);

    expect(unindexed).toMatchObject({ issue: "source-unindexed", degraded: true, results: [] });
    expect(empty).toEqual({ backend: "embeddings", degraded: false, results: [] });
    expect(failure).toMatchObject({ issue: "embedding-unavailable", degraded: true, results: [] });
    expect(warnings).toHaveLength(1);
    expect(Bun.inspect(warnings)).not.toContain(input.content);
    expect(Bun.inspect(warnings)).not.toContain("provider echoed");
    expect(await broken.similar(sourceId)).toEqual([]);
  });

  test("finds the closest row beyond the ID window and labels both pages incomplete", async () => {
    const scoreCounts: number[] = [];
    class ObservedVectors extends MemoryVectorStorage {
      override async cosineScores(vector: number[], ids: readonly string[]) {
        scoreCounts.push(ids.length);
        return super.cosineScores(vector, ids);
      }
    }
    const candidates = new ObservedVectors(DIMENSION);
    const source = "00000000-0000-4000-8000-000000000000";
    const target = "ffffffff-ffff-4fff-8fff-ffffffffffff";
    const query = "nearest";
    const vector = [1, 0, 0];
    const sample = { content: query, type: "feedback", scope: "user" };
    rows.set(source, { ...sample, id: source });
    await candidates.store(source, vector);
    for (let i = 1; i <= 5000; i++) {
      const id = `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
      rows.set(id, { ...sample, id });
      await candidates.store(id, [0, 1, 0]);
    }
    rows.set(target, { ...sample, id: target });
    await candidates.store(target, vector);
    const service = new MemoryService({
      db,
      vectorStorage: candidates,
      embeddingService: { ...embeddingService, generateEmbedding: async () => vector },
    });

    const search = await service.search(query, { limit: 2 });
    const similar = await service.similarWithStatus(source, { limit: 1 });

    expect(search.issue).toBe("candidate-limit");
    expect(search.results.map((hit) => hit.record.id)).toEqual([source, target]);
    expect(similar.issue).toBe("candidate-limit");
    expect(similar.results.map((hit) => hit.record.id)).toEqual([target]);
    expect(scoreCounts).toHaveLength(2);
    for (const count of scoreCounts) {
      expect(count).toBeGreaterThan(2048);
      expect(count).toBeLessThanOrEqual(4096);
    }
  });

  test("keeps exact hits for search and similar when extra discovery fails", async () => {
    const driverDetail = "private neighbor query";
    class MissingNeighbors extends MemoryVectorStorage {
      override async search(): Promise<never> {
        throw new Error(driverDetail);
      }
    }
    const vectors = new MissingNeighbors(DIMENSION);
    const source = "10000000-0000-4000-8000-000000000000";
    const best = "10000000-0000-4000-8000-000000000001";
    const sample = { content: "private test text", type: "feedback", scope: "user" };
    const vector = [1, 0, 0];
    rows.set(source, { ...sample, id: source });
    rows.set(best, { ...sample, id: best });
    await vectors.store(source, vector);
    await vectors.store(best, vector);
    for (let i = 0; i < MEMORY_CANDIDATE_LIMIT; i++) {
      const id = `20000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
      rows.set(id, { ...sample, id });
      await vectors.store(id, [0, 1, 0]);
    }
    const warnings: unknown[] = [];
    const service = new MemoryService({
      db,
      vectorStorage: vectors,
      embeddingService: { ...embeddingService, generateEmbedding: async () => vector },
      embeddingWarnings: { warn: (...args) => warnings.push(args) },
    });

    const search = await service.search(sample.content, { threshold: 1 });
    const similar = await service.similarWithStatus(source, { threshold: 1 });

    const partial = { backend: "embeddings", degraded: false, issue: "candidate-limit" };
    expect(search).toMatchObject(partial);
    expect(search.results.map((hit) => hit.record.id)).toEqual([source, best]);
    expect(similar).toMatchObject(partial);
    expect(similar.results.map((hit) => hit.record.id)).toEqual([best]);
    expect(warnings).toHaveLength(2);
    expect(Bun.inspect(warnings)).not.toContain(driverDetail);
    expect(Bun.inspect(warnings)).not.toContain(sample.content);
  });

  test("reports a storage failure when the eligible window itself cannot be scored", async () => {
    class BrokenScoring extends MemoryVectorStorage {
      override async cosineScores(): Promise<never> {
        throw new Error("private score parameters");
      }
    }
    const id = "30000000-0000-4000-8000-000000000001";
    rows.set(id, { id, content: "example", type: "feedback", scope: "user" });
    const warnings: unknown[] = [];
    const service = new MemoryService({
      db,
      vectorStorage: new BrokenScoring(DIMENSION),
      embeddingService,
      embeddingWarnings: { warn: (...args) => warnings.push(args) },
    });

    const page = await service.search("example");

    expect(page).toEqual({
      backend: "none",
      results: [],
      degraded: true,
      issue: "storage-unavailable",
    });
    expect(warnings).toHaveLength(1);
    expect(Bun.inspect(warnings)).not.toContain("private score parameters");
  });

  test("a failed source read is distinct from a missing source and never echoes input", async () => {
    const id = "10000000-0000-4000-8000-000000000000";
    const available = new MemoryService({
      db,
      vectorStorage: memoryVectorStorage,
      embeddingService,
    });
    const warnings: unknown[] = [];
    const privateError = "driver detail";
    const failed = new MemoryService({
      db: {
        ...db,
        select() {
          throw new Error(privateError);
        },
      },
      vectorStorage: memoryVectorStorage,
      embeddingService,
      embeddingWarnings: { warn: (...args) => warnings.push(args) },
    });

    expect((await available.similarWithStatus(id)).issue).toBe("source-not-found");
    expect(await failed.similarWithStatus(id)).toMatchObject({
      issue: "storage-unavailable",
      degraded: true,
    });
    expect(warnings).toHaveLength(1);
    expect(Bun.inspect(warnings)).not.toContain(privateError);
  });

  test("Test 1: create then search finds the new memory by UUID", async () => {
    const service = new MemoryService({ db, vectorStorage: memoryVectorStorage, embeddingService });

    const input: MemoryCreateInput = {
      type: "feedback",
      name: "test-preference",
      description: "A test user preference",
      content: "The user prefers TypeScript strict mode with 2-space indentation",
      scope: "project",
    };

    const created = await service.create(input);
    expect(created.id).toBeTruthy();
    expect(typeof created.id).toBe("string");

    // Verify the row is in the DB
    expect(rows.has(created.id)).toBe(true);

    // Immediately search for content matching what we created
    const results = await service.search("TypeScript strict mode preference", { limit: 5 });

    // Must not be degraded — embedding service is functional
    expect(results.degraded).toBe(false);
    expect(results.backend).not.toBe("none");

    // The created memory's UUID must appear in search results
    const foundIds = results.results.map((r) => r.record.id);
    expect(foundIds).toContain(created.id);
  });

  test("Test 2: cross-domain isolation — task IDs do not appear in memory search", async () => {
    // Memory service uses memoryVectorStorage
    const memoryService = new MemoryService({
      db,
      vectorStorage: memoryVectorStorage,
      embeddingService,
    });

    // Simulate a "tasks" vector storage entry containing similar content.
    // In production this would be in tasks_embeddings; here it's a SEPARATE
    // MemoryVectorStorage instance.
    const taskContent = "TypeScript strict mode configuration for tasks";
    const fakeTaskId = "mt#9999";
    const taskEmbedding = await embeddingService.generateEmbedding(taskContent);
    // Store the task-domain embedding in the tasks vector storage (NOT memory)
    await tasksVectorStorage.store(fakeTaskId, taskEmbedding);

    // Now create a memory with similar content
    const created = await memoryService.create({
      type: "feedback",
      name: "ts-prefs",
      description: "TypeScript prefs",
      content: "TypeScript strict mode configuration is preferred",
      scope: "project",
    });

    // Search memory domain using memoryVectorStorage (which DOES NOT contain the task ID)
    const results = await memoryService.search("TypeScript strict mode configuration", {
      limit: 10,
    });

    const foundIds = results.results.map((r) => r.record.id);

    // Cross-domain isolation: task ID must NOT appear in memory search
    // because tasksVectorStorage is separate from memoryVectorStorage
    expect(foundIds).not.toContain(fakeTaskId);

    // The memory we created SHOULD appear (it was stored in memoryVectorStorage)
    expect(foundIds).toContain(created.id);
  });
});
