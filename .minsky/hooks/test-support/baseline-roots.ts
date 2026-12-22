/** The hook modules that the baseline tests start from (mt#3499, mt#5834). */

export const RUN_STATE_HOOK = "record-conversation-run-state.ts";
export const TRANSCRIPT_INGEST_HOOK = "transcript-ingest-on-session-end.ts";

/** The vendorable observability baseline (mt#3499) plus its contract module. */
export const BASELINE_ROOTS = [RUN_STATE_HOOK, TRANSCRIPT_INGEST_HOOK, "types.ts"] as const;
