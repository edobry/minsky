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
    const { inputs, excluded } = await db.transaction((tx) => readSnapshot(tx, ids, "preview"), {
      isolationLevel: "repeatable read",
      accessMode: "read only",
    });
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
