/**
 * Resolve a change lookup input to a scoped target or an explicit ambiguity.
 *
 * @see mt#6544
 */

import { formatPrArtifactId, requireScopedPrArtifactId } from "./pr-artifact-id";
import type {
  ChangeArtifactKind,
  ChangeProviderId,
  ChangeTargetResolution,
  RepositoryIdentity,
  ScopedChangeTarget,
} from "./change-attribution-types";

export type ChangeTargetLookupKind = "pr" | "commit";

export interface ChangeTargetLookup {
  readonly projectId: string;
  readonly kind: ChangeTargetLookupKind;
  /**
   * When kind is "pr": either a scoped key (host/owner/repo#n) or ambiguous inputs
   * (bare number, host+number without repo) supplied alongside `repositoryCandidates`.
   */
  readonly identifier: string;
  readonly provider?: ChangeProviderId;
  readonly repository?: RepositoryIdentity;
  /** Repositories that may host the same PR number or short SHA prefix. */
  readonly repositoryCandidates?: readonly RepositoryIdentity[];
}

export interface CommitCandidate {
  readonly provider: ChangeProviderId;
  readonly repository: RepositoryIdentity;
  readonly fullSha: string;
}

export interface TargetResolutionContext {
  readonly projectId: string;
  readonly commitCandidates?: readonly CommitCandidate[];
}

const FULL_SHA = /^[0-9a-f]{40}$/i;
const SHORT_SHA = /^[0-9a-f]{7,39}$/i;

/** Never treat a legacy bare PR number as proof of repository identity. */
export function resolveChangeTarget(
  lookup: ChangeTargetLookup,
  context: TargetResolutionContext
): ChangeTargetResolution {
  if (lookup.kind === "pr") {
    return resolvePullRequestTarget(lookup, context.projectId);
  }
  return resolveCommitTarget(lookup, context);
}

function resolvePullRequestTarget(
  lookup: ChangeTargetLookup,
  projectId: string
): ChangeTargetResolution {
  const scoped = tryParseScopedPrKey(lookup.identifier);
  if (scoped) {
    try {
      requireScopedPrArtifactId(scoped.key);
    } catch {
      return unresolved("Identifier failed scoped PR validation");
    }
    const target: ScopedChangeTarget = {
      projectId,
      provider: scoped.host,
      repository: `${scoped.owner}/${scoped.repo}`,
      kind: "pr",
      revision: scoped.key,
    };
    return { status: "resolved", target, candidates: [target], reason: null };
  }

  // Skeleton: multi-repo disambiguation not implemented yet (tests expect this path).
  void lookup;
  void projectId;
  return unresolved("PR target resolution incomplete");
}

function resolveCommitTarget(
  lookup: ChangeTargetLookup,
  context: TargetResolutionContext
): ChangeTargetResolution {
  const id = lookup.identifier.trim();
  if (FULL_SHA.test(id)) {
    const pool = context.commitCandidates ?? [];
    const matches = pool.filter((c) => c.fullSha.toLowerCase() === id.toLowerCase());
    const [soleMatch] = matches;
    if (matches.length === 1 && soleMatch) {
      const target: ScopedChangeTarget = {
        projectId: context.projectId,
        provider: soleMatch.provider,
        repository: soleMatch.repository,
        kind: "commit",
        revision: soleMatch.fullSha.toLowerCase(),
      };
      return { status: "resolved", target, candidates: [target], reason: null };
    }
    if (matches.length > 1) {
      return ambiguous(
        matches.map((m) => ({
          projectId: context.projectId,
          provider: m.provider,
          repository: m.repository,
          kind: "commit" as ChangeArtifactKind,
          revision: m.fullSha.toLowerCase(),
        })),
        "Full SHA matches multiple repositories"
      );
    }
    if (lookup.repository && lookup.provider) {
      const target: ScopedChangeTarget = {
        projectId: context.projectId,
        provider: lookup.provider,
        repository: lookup.repository,
        kind: "commit",
        revision: id.toLowerCase(),
      };
      return { status: "resolved", target, candidates: [target], reason: null };
    }
    return unresolved("No repository binding for commit");
  }

  if (SHORT_SHA.test(id)) {
    void id;
    return unresolved("Short SHA prefix resolution incomplete");
  }

  return unresolved("Unrecognized commit identifier");
}

function tryParseScopedPrKey(
  identifier: string
): { host: string; owner: string; repo: string; key: string } | null {
  const parts = identifier.match(/^([^/]+)\/([^/]+)\/([^#]+)#([1-9]\d*)$/);
  if (!parts?.[1] || !parts[2] || !parts[3] || !parts[4]) {
    return null;
  }
  const key = formatPrArtifactId(parts[2], parts[3], Number(parts[4]), parts[1]);
  return {
    host: parts[1].toLowerCase(),
    owner: parts[2].toLowerCase(),
    repo: parts[3].toLowerCase(),
    key,
  };
}

function unresolved(reason: string): ChangeTargetResolution {
  return { status: "unresolved", target: null, candidates: [], reason };
}

function ambiguous(
  candidates: readonly ScopedChangeTarget[],
  reason: string
): ChangeTargetResolution {
  return { status: "ambiguous", target: null, candidates, reason };
}
