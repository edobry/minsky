/**
 * Version evidence for the Conductor's Claude reading route (mt#5632).
 *
 * The cockpit page now re-reads the reading while it is visible, and every read
 * needs the installed Claude Code version. Running `claude --version` on each
 * read would turn a page left open into a periodic subprocess launcher, so a
 * successful command result is reused for as long as the executable that
 * produced it is unchanged. A version from private records is checked anew.
 *
 * The cache key is the executable's identity (resolved path plus a file stamp),
 * looked up on every read. When the path cannot be resolved or the stamp cannot
 * be read there is no evidence the remembered version still applies, so the
 * answer is `null` ("version unknown") and nothing is served from memory. A
 * failed version read is never remembered. Overlapping reads of the same
 * executable share its probe. Each request still verifies the account and
 * reads the source independently.
 */
import { statSync, type Stats } from "fs";
import { ClaudeVersionProbeError } from "@minsky/domain/capacity/provider-assessment";

export interface CachedVersionDeps {
  /** Absolute path of the `claude` executable on the daemon's PATH, or null. */
  locate: () => string | null;
  /** A string that changes whenever the file at `path` is replaced, or null. */
  identify: (path: string) => string | null;
  /** Read fresh private evidence. A missing or withdrawn record requires a probe. */
  readVerified?: () => string | null;
  /** Only results of the bounded command enter the in-memory cache. */
  readVersion: () => Promise<string | null>;
}

export function createCachedVersionReader(deps: CachedVersionDeps): () => Promise<string | null> {
  const executableKey = () => {
    const path = deps.locate();
    if (path === null) return null;
    const stamp = deps.identify(path);
    return stamp === null ? null : `${path}\u0000${stamp}`;
  };

  let cached: { key: string; result: Promise<string | null> } | undefined;
  return async () => {
    const key = executableKey();
    if (key === null) {
      cached = undefined;
      return null;
    }
    if (cached?.key === key) return cached.result;
    cached = undefined;

    const verified = deps.readVerified?.() ?? null;
    if (verified !== null) {
      if (executableKey() !== key) throw new ClaudeVersionProbeError("version-interrupted");
      return verified;
    }

    const result: Promise<string | null> = deps
      .readVersion()
      .then((version) => {
        // The executable can change during a probe, even without another caller.
        if (cached?.result !== result || executableKey() !== key) {
          throw new ClaudeVersionProbeError("version-interrupted");
        }
        if (version === null) cached = undefined;
        return version;
      })
      .catch((error: unknown) => {
        // A superseded probe must never discard a newer result.
        if (cached?.result === result) cached = undefined;
        throw error;
      });
    cached = { key, result };
    return result;
  };
}

type ExecutableIdentity = Pick<Stats, "dev" | "ino" | "size" | "mtimeMs" | "ctimeMs">;

export function claudeExecutableStamp(
  path: string,
  identify: (path: string) => ExecutableIdentity = statSync
): string | null {
  try {
    const stat = identify(path);
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
  } catch {
    // intentional-swallow: an unreadable executable is "no evidence", reported as unknown
    return null;
  }
}

export function locateClaudeExecutable(): string | null {
  return Bun.which("claude");
}
