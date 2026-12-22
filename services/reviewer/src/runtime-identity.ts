/**
 * What build this process is running, reported on `GET /health` (mt#5327).
 *
 * A hosting platform records which build it deployed. A reviewer run on an
 * operator's machine has no such record: it serves whatever code was on disk
 * when the process started, until it restarts itself onto newer code
 * (`staleness-exit.ts`). These fields are
 * what lets `deployment_wait-for-latest` answer "is my merged change live?" for
 * a `local` deploy target.
 */

import { hostname } from "node:os";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

export interface RuntimeIdentity {
  /**
   * Git HEAD of the checkout at process start. A container has no checkout and reports the
   * commit its image was built from (`MINSKY_BUILD_COMMIT`). Null when neither is known.
   */
  commit: string | null;
  /** ISO8601 time the process started. */
  startedAt: string;
  /** Hostname of the machine serving the request. */
  host: string;
}

const GIT_TIMEOUT_MS = 5_000;

/** Run `git rev-parse HEAD` in `cwd`. Returns null on any failure. */
export function readGitHead(cwd: string): string | null {
  try {
    const res = Bun.spawnSync(["git", "rev-parse", "HEAD"], {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
      timeout: GIT_TIMEOUT_MS,
    });
    if (res.exitCode !== 0) return null;
    const sha = res.stdout.toString().trim();
    return /^[0-9a-f]{40}$/.test(sha) ? sha : null;
  } catch {
    // intentional-swallow: no git binary or no checkout means "commit unknown", reported as null.
    return null;
  }
}

/** The commit a container image was built from, or null outside one. */
export function readBuildCommit(
  env: Record<string, string | undefined> = process.env
): string | null {
  const commit = env.MINSKY_BUILD_COMMIT ?? "";
  return /^[0-9a-f]{40}$/.test(commit) ? commit : null;
}

/**
 * Capture the identity once. HEAD is read at call time, so call this at
 * startup: a later checkout or pull must not change what is reported, since
 * the running code does not change with it.
 */
export function captureRuntimeIdentity(
  deps: {
    readHead?: (cwd: string) => string | null;
    buildCommit?: () => string | null;
    uptimeSeconds?: () => number;
    now?: () => number;
    host?: () => string;
    cwd?: string;
  } = {}
): RuntimeIdentity {
  const readHead = deps.readHead ?? readGitHead;
  const uptime = deps.uptimeSeconds ?? (() => process.uptime());
  const now = deps.now ?? (() => Date.now());
  const host = deps.host ?? hostname;
  const cwd = deps.cwd ?? dirname(fileURLToPath(import.meta.url));
  return {
    commit: readHead(cwd) ?? (deps.buildCommit ?? readBuildCommit)(),
    startedAt: new Date(now() - uptime() * 1000).toISOString(),
    host: host(),
  };
}
