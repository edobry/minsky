import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { decode, encode } from "gpt-tokenizer/encoding/cl100k_base";
import { embeddingTokenBudget } from "../ai/embeddings/truncate-input";
import { readRestoreDependencies } from "./transcript-restore-dependencies";
import { WORKER_CONVERSATION_PREFIX } from "./turn-extractor";
import type { Sql } from "postgres";
import type { ConversationId } from "../ids";
import {
  planTranscriptRestore,
  totalRestoreCounts,
  type RestoreCounts,
} from "./transcript-restore-plan";
import { readSnapshot, restoreDatabase } from "./transcript-restore-snapshot";
import { DEFAULT_EXTRACT_ALL_BATCH_SIZE } from "./turn-writer";
export { previewClientOptions } from "./transcript-restore-snapshot";

/** One caller-selected extraction batch. No repair, waiting-line flush or provider access.
 * A contiguous capture cannot establish whether the end of the source file was captured.
 * Only use a local tokenizer. Results count incremental embedding work, excluding backlog.
 */
export async function previewTranscriptRestore(
  source: { readonly $client: Sql },
  requested: readonly ConversationId[],
  countTokens: (text: string) => number,
  onStatement?: () => void
) {
  const ids = [...new Set(requested)];
  if (
    !ids.length ||
    ids.length > DEFAULT_EXTRACT_ALL_BATCH_SIZE ||
    ids.some((id) => typeof id !== "string" || !id.trim() || id.includes("\0"))
  )
    throw new Error("Invalid preview batch");

  try {
    const db = restoreDatabase(source, onStatement);
    const { inputs, excluded, pending } = await db.transaction(
      (tx) => readSnapshot(tx, ids, "preview"),
      {
        isolationLevel: "repeatable read",
        accessMode: "read only",
      }
    );
    // Keep the original explicit-batch result shape.
    excluded.unsafe += pending;
    const reports: RestoreCounts[] = [];
    for (const input of inputs.values()) {
      let tokenFailure = false;
      try {
        reports.push(
          planTranscriptRestore(input, (text) => {
            // The planner hides tokenizer exceptions. Keep operational failures
            // separate from unsafe input even when the tokenizer throws.
            tokenFailure = true;
            const count = countTokens(text);
            tokenFailure = !Number.isSafeInteger(count) || count < 0;
            return count;
          }).counts
        );
      } catch (error) {
        if (tokenFailure) throw error;
        // intentional-swallow: the exclusion count is public, planner inputs and errors are private.
        excluded.unsafe++;
      }
    }

    return { counts: totalRestoreCounts(reports), excluded };
  } catch {
    throw new Error("Transcript preview failed");
  }
}

const model = "text-embedding-3-small";
const budget = embeddingTokenBudget(model);

/** Estimate a single embedding input locally, including decode/re-encode drift.
 * Tokenize even short strings: a multibyte character can exceed one token.
 * This models the budget, rather than the service's character fast path or
 * its fallback on tokenizer failure. Special markers are plain transcript text.
 */
function estimate(text: string): number {
  const options = { disallowedSpecial: new Set<string>() };
  const tokens = encode(text, options);
  if (tokens.length <= budget) return tokens.length;
  return encode(decode(tokens.slice(0, budget)), options).length;
}

/** Read a page's transcripts, captures and dependencies in bulk. The caller
 * retains only counts and the stable key of the last conversation.
 */
async function readPage(tx: PostgresJsDatabase, after: ConversationId | null) {
  const { inputs, excluded, pending, size, last } = await readSnapshot(
    tx,
    { after, limit: DEFAULT_EXTRACT_ALL_BATCH_SIZE },
    "preview"
  );
  const regular = [...inputs.keys()].filter((id) => !id.startsWith(WORKER_CONVERSATION_PREFIX));
  const validate = await readRestoreDependencies(tx, regular, false);
  const candidates: RestoreCounts[] = [];
  const workers: RestoreCounts[] = [];
  for (const [id, input] of inputs) {
    let counting = false;
    try {
      if (!id.trim()) throw new Error("Invalid identity");
      const plan = planTranscriptRestore(input, (text) => {
        counting = true;
        const count = estimate(text);
        counting = false;
        return count;
      });
      if (id.startsWith(WORKER_CONVERSATION_PREFIX)) workers.push(plan.counts);
      else if (plan.counts.ambiguousTurns) excluded.unsafe++;
      else {
        validate(id, input, plan.candidate());
        candidates.push(plan.counts);
      }
    } catch (error) {
      if (counting) throw error;
      // intentional-swallow: only count rejected conversations. Never include their data.
      excluded.unsafe++;
    }
  }
  return {
    size,
    last,
    excluded: { ...excluded, pending },
    candidates: totalRestoreCounts(candidates),
    workers: totalRestoreCounts(workers),
  };
}

/** Aggregate the supplied database in a single read-only snapshot. Uses the
 * assumed OpenAI small model, not live provider configuration. Only proposed
 * incremental embedding work is counted. A candidate still needs its own
 * locked revalidation. Worker conversations are preview-only.
 */
export async function previewAllTranscriptRestores(
  source: { readonly $client: Sql },
  afterPage?: () => Promise<void>
) {
  try {
    const db = restoreDatabase(source);
    return await db.transaction(
      async (tx) => {
        const totals = {
          model,
          conversations: 0,
          candidates: totalRestoreCounts([]),
          workers: totalRestoreCounts([]),
          excluded: { unsupportedHarness: 0, pending: 0, missingData: 0, unsafe: 0 },
        };
        let after: ConversationId | null = null;
        for (;;) {
          // Keyset pagination bounds memory to one extraction batch.
          const page = await readPage(tx, after);
          if (!page.size) break;
          if (page.last === undefined || page.last === after) throw new Error("Invalid page");
          totals.conversations += page.size;
          totals.candidates = totalRestoreCounts([totals.candidates, page.candidates]);
          totals.workers = totalRestoreCounts([totals.workers, page.workers]);
          for (const field of Object.keys(totals.excluded) as (keyof typeof totals.excluded)[])
            totals.excluded[field] += page.excluded[field];
          await afterPage?.();
          if (page.size < DEFAULT_EXTRACT_ALL_BATCH_SIZE) break;
          after = page.last;
        }
        return totals;
      },
      { isolationLevel: "repeatable read", accessMode: "read only" }
    );
  } catch {
    throw new Error("Transcript preview failed");
  }
}
