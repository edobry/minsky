const INVALID_KEY = "Expected a scoped PR identifier in the form host/owner/repo#number";

/** Canonical PR provenance key. GitHub's owner and repository names are case insensitive. */
export function formatPrArtifactId(
  owner: string,
  repo: string,
  prNumber: number,
  host = "github.com"
): string {
  if (
    !/^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/i.test(host) ||
    !/^[a-z0-9_-]+$/i.test(owner) ||
    !/^[a-z0-9._-]+$/i.test(repo) ||
    repo === "." ||
    repo === ".." ||
    !Number.isSafeInteger(prNumber) ||
    prNumber < 1
  ) {
    throw new Error(INVALID_KEY);
  }
  return `${host}/${owner}/${repo}#${prNumber}`.toLowerCase();
}

/** Parse the backend's base PR URL, never the fork's remote or a default repository. */
export function prArtifactIdFromUrl(url: string | undefined, number: number | string): string {
  // Match the original path. URL normalization would hide dot-segment traversal.
  const parts = url?.match(/^https:\/\/([^/]+)\/([^/]+)\/([^/]+)\/pull\/([1-9]\d*)\/?$/i);
  if (!parts?.[1] || !parts[2] || !parts[3] || parts[4] !== String(number)) {
    throw new Error("Expected a base pull request URL matching the PR number");
  }
  return formatPrArtifactId(parts[2], parts[3], Number(parts[4]), parts[1]);
}

/** Never assign a legacy bare number to a repository by guessing. */
export function requireScopedPrArtifactId(id: string): string {
  const parts = id.match(/^([^/]+)\/([^/]+)\/([^#]+)#([1-9]\d*)$/);
  if (
    !parts?.[1] ||
    !parts[2] ||
    !parts[3] ||
    formatPrArtifactId(parts[2], parts[3], Number(parts[4]), parts[1]) !== id
  ) {
    throw new Error(INVALID_KEY);
  }
  return id;
}
