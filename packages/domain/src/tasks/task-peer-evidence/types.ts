import type { AnnotatedPresenceClaim } from "../../presence/types";

export type SourceCoverage = "complete" | "partial" | "unavailable";

export interface CompactPeerEvent {
  id: string;
  eventType: string;
  createdAt: string;
  actor?: string;
  /** True when the row has no actor — must not be read as "nobody else's". */
  actorUnknown: boolean;
  relatedSessionId?: string;
}

export interface CompactTaskWorkspace {
  sessionId: string;
  status?: string;
  projectId?: string;
  createdAt?: string;
  lastActivityAt?: string;
}

export interface TaskPeerEvidenceSourceSlice<T> {
  available: boolean;
  coverage: SourceCoverage;
  error?: string;
  items: T[];
  truncated: boolean;
  /** Present when `truncated` — same filters, next page for this task only. */
  continuation?: { skip: number; limit: number };
}

export interface TaskPeerEvidenceClaimsSlice
  extends TaskPeerEvidenceSourceSlice<AnnotatedPresenceClaim> {
  fresh: AnnotatedPresenceClaim[];
  stale: AnnotatedPresenceClaim[];
}

export interface TaskPeerEvidenceEntry {
  inputIndex: number;
  input: string;
  qualifiedTaskId: string | null;
  presenceSubjectId: string | null;
  invalidInput?: string;
  claims: TaskPeerEvidenceClaimsSlice;
  events: TaskPeerEvidenceSourceSlice<CompactPeerEvent>;
  workspaces: TaskPeerEvidenceSourceSlice<CompactTaskWorkspace>;
}

export interface TaskPeerEvidenceReadResult {
  guidance: string;
  asOf: string;
  entries: TaskPeerEvidenceEntry[];
  storageOperations: number;
  batchTruncated?: boolean;
}
