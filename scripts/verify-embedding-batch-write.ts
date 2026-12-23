#!/usr/bin/env bun
/**
 * Checks the embedding backfill's writes against a real Postgres (mt#6068): the
 * number of statements follows the number of batches, and one failing row does not
 * cost the rest of its batch. Uses its own throwaway container, never a configured
 * database. Needs Docker and the `pgvector/pgvector:pg17` image.
 *
 *   bun scripts/verify-embedding-batch-write.ts
 */
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { PerTurnEmbeddingPipeline } from "@minsky/domain/transcripts/per-turn-embedding-pipeline";
import type { EmbeddingService } from "@minsky/domain/ai/embeddings/types";
import {
  newHandle,
  removeThrowawayPostgres,
  startThrowawayPostgres,
} from "./lib/throwaway-postgres";

const TURNS = 500;
const BATCH = 20;
const BAD_TURN = 137;
const PURPOSE = "embedding-batch-write";

const vector = (): number[] => Array<number>(1536).fill(0.5);
const embeddings: EmbeddingService = {
  generateEmbedding: async () => vector(),
  generateEmbeddings: async (texts) => texts.map(vector),
};

const handle = newHandle(PURPOSE);
let failed = false;
try {
  const { port } = await startThrowawayPostgres(handle, PURPOSE, "minsky", undefined, {
    image: "pgvector/pgvector:pg17",
  });
  const client = postgres(`postgres://minsky@127.0.0.1:${port}/minsky`, { onnotice: () => {} });
  let statements: string[] = [];
  const db = drizzle(client, { logger: { logQuery: (query) => statements.push(query) } });
  try {
    await client.unsafe(`
      CREATE EXTENSION vector;
      CREATE TABLE agent_transcript_turns (
        agent_session_id text NOT NULL, turn_index integer NOT NULL,
        user_text text, assistant_text text, embedding vector(1536),
        PRIMARY KEY (agent_session_id, turn_index));
      INSERT INTO agent_transcript_turns (agent_session_id, turn_index, user_text)
        SELECT 's', i, 'turn ' || i FROM generate_series(0, ${TURNS - 1}) AS i;
    `);
    const run = async (name: string) => {
      statements = [];
      const result = await new PerTurnEmbeddingPipeline(db, embeddings).run();
      const updates = statements.filter((q) => /^\s*update/i.test(q)).length;
      const [row] = await client`
        SELECT count(*) FILTER (WHERE embedding IS NOT NULL)::int AS written,
               count(*) FILTER (WHERE embedding IS NULL)::int AS missing
        FROM agent_transcript_turns`;
      console.log(JSON.stringify({ name, ...result, updates, ...row }));
      return { updates, written: row?.written as number };
    };

    const clean = await run("clean");
    await client.unsafe(`
      UPDATE agent_transcript_turns SET embedding = NULL;
      ALTER TABLE agent_transcript_turns ADD CONSTRAINT one_bad_row
        CHECK (turn_index <> ${BAD_TURN} OR embedding IS NULL);
    `);
    const bad = await run("one bad row");

    const batches = Math.ceil(TURNS / BATCH);
    failed =
      clean.updates !== batches ||
      clean.written !== TURNS ||
      // The failed batch statement is followed by one statement for each of its rows.
      bad.updates !== batches + BATCH ||
      bad.written !== TURNS - 1;
  } finally {
    await client.end();
  }
} finally {
  removeThrowawayPostgres(handle);
}
console.log(failed ? "FAIL" : "PASS");
process.exit(failed ? 1 : 0);
