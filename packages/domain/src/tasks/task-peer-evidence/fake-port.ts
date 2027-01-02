import type { AnnotatedPresenceClaim } from "../../presence/types";
import type { TaskPeerEvidencePort } from "./port";
import type { CompactPeerEvent, CompactTaskWorkspace } from "./types";
import { TRUNCATION_PROBE_ROW } from "./constants";

export class FakeTaskPeerEvidencePort implements TaskPeerEvidencePort {
  claimsBySubject = new Map<string, AnnotatedPresenceClaim[]>();
  eventsByTask = new Map<string, CompactPeerEvent[]>();
  workspacesByTask = new Map<string, CompactTaskWorkspace[]>();

  claimsAvailable = true;
  eventsAvailable = true;
  workspacesAvailable = true;

  claimsError?: string;
  eventsError?: string;
  workspacesError?: string;

  /** Incremented once per batch source invocation (mt#6942 acceptance). */
  operationCount = 0;

  /** Injectable clock for stale annotation in tests. */
  nowMs = Date.now();

  async readClaimsBatch(
    subjectIds: readonly string[],
    staleThresholdMs: number
  ): Promise<{
    available: boolean;
    error?: string;
    bySubject: ReadonlyMap<string, readonly AnnotatedPresenceClaim[]>;
    operations: number;
  }> {
    if (subjectIds.length === 0) {
      return { available: true, bySubject: new Map(), operations: 0 };
    }
    this.operationCount += 1;
    if (!this.claimsAvailable) {
      return {
        available: false,
        error: this.claimsError ?? "claims unavailable",
        bySubject: new Map(),
        operations: 1,
      };
    }
    const bySubject = new Map<string, readonly AnnotatedPresenceClaim[]>();
    const staleThreshold = new Date(this.nowMs - staleThresholdMs);
    for (const subjectId of subjectIds) {
      const rows = this.claimsBySubject.get(subjectId) ?? [];
      bySubject.set(
        subjectId,
        rows.map((row) => ({
          ...row,
          stale: new Date(row.lastRefreshedAt) < staleThreshold,
        }))
      );
    }
    return { available: true, bySubject, operations: 1 };
  }

  async readEventsBatch(
    qualifiedTaskIds: readonly string[],
    perTaskLimit: number,
    _eventTypes: readonly string[]
  ): Promise<{
    available: boolean;
    error?: string;
    byTask: ReadonlyMap<string, readonly CompactPeerEvent[]>;
    truncatedByTask: ReadonlyMap<string, boolean>;
    operations: number;
  }> {
    if (qualifiedTaskIds.length === 0) {
      return {
        available: true,
        byTask: new Map(),
        truncatedByTask: new Map(),
        operations: 0,
      };
    }
    this.operationCount += 1;
    if (!this.eventsAvailable) {
      return {
        available: false,
        error: this.eventsError ?? "events unavailable",
        byTask: new Map(),
        truncatedByTask: new Map(),
        operations: 1,
      };
    }
    const byTask = new Map<string, readonly CompactPeerEvent[]>();
    const truncatedByTask = new Map<string, boolean>();
    const fetchLimit = perTaskLimit + TRUNCATION_PROBE_ROW;
    for (const taskId of qualifiedTaskIds) {
      const all = this.eventsByTask.get(taskId) ?? [];
      const page = all.slice(0, fetchLimit);
      const truncated = all.length > perTaskLimit;
      byTask.set(taskId, page.slice(0, perTaskLimit));
      truncatedByTask.set(taskId, truncated);
    }
    return { available: true, byTask, truncatedByTask, operations: 1 };
  }

  async readWorkspacesBatch(
    qualifiedTaskIds: readonly string[],
    perTaskLimit: number,
    _projectScope?: string
  ): Promise<{
    available: boolean;
    error?: string;
    byTask: ReadonlyMap<string, readonly CompactTaskWorkspace[]>;
    truncatedByTask: ReadonlyMap<string, boolean>;
    operations: number;
  }> {
    if (qualifiedTaskIds.length === 0) {
      return {
        available: true,
        byTask: new Map(),
        truncatedByTask: new Map(),
        operations: 0,
      };
    }
    this.operationCount += 1;
    if (!this.workspacesAvailable) {
      return {
        available: false,
        error: this.workspacesError ?? "workspaces unavailable",
        byTask: new Map(),
        truncatedByTask: new Map(),
        operations: 1,
      };
    }
    const byTask = new Map<string, readonly CompactTaskWorkspace[]>();
    const truncatedByTask = new Map<string, boolean>();
    const fetchLimit = perTaskLimit + TRUNCATION_PROBE_ROW;
    for (const taskId of qualifiedTaskIds) {
      const all = this.workspacesByTask.get(taskId) ?? [];
      const page = all.slice(0, fetchLimit);
      const truncated = all.length > perTaskLimit;
      byTask.set(taskId, page.slice(0, perTaskLimit));
      truncatedByTask.set(taskId, truncated);
    }
    return { available: true, byTask, truncatedByTask, operations: 1 };
  }
}
