/**
 * Which host an `origin` address names (mt#6362).
 *
 * `owner/name` read from another host's address is a different repository on
 * GitHub, so a check must not ask GitHub about it. That only holds when the
 * address says which host it is: an SSH host alias, a local path or a `file://`
 * address does not, and is `unknown`.
 */

export type OriginHost = "github" | "elsewhere" | "unknown";

const URL_ADDRESS = /^([a-z][a-z0-9+.-]*):\/\/(?:[^/]*@)?(\[[^\]]*\]|[^/:]*)/i;
/** `[user@]host:path`, which is always SSH. */
const SCP_ADDRESS = /^(?:[^@/]+@)?([^/:]+):/;
const GITHUB_HOST = /(?:^|\.)github\.com$/i;
/**
 * An SSH host can be a name from the reader's own SSH configuration. A name is
 * taken as a real one only when it is an IP address or ends in a top-level
 * domain, which `github-work` and `github.com-work` do not.
 */
const REAL_SSH_HOST = /^\[.*\]$|^\d{1,3}(?:\.\d{1,3}){3}$|\.(?:[a-z]{2,}|xn--[a-z0-9-]+)$/i;

export function originHost(origin: string): OriginHost {
  const url = URL_ADDRESS.exec(origin);
  const scheme = url?.[1]?.toLowerCase();
  if (scheme === "file") return "unknown";
  const host = url ? url[2] : SCP_ADDRESS.exec(origin)?.[1];
  if (!host) return "unknown";
  if (GITHUB_HOST.test(host)) return "github";
  const overSsh = !scheme || scheme.includes("ssh");
  return overSsh && !REAL_SSH_HOST.test(host) ? "unknown" : "elsewhere";
}

/** Is this `origin` address known to be on GitHub? */
export function isGitHubOrigin(origin: string): boolean {
  return originHost(origin) === "github";
}

/**
 * Is the project at `workspacePath` known to be hosted somewhere other than
 * GitHub? No `origin`, an unreadable one, or one whose host cannot be known is
 * not: the recorded slug is then all there is to ask about.
 */
export function isHostedElsewhere(
  readOriginUrl: (workspacePath: string) => string | null,
  workspacePath: string
): boolean {
  let origin: string | null;
  try {
    origin = readOriginUrl(workspacePath);
  } catch {
    // intentional-swallow: an unreadable origin is the same as none, as in the identity check.
    return false;
  }
  return !!origin && originHost(origin) === "elsewhere";
}
