/**
 * Derive per-role support from synthetic evidence bundles (no live stores).
 *
 * @see mt#6544
 */

import type {
  ChangeAttributionAnswer,
  ChangeContributorRole,
  RoleSupportLevel,
  RoleSupportRecord,
  ScopedChangeTarget,
  WorkOriginKind,
} from "./change-attribution-types";

export const CHANGE_ATTRIBUTION_INTERPRETATION_VERSION = "change-attribution-2026-12-25";

export type ToolCallPairStatus = "verified" | "withheld" | "unknown";

export interface SyntheticToolCallPair {
  readonly callId: string;
  readonly conversationId: string;
  readonly toolName: string;
  readonly status: ToolCallPairStatus;
  readonly operationSucceeded: boolean | null;
  readonly workerId: string | null;
}

export interface SyntheticCommitAttempt {
  readonly attemptId: string;
  readonly fullSha: string;
  readonly repository: string;
  readonly localCommitSucceeded: boolean;
  readonly pushSucceeded: boolean | null;
  readonly workerId: string | null;
  readonly commitOperationId: string | null;
}

export interface SyntheticWorkspaceLink {
  readonly conversationId: string;
  readonly workspaceId: string;
  readonly provesRole: ChangeContributorRole | null;
}

export interface SyntheticAttributionBundle {
  readonly target: ScopedChangeTarget;
  readonly taskFilerId: string | null;
  readonly verifiedRequestRef: string | null;
  readonly toolPairs: readonly SyntheticToolCallPair[];
  readonly commitAttempts: readonly SyntheticCommitAttempt[];
  readonly workspaceLinks: readonly SyntheticWorkspaceLink[];
  readonly workOrigin: WorkOriginKind | null;
  readonly sourceVersionRejected: boolean;
  readonly hasFreshnessSignal: boolean;
}

const HISTORY_READ_TOOLS = new Set(["git_log", "git_blame", "git_search", "repo_search"]);

const COMMIT_WRITE_TOOLS = new Set(["session_commit", "git_commit"]);

/** Evaluate role support for one target from an authorized synthetic bundle. */
export function evaluateChangeAttribution(
  bundle: SyntheticAttributionBundle
): ChangeAttributionAnswer {
  if (bundle.sourceVersionRejected && !bundle.hasFreshnessSignal) {
    return {
      target: bundle.target,
      roles: [],
      workOrigin: null,
      interpretationVersion: CHANGE_ATTRIBUTION_INTERPRETATION_VERSION,
    };
  }

  const roles: RoleSupportRecord[] = [];

  const filedBy = evaluateFiledBy(bundle);
  if (filedBy) {
    roles.push(filedBy);
  }

  const committedBy = evaluateCommittedBy(bundle);
  if (committedBy) {
    roles.push(committedBy);
  }

  return {
    target: bundle.target,
    roles,
    workOrigin: bundle.workOrigin,
    interpretationVersion: CHANGE_ATTRIBUTION_INTERPRETATION_VERSION,
  };
}

function evaluateFiledBy(bundle: SyntheticAttributionBundle): RoleSupportRecord | null {
  if (!bundle.taskFilerId) {
    return null;
  }
  const hasVerifiedFiling =
    bundle.verifiedRequestRef !== null ||
    bundle.toolPairs.some(
      (p) => p.status === "verified" && p.operationSucceeded === true && p.workerId !== null
    );
  if (!hasVerifiedFiling) {
    return roleRecord("filed_by", "unknown", null, "No verified filing evidence");
  }
  return roleRecord(
    "filed_by",
    "observed",
    bundle.taskFilerId,
    "Task filing tied to verified request or tool pair"
  );
}

function evaluateCommittedBy(bundle: SyntheticAttributionBundle): RoleSupportRecord | null {
  const revision = bundle.target.revision.toLowerCase();
  const successfulLocal = bundle.commitAttempts.filter(
    (a) =>
      a.localCommitSucceeded &&
      a.fullSha.toLowerCase() === revision &&
      repositoryMatchesTarget(a.repository, bundle.target)
  );

  if (successfulLocal.length > 0) {
    const workers = new Set(
      successfulLocal.map((a) => a.workerId).filter((id): id is string => id !== null)
    );
    if (workers.size === 1) {
      const [workerId] = [...workers];
      return roleRecord(
        "committed_by",
        "observed",
        workerId ?? null,
        "Local commit succeeded for scoped revision; push outcome does not grant extra authorship"
      );
    }
    if (workers.size > 1) {
      return roleRecord(
        "committed_by",
        "disputed",
        null,
        "Multiple workers credited for the same local commit revision"
      );
    }
  }

  const verifiedCommitTools = bundle.toolPairs.filter(
    (p) =>
      COMMIT_WRITE_TOOLS.has(p.toolName) && p.status === "verified" && p.operationSucceeded === true
  );
  const historyReads = bundle.toolPairs.filter((p) => HISTORY_READ_TOOLS.has(p.toolName));

  if (verifiedCommitTools.length > 0 && successfulLocal.length === 0) {
    return roleRecord(
      "committed_by",
      "unknown",
      null,
      "Commit tool succeeded without matching local commit attempt for target revision"
    );
  }

  if (historyReads.length > 0 && successfulLocal.length === 0 && verifiedCommitTools.length === 0) {
    return roleRecord(
      "committed_by",
      "unknown",
      null,
      "History read does not establish authorship"
    );
  }

  return null;
}

function repositoryMatchesTarget(attemptRepository: string, target: ScopedChangeTarget): boolean {
  if (target.repository === null) {
    return true;
  }
  return attemptRepository.toLowerCase() === target.repository.toLowerCase();
}

function roleRecord(
  role: ChangeContributorRole,
  level: RoleSupportLevel,
  workerId: string | null,
  reason: string
): RoleSupportRecord {
  return {
    role,
    level,
    workerId,
    reason,
    eventTime: null,
    observationTime: null,
    permittedReference: null,
    coverageNote: null,
  };
}
