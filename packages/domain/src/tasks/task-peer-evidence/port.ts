import type { AnnotatedPresenceClaim } from "../../presence/types";
import type { CompactPeerEvent, CompactTaskWorkspace } from "./types";

export interface TaskPeerEvidenceClaimsBatch {
  available: boolean;
  error?: string;
  bySubject: ReadonlyMap<string, readonly AnnotatedPresenceClaim[]>;
  operations: number;
}

export interface TaskPeerEvidencePartitionedBatch<T> {
  available: boolean;
  error?: string;
  byTask: ReadonlyMap<string, readonly T[]>;
  truncatedByTask: ReadonlyMap<string, boolean>;
  operations: number;
}

export interface TaskPeerEvidencePort {
  readClaimsBatch(
    subjectIds: readonly string[],
    staleThresholdMs: number
  ): Promise<TaskPeerEvidenceClaimsBatch>;

  readEventsBatch(
    qualifiedTaskIds: readonly string[],
    perTaskLimit: number,
    eventTypes: readonly string[]
  ): Promise<TaskPeerEvidencePartitionedBatch<CompactPeerEvent>>;

  readWorkspacesBatch(
    qualifiedTaskIds: readonly string[],
    perTaskLimit: number,
    projectScope?: string
  ): Promise<TaskPeerEvidencePartitionedBatch<CompactTaskWorkspace>>;
}
