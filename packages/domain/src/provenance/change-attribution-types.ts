/**
 * Change attribution — pure domain types for scoped targets and per-role support.
 *
 * @see mt#6544 — Separate verified change actions from workspace and transcript clues
 */

/** External provider instance (forge host, Notion workspace, etc.). */
export type ChangeProviderId = string;

/** Immutable repository key within a provider (normalized owner/repo). */
export type RepositoryIdentity = string;

/** Artifact kinds the change reader resolves. */
export const CHANGE_ARTIFACT_KINDS = ["commit", "pr", "file", "notion_page"] as const;
export type ChangeArtifactKind = (typeof CHANGE_ARTIFACT_KINDS)[number];

/**
 * Fully scoped change target. Bare PR numbers or SHA prefixes are never sufficient alone.
 */
export interface ScopedChangeTarget {
  readonly projectId: string;
  readonly provider: ChangeProviderId;
  readonly repository: RepositoryIdentity | null;
  readonly kind: ChangeArtifactKind;
  /** Full object id (40-char Git SHA), scoped PR key, file path+revision, or page id. */
  readonly revision: string;
}

export type TargetResolutionStatus = "resolved" | "ambiguous" | "unresolved";

export interface ChangeTargetResolution {
  readonly status: TargetResolutionStatus;
  readonly target: ScopedChangeTarget | null;
  readonly candidates: readonly ScopedChangeTarget[];
  readonly reason: string | null;
}

/** How strongly evidence supports a single role attribution. */
export const ROLE_SUPPORT_LEVELS = ["observed", "inferred", "disputed", "unknown"] as const;
export type RoleSupportLevel = (typeof ROLE_SUPPORT_LEVELS)[number];

export type ChangeContributorRole =
  | "committed_by"
  | "edited_by"
  | "filed_by"
  | "merged_by"
  | "reviewed_by"
  | "requested_by";

/** Work origin relative to an initiating request. */
export const WORK_ORIGIN_KINDS = ["direct", "derived", "discovered"] as const;
export type WorkOriginKind = (typeof WORK_ORIGIN_KINDS)[number];

export interface RoleSupportRecord {
  readonly role: ChangeContributorRole;
  readonly level: RoleSupportLevel;
  readonly workerId: string | null;
  readonly reason: string | null;
  readonly eventTime: string | null;
  readonly observationTime: string | null;
  readonly permittedReference: string | null;
  readonly coverageNote: string | null;
}

export interface ChangeAttributionAnswer {
  readonly target: ScopedChangeTarget;
  readonly roles: readonly RoleSupportRecord[];
  readonly workOrigin: WorkOriginKind | null;
  readonly interpretationVersion: string;
}
