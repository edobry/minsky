import { PRESENCE_CLAIM_TTL_MS } from "../../presence/types";
import {
  DEFAULT_EVENTS_PER_TASK,
  DEFAULT_WORKSPACES_PER_TASK,
  MAX_TASK_PEER_EVIDENCE_BATCH,
  PEER_EVIDENCE_EVENT_TYPES,
} from "./constants";
import {
  normalizePeerEvidenceInputs,
  uniquePresenceSubjectIds,
  uniqueQualifiedTaskIds,
} from "./normalize-inputs";
import type { TaskPeerEvidencePort } from "./port";
import type {
  SourceCoverage,
  TaskPeerEvidenceClaimsSlice,
  TaskPeerEvidenceEntry,
  TaskPeerEvidenceReadResult,
  TaskPeerEvidenceSourceSlice,
} from "./types";

const GUIDANCE =
  "Narrow candidates first: use tasks_search for discovery and refs_status for known ids and " +
  "statuses. tasks_list does not support title search — an invalid filter wastes a request. " +
  "Open pull requests and git history stay separate reads. Re-run this grouped read immediately " +
  "before any selection, recommendation, or write; incomplete coverage never means unclaimed.";

function sliceFromPartition<T>(
  available: boolean,
  error: string | undefined,
  items: readonly T[],
  truncated: boolean,
  limit: number
): TaskPeerEvidenceSourceSlice<T> {
  let coverage: SourceCoverage = "complete";
  if (!available) {
    coverage = "unavailable";
  } else if (truncated) {
    coverage = "partial";
  }
  return {
    available,
    coverage,
    error,
    items: [...items],
    truncated,
    ...(truncated && available ? { continuation: { skip: limit, limit } } : {}),
  };
}

function emptyClaimsSlice(reason?: string): TaskPeerEvidenceClaimsSlice {
  return {
    available: false,
    coverage: reason ? "unavailable" : "complete",
    error: reason,
    items: [],
    fresh: [],
    stale: [],
    truncated: false,
  };
}

function emptySlice<T>(reason?: string): TaskPeerEvidenceSourceSlice<T> {
  return {
    available: false,
    coverage: reason ? "unavailable" : "complete",
    error: reason,
    items: [],
    truncated: false,
  };
}

export interface ReadTaskPeerEvidenceOptions {
  staleThresholdMs?: number;
  eventsPerTask?: number;
  workspacesPerTask?: number;
  projectScope?: string;
  nowMs?: number;
}

/**
 * Grouped read-only peer evidence for a candidate shortlist (mt#6942).
 */
export async function readTaskPeerEvidence(
  rawTaskIds: readonly string[],
  port: TaskPeerEvidencePort,
  options: ReadTaskPeerEvidenceOptions = {}
): Promise<TaskPeerEvidenceReadResult> {
  const asOf = new Date(options.nowMs ?? Date.now()).toISOString();
  const batchTruncated = rawTaskIds.length > MAX_TASK_PEER_EVIDENCE_BATCH;
  const inputs = normalizePeerEvidenceInputs(rawTaskIds.slice(0, MAX_TASK_PEER_EVIDENCE_BATCH));
  const staleThresholdMs = options.staleThresholdMs ?? PRESENCE_CLAIM_TTL_MS;
  const eventsPerTask = options.eventsPerTask ?? DEFAULT_EVENTS_PER_TASK;
  const workspacesPerTask = options.workspacesPerTask ?? DEFAULT_WORKSPACES_PER_TASK;

  const subjectIds = uniquePresenceSubjectIds(inputs);
  const qualifiedIds = uniqueQualifiedTaskIds(inputs);

  const [claimsBatch, eventsBatch, workspacesBatch] = await Promise.all([
    subjectIds.length > 0
      ? port.readClaimsBatch(subjectIds, staleThresholdMs)
      : Promise.resolve({
          available: true,
          error: undefined,
          bySubject: new Map<string, readonly []>(),
          operations: 0,
        }),
    qualifiedIds.length > 0
      ? port.readEventsBatch(qualifiedIds, eventsPerTask, PEER_EVIDENCE_EVENT_TYPES)
      : Promise.resolve({
          available: true,
          error: undefined,
          byTask: new Map(),
          truncatedByTask: new Map(),
          operations: 0,
        }),
    qualifiedIds.length > 0
      ? port.readWorkspacesBatch(qualifiedIds, workspacesPerTask, options.projectScope)
      : Promise.resolve({
          available: true,
          error: undefined,
          byTask: new Map(),
          truncatedByTask: new Map(),
          operations: 0,
        }),
  ]);

  const storageOperations =
    claimsBatch.operations + eventsBatch.operations + workspacesBatch.operations;

  const entries: TaskPeerEvidenceEntry[] = inputs.map((row) => {
    if (row.invalidInput) {
      return {
        inputIndex: row.inputIndex,
        input: row.input,
        qualifiedTaskId: null,
        presenceSubjectId: null,
        invalidInput: row.invalidInput,
        claims: emptyClaimsSlice(),
        events: emptySlice(),
        workspaces: emptySlice(),
      };
    }

    const claimsAll = row.presenceSubjectId
      ? [...(claimsBatch.bySubject.get(row.presenceSubjectId) ?? [])]
      : [];
    const claimsFresh = claimsAll.filter((c) => !c.stale);
    const claimsStale = claimsAll.filter((c) => c.stale);

    const eventItems = row.qualifiedTaskId
      ? [...(eventsBatch.byTask.get(row.qualifiedTaskId) ?? [])]
      : [];
    const eventTruncated = row.qualifiedTaskId
      ? (eventsBatch.truncatedByTask.get(row.qualifiedTaskId) ?? false)
      : false;

    const workspaceItems = row.qualifiedTaskId
      ? [...(workspacesBatch.byTask.get(row.qualifiedTaskId) ?? [])]
      : [];
    const workspaceTruncated = row.qualifiedTaskId
      ? (workspacesBatch.truncatedByTask.get(row.qualifiedTaskId) ?? false)
      : false;

    return {
      inputIndex: row.inputIndex,
      input: row.input,
      qualifiedTaskId: row.qualifiedTaskId,
      presenceSubjectId: row.presenceSubjectId,
      claims: {
        available: claimsBatch.available,
        coverage: claimsBatch.available ? "complete" : ("unavailable" as SourceCoverage),
        error: claimsBatch.error,
        items: claimsAll,
        fresh: claimsFresh,
        stale: claimsStale,
        truncated: false,
      },
      events: sliceFromPartition(
        eventsBatch.available,
        eventsBatch.error,
        eventItems,
        eventTruncated,
        eventsPerTask
      ),
      workspaces: sliceFromPartition(
        workspacesBatch.available,
        workspacesBatch.error,
        workspaceItems,
        workspaceTruncated,
        workspacesPerTask
      ),
    };
  });

  return {
    guidance: GUIDANCE,
    asOf,
    entries,
    storageOperations,
    ...(batchTruncated && { batchTruncated: true }),
  };
}
