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
const BARE_PR_NUMBER = /^[1-9]\d*$/;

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

  const bareNumber = parseBarePrNumber(lookup.identifier);
  if (bareNumber === null) {
    return unresolved("PR target resolution incomplete");
  }

  const repositories = uniqueRepositories(lookup.repositoryCandidates ?? []);
  if (repositories.length >= 2) {
    const provider = lookup.provider;
    if (!provider) {
      return unresolved("PR number matches multiple repositories without a provider");
    }
    const candidates: ScopedChangeTarget[] = [];
    for (const repository of repositories) {
      const parsed = splitOwnerRepo(repository);
      if (!parsed) {
        return unresolved("Repository candidate is not owner/repo");
      }
      const key = formatPrArtifactId(parsed.owner, parsed.repo, bareNumber, provider);
      candidates.push({
        projectId,
        provider: provider.toLowerCase(),
        repository: `${parsed.owner}/${parsed.repo}`.toLowerCase(),
        kind: "pr",
        revision: key,
      });
    }
    return ambiguous(candidates, "PR number matches multiple repositories");
  }

  return unresolved("Bare PR number is not a scoped identity");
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
    const prefix = id.toLowerCase();
    const matches = (context.commitCandidates ?? []).filter((c) =>
      c.fullSha.toLowerCase().startsWith(prefix)
    );
    if (matches.length > 1) {
      return ambiguous(
        matches.map((m) => ({
          projectId: context.projectId,
          provider: m.provider,
          repository: m.repository,
          kind: "commit" as ChangeArtifactKind,
          revision: m.fullSha.toLowerCase(),
        })),
        "Short SHA prefix matches multiple repositories"
      );
    }
    return unresolved("Short SHA prefix is not an exact revision");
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

function parseBarePrNumber(identifier: string): number | null {
  const trimmed = identifier.trim();
  if (!BARE_PR_NUMBER.test(trimmed)) {
    return null;
  }
  return Number(trimmed);
}

function uniqueRepositories(repositories: readonly RepositoryIdentity[]): RepositoryIdentity[] {
  const seen = new Set<string>();
  const unique: RepositoryIdentity[] = [];
  for (const repository of repositories) {
    const key = repository.toLowerCase();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    unique.push(repository);
  }
  return unique;
}

function splitOwnerRepo(repository: RepositoryIdentity): { owner: string; repo: string } | null {
  const parts = repository.split("/");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return null;
  }
  return { owner: parts[0], repo: parts[1] };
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
