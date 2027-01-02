/**
 * Synthetic evidence fixtures mapped to design-2026-12-25 acceptance cases.
 * No real transcript content.
 *
 * @see mt#6544
 */

import type { ScopedChangeTarget } from "../../change-attribution-types";
import type { ChangeTargetLookup, TargetResolutionContext } from "../../change-target-resolution";
import type { SyntheticAttributionBundle } from "../../role-support-evaluation";

export const PROJECT_ALPHA = "project-alpha";

export const REPO_MINSKY = "edobry/minsky";
export const REPO_FORK = "edobry/minsky-fork";

export const PR_42_SCOPED_MINSKY = "github.com/edobry/minsky#42";
export const PR_42_SCOPED_FORK = "github.com/edobry/minsky-fork#42";

export const FULL_SHA_SHARED_PREFIX = "526c28bae4f2d8a1c3b5d6e7f8091a2b3c4d5e6f";
export const FULL_SHA_MINSKY = FULL_SHA_SHARED_PREFIX;
export const FULL_SHA_FORK = "526c28bae4f2d8a1c3b5d6e7f8091a2b3c4d5e6a";

/** Failure control: two projects both have PR 42 (acceptance-cases.md). */
export const pr42AmbiguousLookup: ChangeTargetLookup = {
  projectId: PROJECT_ALPHA,
  kind: "pr",
  identifier: "42",
  provider: "github.com",
  repositoryCandidates: [REPO_MINSKY, REPO_FORK],
};

export const pr42ScopedMinskyLookup: ChangeTargetLookup = {
  projectId: PROJECT_ALPHA,
  kind: "pr",
  identifier: PR_42_SCOPED_MINSKY,
};

/** Failure control: two repositories share a short SHA prefix. */
export const shortShaAmbiguousLookup: ChangeTargetLookup = {
  projectId: PROJECT_ALPHA,
  kind: "commit",
  identifier: "526c28b",
};

export const shortShaResolutionContext: TargetResolutionContext = {
  projectId: PROJECT_ALPHA,
  commitCandidates: [
    { provider: "github.com", repository: REPO_MINSKY, fullSha: FULL_SHA_MINSKY },
    { provider: "github.com", repository: REPO_FORK, fullSha: FULL_SHA_FORK },
  ],
};

export const minsKyCommitTarget: ScopedChangeTarget = {
  projectId: PROJECT_ALPHA,
  provider: "github.com",
  repository: REPO_MINSKY,
  kind: "commit",
  revision: FULL_SHA_MINSKY,
};

/** G25 document commit — workspace links do not prove commit (acceptance-cases table). */
export const g25DocumentCommitBundle: SyntheticAttributionBundle = {
  target: {
    projectId: PROJECT_ALPHA,
    provider: "github.com",
    repository: REPO_MINSKY,
    kind: "commit",
    revision: "a1b2c3d4e5f6789012345678901234567890abcd",
  },
  taskFilerId: "worker-a1",
  verifiedRequestRef: "turn:request-verified",
  toolPairs: [
    {
      callId: "call-commit-1",
      conversationId: "conv-a1",
      toolName: "session_commit",
      status: "verified",
      operationSucceeded: true,
      workerId: "worker-a1",
    },
  ],
  commitAttempts: [
    {
      attemptId: "attempt-1",
      fullSha: "a1b2c3d4e5f6789012345678901234567890abcd",
      repository: REPO_MINSKY,
      localCommitSucceeded: true,
      pushSucceeded: true,
      workerId: "worker-a1",
      commitOperationId: "op-commit-1",
    },
  ],
  workspaceLinks: [
    { conversationId: "conv-a2", workspaceId: "ws-1", provesRole: null },
    { conversationId: "conv-a3", workspaceId: "ws-2", provesRole: null },
  ],
  workOrigin: "direct",
  sourceVersionRejected: false,
  hasFreshnessSignal: true,
};

/** Local commit succeeds, push fails — credit commit only (acceptance-cases failure checks). */
export const failedPushBundle: SyntheticAttributionBundle = {
  target: minsKyCommitTarget,
  taskFilerId: null,
  verifiedRequestRef: null,
  toolPairs: [],
  commitAttempts: [
    {
      attemptId: "attempt-local",
      fullSha: FULL_SHA_MINSKY,
      repository: REPO_MINSKY,
      localCommitSucceeded: true,
      pushSucceeded: false,
      workerId: "worker-push",
      commitOperationId: "op-local-commit",
    },
    {
      attemptId: "attempt-push-retry",
      fullSha: FULL_SHA_MINSKY,
      repository: REPO_MINSKY,
      localCommitSucceeded: false,
      pushSucceeded: false,
      workerId: "worker-push",
      commitOperationId: null,
    },
  ],
  workspaceLinks: [],
  workOrigin: null,
  sourceVersionRejected: false,
  hasFreshnessSignal: true,
};

/** Append conflict: rejected source version limits answer (acceptance-cases). */
export const appendConflictBundle: SyntheticAttributionBundle = {
  target: minsKyCommitTarget,
  taskFilerId: null,
  verifiedRequestRef: null,
  toolPairs: [
    {
      callId: "call-dup",
      conversationId: "conv-x",
      toolName: "session_commit",
      status: "withheld",
      operationSucceeded: null,
      workerId: null,
    },
  ],
  commitAttempts: [],
  workspaceLinks: [],
  workOrigin: null,
  sourceVersionRejected: true,
  hasFreshnessSignal: false,
};
