/**
 * Version evidence for the Conductor's Claude reading route (mt#5632).
 *
 * The cockpit page now re-reads the reading while it is visible, and every read
 * needs the installed Claude Code version. Running `claude --version` on each
 * read would turn a page left open into a periodic subprocess launcher, so a
 * successful version is reused for as long as the executable that produced it
 * is unchanged.
 *
 * The cache key is the executable's identity (resolved path plus a file stamp),
 * looked up on every read. When the path cannot be resolved or the stamp cannot
 * be read there is no evidence the remembered version still applies, so the
 * answer is `null` ("version unknown") and nothing is served from memory. A
 * failed version read is never remembered. Account and source validation are
 * unaffected: only the version string is reused.
 */
import { statSync } from "fs";

export interface CachedVersionDeps {
  /** Absolute path of the `claude` executable on the daemon's PATH, or null. */
  locate: () => string | null;
  /** A string that changes whenever the file at `path` is replaced, or null. */
  identify: (path: string) => string | null;
  /** The uncached read (`claude --version`). */
  readVersion: () => Promise<string | null>;
}

export function createCachedVersionReader(deps: CachedVersionDeps): () => Promise<string | null> {
  let remembered: { key: string; version: string } | null = null;
  return async () => {
    const path = deps.locate();
    const stamp = path === null ? null : deps.identify(path);
    if (path === null || stamp === null) return null;
    const key = `${path}\u0000${stamp}`;
    if (remembered?.key === key) return remembered.version;
    const version = await deps.readVersion();
    remembered = version === null ? null : { key, version };
    return version;
  };
}

export function claudeExecutableStamp(path: string): string | null {
  try {
    const stat = statSync(path);
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`;
  } catch {
    // intentional-swallow: an unreadable executable is "no evidence", reported as unknown
    return null;
  }
}

export function locateClaudeExecutable(): string | null {
  return Bun.which("claude");
}
