/** Observed shortlist size on 2026-12-29 (mt#6942). */
export const MAX_TASK_PEER_EVIDENCE_BATCH = 9;

/** Default per-task event page (matches events.list default ceiling discipline). */
export const DEFAULT_EVENTS_PER_TASK = 50;

/** Default per-task workspace rows returned. */
export const DEFAULT_WORKSPACES_PER_TASK = 20;

/** Extra row fetched per partition to detect truncation without a second count query. */
export const TRUNCATION_PROBE_ROW = 1;

export const PEER_EVIDENCE_EVENT_TYPES = ["session.started", "task.status_changed"] as const;
