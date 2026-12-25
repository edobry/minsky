// Pure functions for recording a raw `Agent` launch (mt#2292), and for reading the stamp
// that launches carried until mt#5792.
//
// PreToolUse on `Agent` has `session_id` + `tool_use_id` and no `agent_id`; SubagentStop has
// the reverse. mt#2292 bridged the two by writing the parent's key into the prompt. Nothing
// writes a stamp any more: it changed a call that Claude Code's auto mode had already
// reviewed. The join is stored after the launch instead (`agent-launch-join.ts`). The READ
// half stays for transcripts of workers launched before that.
//
// Kept separate from the guard's imperative shell so the parser and the recording decision
// are testable without a DB, a harness payload, or a domain bootstrap — the coupling that
// let the pre-mt#3019 Stop-side bug hide behind green mocks.

// The format marker, its pattern, the `DispatchStamp` shape and the READ half
// live in `@minsky/shared/dispatch-stamp`.
//
// MERGE RESOLUTION (mt#4354 × mt#4401). Both sides moved `DISPATCH_STAMP_VERSION`
// out of this file for the SAME stated reason — one definition, so the writer and
// the reader cannot drift — and picked different homes. mt#4401 (PR #3242 R2) put
// it in `@minsky/domain/transcripts/user-line-origin`, beside the classifier that
// reads back what this module writes. mt#4354 put it in `@minsky/shared`.
//
// Shared wins because it is the only home that satisfies BOTH invariants: the
// cockpit's browser bundle must parse a stamp to build the ascent link, and
// `custom/no-node-import-in-cockpit-web` (mt#3239) bars the bundle from importing
// `@minsky/domain` at all. Domain-as-home would have forced the browser to
// re-declare the token — reintroducing exactly the drift mt#4401 moved it to
// prevent, one consumer over. `user-line-origin.ts` now imports it from shared,
// so all three consumers read one definition.
//
// Re-exported so every existing importer of this module keeps working unchanged.
export {
  DISPATCH_STAMP_VERSION,
  parseDispatchStamp,
  type DispatchStamp,
} from "@minsky/shared/dispatch-stamp";
import { parseDispatchStamp, type DispatchStamp } from "@minsky/shared/dispatch-stamp";

/**
 * The last moment a launch could still be given a stamp: the merge of the change that removed
 * the writer (PR #4349, mt#5792). Measured on one Mac the same day: the last worker prompt
 * with a stamp was sent at 20:36:30Z, and none of the 131 sent after this moment has one.
 */
export const STAMPS_WRITTEN_UNTIL_MS = Date.parse("2026-12-22T20:44:56Z");

/** The type and the time of a transcript line, or null for one that does not parse. */
function recordHeadOf(line: string): { type?: unknown; timestamp?: unknown } | null {
  try {
    return JSON.parse(line) as { type?: unknown; timestamp?: unknown } | null;
  } catch {
    // intentional-swallow: a damaged line is skipped, as every transcript reader here does.
    return null;
  }
}

/**
 * Recover the dispatch stamp from a child transcript's raw JSONL lines.
 *
 * Takes lines rather than a path so the scan is pure — the Stop hook owns the file read.
 *
 * Reads the FIRST `user` record only: that is the dispatched prompt (measured 2026-08-08).
 * Since mt#5792 prompts carry no stamp, so one found further down is a quote the worker came
 * across, and taking it for this worker's own would close another worker's row.
 *
 * Within that record it is a substring scan over the raw line rather than a parse of the
 * decoded `content` field. The stamp is plain ASCII with no JSON metacharacters, so it
 * survives JSON encoding byte-for-byte, and a raw scan cannot be defeated by the several
 * shapes a `content` field takes (a bare string, or an array of typed blocks).
 *
 * Returns null when that prompt carries no stamp — a subagent dispatched before mt#2292, or
 * after mt#5792 stopped writing them.
 *
 * Also null for a stamp in a prompt sent after {@link STAMPS_WRITTEN_UNTIL_MS} (mt#6074).
 * Nothing wrote it for that launch, so it was copied from an older call, and closing by it
 * would write this worker onto that call's row. A record without a readable time keeps its
 * stamp: the rule needs evidence that the prompt is too young.
 */
export function findStampInTranscriptLines(
  lines: readonly string[],
  writtenUntilMs: number = STAMPS_WRITTEN_UNTIL_MS
): DispatchStamp | null {
  const openingPrompt = lines.find((line) => recordHeadOf(line)?.type === "user");
  if (openingPrompt === undefined) return null;
  const sent = recordHeadOf(openingPrompt)?.timestamp;
  const sentMs = typeof sent === "string" ? Date.parse(sent) : Number.NaN;
  if (Number.isFinite(sentMs) && sentMs > writtenUntilMs) return null;
  return parseDispatchStamp(openingPrompt);
}

/**
 * Extract the Minsky workspace session id a generated prompt refers to.
 *
 * `session_generate_prompt` emits absolute session-workspace paths
 * (`~/.local/state/minsky/sessions/<sessionId>/...`) and forbids `cd`, which is
 * what makes the id recoverable from the prompt text at all. Returns null for a
 * prompt that names no session — a bare `Explore`/`general-purpose` dispatch,
 * which legitimately has no Minsky workspace.
 *
 * This is the reconciliation key for the no-double-write rule: a prompt that
 * names a session already has a row, written by `session_generate_prompt`.
 */
export function extractMinskySessionIdFromPrompt(prompt: string | undefined): string | null {
  if (!prompt) return null;
  const match = prompt.match(/\/sessions\/([0-9a-fA-F-]{8,})(?:[/\s"'`]|$)/);
  return match?.[1] ?? null;
}

/**
 * Sentinel written to `agent_type` when the payload carries no `subagent_type`.
 *
 * Duplicated from `src/mcp/subagent-dispatch-tracker.ts`'s `UNKNOWN_AGENT_TYPE`
 * rather than imported, for the same reason `HOOK_UNKNOWN_TASK_ID` is duplicated
 * in `record-subagent-invocation.ts`: it keeps this module pure, synchronous and
 * dependency-free, so its tests need no domain module tree. The sibling test
 * pins the two constants equal, so a change to either side fails a test rather
 * than drifting silently.
 */
export const HOOK_UNKNOWN_AGENT_TYPE = "unknown";

/** What the dispatch-time guard should do with one `Agent` tool call. */
export type DispatchRecordingDecision =
  | { action: "skip"; reason: string }
  | {
      action: "record";
      stamp: DispatchStamp;
      /** Present when the prompt names a Minsky workspace — see {@link extractMinskySessionIdFromPrompt}. */
      subagentSessionId: string | null;
      agentType: string;
    };

/**
 * Decide whether an `Agent` call can be recorded, from the PreToolUse payload
 * alone.
 *
 * The only skip case is a missing harness identifier. Both are supplied by the
 * harness on every real `Agent` call (observed 2026-08-05), so a skip here means
 * a synthetic or malformed payload — recording one would produce a row keyed on
 * nothing, which is strictly worse than recording nothing at all. That is the
 * same judgment `decideRecordingAction` makes on the Stop side, for the same
 * reason.
 *
 * Note what is NOT a skip: an unresolvable task id. The row is still worth
 * writing — it carries a real dispatch that really happened — and the task id
 * sentinel exists precisely so the Stop side can fill in what the dispatch side
 * could not.
 */
export function decideDispatchRecording(params: {
  sessionId: string | undefined;
  toolUseId: string | undefined;
  prompt: string | undefined;
  subagentType: string | undefined;
}): DispatchRecordingDecision {
  const { sessionId, toolUseId, prompt, subagentType } = params;

  if (!sessionId || !toolUseId) {
    return {
      action: "skip",
      reason: `missing harness identity (session_id=${sessionId ?? "absent"}, tool_use_id=${toolUseId ?? "absent"})`,
    };
  }

  return {
    action: "record",
    stamp: { parentAgentSessionId: sessionId, parentToolUseId: toolUseId },
    subagentSessionId: extractMinskySessionIdFromPrompt(prompt),
    agentType: subagentType && subagentType.length > 0 ? subagentType : HOOK_UNKNOWN_AGENT_TYPE,
  };
}
