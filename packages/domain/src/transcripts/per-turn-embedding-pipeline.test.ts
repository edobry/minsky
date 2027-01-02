/**
 * Tests for PerTurnEmbeddingPipeline — the vector-only embedding backfill (ADR-019).
 *
 * The pipeline no longer extracts turns (that moved to turn-writer.ts). It
 * selects turn rows whose `embedding IS NULL`, embeds their text, and UPDATEs
 * only the `embedding` column. Tests cover:
 *  - embeds null-embedding turns and writes the vector
 *  - already-embedded turns are not selected (so not re-embedded)
 *  - empty candidate set → no embedding calls
 *  - embedding batch failure → turnsErrored, no embedding written
 *  - batching across batchSize
 *
 * @see ./per-turn-embedding-pipeline.ts
 * @see mt#2381
 */

import { describe, test, expect } from "bun:test";

import {
  PerTurnEmbeddingPipeline,
  DEFAULT_MAX_CANDIDATES_PER_RUN,
} from "./per-turn-embedding-pipeline";
import type { EmbeddingService } from "../ai/embeddings/types";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type { SQL } from "drizzle-orm";
import { DrizzleQueryError } from "drizzle-orm/errors";
import { PgDialect } from "drizzle-orm/pg-core";

const SESSION_A = "aaaaaaaa-0000-0000-0000-000000000001";

// ── Fake embedding service ──────────────────────────────────────────────────

function fakeEmbedding(seed: number): number[] {
  return Array.from({ length: 4 }, (_, i) => seed + i * 0.1);
}

function makeFakeEmbeddingService(
  opts: { failOnCall?: boolean; failBatches?: number[] } = {}
): EmbeddingService & {
  calls: number;
} {
  // Which BATCH invocations to fail, 0-indexed (mt#4623 / PR #3388 R1). Distinct
  // from `failOnCall`, which fails every one: a poison batch that keeps failing
  // is the case deterministic ordering could in principle starve, so a test
  // needs to fail exactly one and watch the rest.
  let batchInvocation = 0;

  const svc = {
    calls: 0,
    async generateEmbedding(_content: string): Promise<number[]> {
      if (opts.failOnCall) throw new Error("Simulated embedding failure");
      svc.calls++;
      return fakeEmbedding(svc.calls);
    },
    async generateEmbeddings(contents: string[]): Promise<number[][]> {
      if (opts.failOnCall) throw new Error("Simulated embedding failure");
      const which = batchInvocation++;
      if (opts.failBatches?.includes(which)) {
        throw new Error(`Simulated embedding failure on batch ${which}`);
      }
      return contents.map(() => {
        svc.calls++;
        return fakeEmbedding(svc.calls);
      });
    },
  };
  return svc;
}

// ── Fake DB: select(null-embedding turns) + update(embedding) ────────────────

interface SeedTurn {
  agentSessionId: string;
  turnIndex: number;
  userText: string | null;
  assistantText: string | null;
  embedding: number[] | null;
}

function key(sid: string, idx: number): string {
  return `${sid}:${idx}`;
}

/**
 * Models the two queries the vector-only pipeline issues:
 *   select({...}).from(turns).where(embedding IS NULL AND has-text [AND session])
 *   execute(UPDATE ... FROM (VALUES (session, turnIndex, vector), ...))
 *
 * The select returns rows with `embedding === null` and at least one non-null
 * text column (mirroring the SQL WHERE). The update is applied by the keys it carries.
 */
function makeDb(seed: SeedTurn[], opts: { badTurns?: number[]; lost?: number } = {}) {
  const store = new Map<string, SeedTurn>();
  for (const s of seed) store.set(key(s.agentSessionId, s.turnIndex), { ...s });
  let selectOrder: string[] = [];

  // Records the row cap the pipeline asked the DB for, so a test can assert the
  // bound is pushed into the QUERY rather than applied after loading everything
  // (mt#4212 — loading everything is the defect).
  let requestedLimit: number | null = null;

  // WHICH columns the candidate query ordered by (mt#4623), by DB column name.
  // Null means it never ordered — the state in which the partial index is
  // INERT. The names matter, not just the count: ordering by two arbitrary
  // columns would satisfy a count assertion and still leave the index unused,
  // because the planner only gets the ordering for free from an index whose
  // keys are exactly these (PR #3388 R1).
  let orderedBy: string[] | null = null;

  // Rows per write statement the pipeline sent.
  const writes: number[] = [];

  const db = {
    // One multi-row UPDATE: the parameters are (session, turn, vector) per row.
    // A statement that holds a bad row writes nothing, as in Postgres.
    execute(query: SQL): Promise<void> {
      const { params } = new PgDialect().sqlToQuery(query);
      const rows: Array<[string, number, string]> = [];
      for (let i = 0; i < params.length; i += 3) {
        rows.push(params.slice(i, i + 3) as [string, number, string]);
      }
      writes.push(rows.length);
      // The first `lost` statements meet a closed connection, as Drizzle and postgres.js
      // report it: wrapped, and with `query` set on the driver's error.
      if (writes.length <= (opts.lost ?? 0)) {
        const driver = Object.defineProperty(
          Object.assign(new Error("write CONNECTION_CLOSED"), { code: "CONNECTION_CLOSED" }),
          "query",
          { value: "update ..." }
        );
        return Promise.reject(new DrizzleQueryError("update ...", [], driver));
      }
      if (rows.some(([, turn]) => opts.badTurns?.includes(turn))) {
        return Promise.reject(new Error("Simulated write failure"));
      }
      for (const [sid, turn, vec] of rows) {
        const row = store.get(key(sid, turn));
        if (row) row.embedding = JSON.parse(vec) as number[];
      }
      return Promise.resolve();
    },
    select(_fields?: Record<string, unknown>) {
      return {
        from: (_table: unknown) => ({
          where: (_cond: unknown) => ({
            // mt#4623: the candidate query is ORDERED, and the ordering is what
            // makes `idx_agent_transcript_turns_embedding_backlog` usable at all
            // — without it the planner takes a Seq Scan. The fake models the sort
            // rather than swallowing the call, so a run's draw here matches what
            // the real query returns.
            orderBy: (...cols: unknown[]) => {
              orderedBy = cols.map((c) => (c as { name?: string }).name ?? String(c));
              return {
                limit: (n: number) => {
                  requestedLimit = n;
                  const cands = [...store.values()]
                    .filter(
                      (r) =>
                        r.embedding === null && (r.userText !== null || r.assistantText !== null)
                    )
                    .sort(
                      (a, b) =>
                        a.agentSessionId.localeCompare(b.agentSessionId) ||
                        a.turnIndex - b.turnIndex
                    )
                    .slice(0, n);
                  selectOrder = cands.map((r) => key(r.agentSessionId, r.turnIndex));
                  return Promise.resolve(
                    cands.map((r) => ({
                      agentSessionId: r.agentSessionId,
                      turnIndex: r.turnIndex,
                      userText: r.userText,
                      assistantText: r.assistantText,
                    }))
                  );
                },
              };
            },
          }),
        }),
      };
    },
  };

  return {
    db,
    store,
    writes,
    getRequestedLimit: () => requestedLimit,
    getOrderedBy: () => orderedBy,
    // The keys the last run actually DREW, in the order it drew them — so a
    // test can assert the resulting sort, not merely that a sort was requested.
    getSelectOrder: () => selectOrder,
  };
}

type FakeDb = ReturnType<typeof makeDb>["db"];
function makePipeline(db: FakeDb, svc: EmbeddingService, batchSize = 10): PerTurnEmbeddingPipeline {
  return new PerTurnEmbeddingPipeline(db as unknown as PostgresJsDatabase, svc, { batchSize });
}

// ── Tests ───────────────────────────────────────────────────────────────────

describe("PerTurnEmbeddingPipeline (vector-only backfill)", () => {
  test("embeds null-embedding turns and writes the vector", async () => {
    const { db, store } = makeDb([
      {
        agentSessionId: SESSION_A,
        turnIndex: 0,
        userText: "q1",
        assistantText: "a1",
        embedding: null,
      },
      {
        agentSessionId: SESSION_A,
        turnIndex: 1,
        userText: "q2",
        assistantText: "a2",
        embedding: null,
      },
    ]);
    const result = await makePipeline(db, makeFakeEmbeddingService()).run();

    expect(result.turnsScanned).toBe(2);
    expect(result.turnsEmbedded).toBe(2);
    expect(result.turnsErrored).toBe(0);
    // 2 turns, default batchSize 10 → 1 generateEmbeddings call.
    expect(result.embeddingCallsMade).toBe(1);
    expect(store.get(key(SESSION_A, 0))?.embedding).not.toBeNull();
    expect(store.get(key(SESSION_A, 1))?.embedding).not.toBeNull();
  });

  test("already-embedded turns are not selected (not re-embedded)", async () => {
    const existing = [9, 9, 9, 9];
    const { db, store } = makeDb([
      {
        agentSessionId: SESSION_A,
        turnIndex: 0,
        userText: "embedded",
        assistantText: "x",
        embedding: existing,
      },
      {
        agentSessionId: SESSION_A,
        turnIndex: 1,
        userText: "fresh",
        assistantText: "y",
        embedding: null,
      },
    ]);
    const svc = makeFakeEmbeddingService();
    const result = await makePipeline(db, svc).run();

    // Only the null-embedding row is a candidate.
    expect(result.turnsScanned).toBe(1);
    expect(result.turnsEmbedded).toBe(1);
    // The already-embedded row keeps its exact vector.
    expect(store.get(key(SESSION_A, 0))?.embedding).toBe(existing);
    expect(store.get(key(SESSION_A, 1))?.embedding).not.toBeNull();
  });

  test("a whitespace-only turn does not consume an embedding call", async () => {
    const { db } = makeDb([
      {
        agentSessionId: SESSION_A,
        turnIndex: 0,
        userText: "  \t ",
        assistantText: null,
        embedding: null,
      },
    ]);

    const result = await makePipeline(db, makeFakeEmbeddingService()).run();

    expect(result.turnsScanned).toBe(0);
    expect(result.embeddingCallsMade).toBe(0);
  });

  test("empty candidate set → no embedding calls", async () => {
    const { db } = makeDb([
      {
        agentSessionId: SESSION_A,
        turnIndex: 0,
        userText: "x",
        assistantText: "y",
        embedding: [1, 2, 3, 4],
      },
    ]);
    const svc = makeFakeEmbeddingService();
    const result = await makePipeline(db, svc).run();

    expect(result.turnsScanned).toBe(0);
    expect(result.embeddingCallsMade).toBe(0);
    expect(svc.calls).toBe(0);
  });

  test("embedding batch failure → turnsErrored, embedding stays null", async () => {
    const { db, store } = makeDb([
      {
        agentSessionId: SESSION_A,
        turnIndex: 0,
        userText: "q",
        assistantText: "a",
        embedding: null,
      },
    ]);
    const result = await makePipeline(db, makeFakeEmbeddingService({ failOnCall: true })).run();

    expect(result.turnsScanned).toBe(1);
    expect(result.turnsEmbedded).toBe(0);
    expect(result.turnsErrored).toBe(1);
    expect(store.get(key(SESSION_A, 0))?.embedding).toBeNull();
  });

  test("batches across batchSize (3 candidates, batchSize 2 → all embedded)", async () => {
    const { db } = makeDb([
      {
        agentSessionId: SESSION_A,
        turnIndex: 0,
        userText: "1",
        assistantText: null,
        embedding: null,
      },
      {
        agentSessionId: SESSION_A,
        turnIndex: 1,
        userText: "2",
        assistantText: null,
        embedding: null,
      },
      {
        agentSessionId: SESSION_A,
        turnIndex: 2,
        userText: "3",
        assistantText: null,
        embedding: null,
      },
    ]);
    const operations: (string | undefined)[] = [];
    const embedding = makeFakeEmbeddingService();
    const result = await makePipeline(
      db,
      {
        ...embedding,
        generateEmbeddings(contents, operation) {
          operations.push(operation);
          return embedding.generateEmbeddings(contents, operation);
        },
      },
      2
    ).run();

    expect(operations).toEqual(["transcript-turns", "transcript-turns"]);
    expect(result.turnsScanned).toBe(3);
    expect(result.turnsEmbedded).toBe(3);
    // 3 candidates, batchSize 2 → 2 generateEmbeddings calls (batches of 2 + 1).
    expect(result.embeddingCallsMade).toBe(2);
  });
});

describe("candidate ordering (mt#4623)", () => {
  const turn = (turnIndex: number): SeedTurn => ({
    agentSessionId: SESSION_A,
    turnIndex,
    userText: `turn ${turnIndex}`,
    assistantText: null,
    embedding: null,
  });

  test("orders by EXACTLY the partial index's key columns, by name", async () => {
    const { db, getOrderedBy } = makeDb([turn(0)]);

    await makePipeline(db, makeFakeEmbeddingService()).run();

    // The NAMES are the assertion, not the count (PR #3388 R1): ordering by two
    // other columns would pass a count check and still leave the index unused.
    // These two are the keys of `idx_agent_transcript_turns_embedding_backlog`,
    // which is the only reason the planner gets the ordering for free.
    //
    // Measured on a 367,159-row / 313 MB reproduction of production: without
    // the ordering the planner IGNORES the index (Seq Scan, 40,123 buffers,
    // 63.0 ms); with it, Index Scan, 17 buffers, 0.059 ms. It over-estimates
    // the predicate at 141,913 rows against an actual 62, so LIMIT looks
    // satisfiable early in a scan that in fact reads the whole table.
    expect(getOrderedBy()).toEqual(["agent_session_id", "turn_index"]);
  });

  test("draws candidates in that order, not in storage order", async () => {
    // Seeded deliberately out of order — the fake's store iterates in insertion
    // order, so an ascending draw can only come from the sort.
    const { db, getSelectOrder } = makeDb([turn(2), turn(0), turn(1)]);

    await makePipeline(db, makeFakeEmbeddingService()).run();

    expect(getSelectOrder()).toEqual([key(SESSION_A, 0), key(SESSION_A, 1), key(SESSION_A, 2)]);
  });

  test("a persistently failing batch does not starve the candidates behind it", async () => {
    // The fairness question deterministic ordering raises (PR #3388 R1): with a
    // stable global order, does a batch that always fails block everything
    // behind it forever? It does not — the batch loop `continue`s past a failed
    // batch, so the failure costs its own batch and nothing else. Seed 6, fail
    // only the first batch of 2.
    const { db, store } = makeDb([turn(0), turn(1), turn(2), turn(3), turn(4), turn(5)]);
    const svc = makeFakeEmbeddingService({ failBatches: [0] });
    const pipeline = new PerTurnEmbeddingPipeline(db as unknown as PostgresJsDatabase, svc, {
      batchSize: 2,
    });

    const result = await pipeline.run();

    expect(result.turnsErrored).toBe(2);
    expect(result.turnsEmbedded).toBe(4);

    // Exactly one batch's worth stays unembedded, so the next run re-attempts a
    // bounded 2 rows and the queue keeps advancing — which is the answer to the
    // starvation question.
    //
    const stuck = [...store.values()].filter((r) => r.embedding === null);
    expect(stuck).toHaveLength(2);
  });
});

describe("candidate-load bound (mt#4212)", () => {
  function seedTurns(n: number): SeedTurn[] {
    return Array.from({ length: n }, (_, i) => ({
      agentSessionId: SESSION_A,
      turnIndex: i,
      userText: `turn ${i}`,
      assistantText: null,
      embedding: null,
    }));
  }

  test("the row cap is pushed into the query, not applied after loading", async () => {
    const { db, getRequestedLimit } = makeDb(seedTurns(50));
    const svc = makeFakeEmbeddingService();
    const pipeline = new PerTurnEmbeddingPipeline(db as unknown as PostgresJsDatabase, svc, {
      batchSize: 10,
      maxCandidatesPerRun: 12,
    });

    const result = await pipeline.run();

    // The unbounded SELECT loaded every unembedded turn's full text — 208,715
    // rows / ~159 MB on 2026-08-17 — and the pooler dropped the connection
    // before the pipeline embedded anything.
    expect(getRequestedLimit()).toBe(12);
    expect(result.turnsScanned).toBe(12);
    expect(result.turnsEmbedded).toBe(12);
  });

  test("defaults to DEFAULT_MAX_CANDIDATES_PER_RUN when unset", async () => {
    const { db, getRequestedLimit } = makeDb(seedTurns(3));
    await makePipeline(db, makeFakeEmbeddingService()).run();
    expect(getRequestedLimit()).toBe(DEFAULT_MAX_CANDIDATES_PER_RUN);
  });

  test("successive runs drain a backlog larger than one run's bound", async () => {
    const { db, store } = makeDb(seedTurns(25));
    const svc = makeFakeEmbeddingService();
    const pipeline = new PerTurnEmbeddingPipeline(db as unknown as PostgresJsDatabase, svc, {
      batchSize: 10,
      maxCandidatesPerRun: 10,
    });

    // Progress across runs: each embedded turn leaves the candidate set
    // permanently, so successive bounded runs drain the backlog. Since mt#4623
    // the draw is ORDERED, which makes that drain a deterministic front-to-back
    // sweep rather than an arbitrary one — the guarantee is unchanged, only its
    // shape.
    for (let i = 0; i < 3; i++) await pipeline.run();

    const remaining = [...store.values()].filter((r) => r.embedding === null);
    expect(remaining).toHaveLength(0);
  });
});

describe("writing the embeddings (mt#6068)", () => {
  const turns = (n: number): SeedTurn[] =>
    Array.from({ length: n }, (_, i) => ({
      agentSessionId: SESSION_A,
      turnIndex: i,
      userText: `turn ${i}`,
      assistantText: null,
      embedding: null,
    }));

  test("one statement per batch, not per turn", async () => {
    const { db, store, writes } = makeDb(turns(25));

    const result = await makePipeline(db, makeFakeEmbeddingService()).run();

    expect(writes).toEqual([10, 10, 5]);
    expect(result.turnsEmbedded).toBe(25);
    expect(store.get(key(SESSION_A, 24))?.embedding).toEqual(fakeEmbedding(25));
  });

  test("a lost connection is tried again, and nothing is lost", async () => {
    const { db, writes } = makeDb(turns(3), { lost: 2 });

    const result = await makePipeline(db, makeFakeEmbeddingService()).run();

    expect(writes).toEqual([3, 3, 3]);
    expect(result.turnsEmbedded).toBe(3);
    expect(result.turnsErrored).toBe(0);
  });

  test("a database that stays away stops the run before more embeddings are bought", async () => {
    const { db, writes } = makeDb(turns(6), { lost: 99 });

    const result = await makePipeline(db, makeFakeEmbeddingService(), 3).run();

    expect(writes).toEqual([3, 3, 3]);
    expect(result.embeddingCallsMade).toBe(1);
    expect(result.turnsErrored).toBe(3);
  });

  test("a row that cannot be written costs itself, not its batch", async () => {
    const { db, store, writes } = makeDb(turns(6), { badTurns: [1] });

    const result = await makePipeline(db, makeFakeEmbeddingService(), 3).run();

    // The batch with turn 1 fails, its three rows are written alone, the next batch is whole.
    expect(writes).toEqual([3, 1, 1, 1, 3]);
    expect(result.turnsEmbedded).toBe(5);
    expect(result.turnsErrored).toBe(1);
    expect([...store.values()].filter((r) => r.embedding === null)).toHaveLength(1);
  });
});
