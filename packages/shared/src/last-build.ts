/**
 * What became of the build that git's post-merge hook starts in the background
 * (`scripts/build-after-merge.ts`, mt#5975).
 *
 * Nobody watches that build, and when it fails Minsky goes on with the previous one. So
 * it leaves a record, which the pull hook and the Cockpit's health answer read.
 *
 * Node stdlib only: a hook imports this.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { processLiveness, type ProcessLiveness } from "./conversation-pid-map";

export interface LastBuild {
  /** The process that builds. */
  pid: number;
  /** The commit it builds. */
  commit: string;
  startedAt: string;
  /** Absent while the build runs, and for ever if it was stopped. */
  finishedAt?: string;
  /** Why it failed. */
  error?: string;
}

/**
 * When a build is given up. The slowest one measured took 22 s, on a machine with a load
 * of 75. Without a limit, one that hangs would keep every later build from starting.
 */
export const BUILD_LIMIT_MS = 15 * 60_000;
/** For writing the record after a build was given up. */
const RECORD_MARGIN_MS = 60_000;

export const lastBuildPath = (repoRoot: string): string => join(repoRoot, "dist.new.last.json");
export const lastBuildLog = (repoRoot: string): string => join(repoRoot, "dist.new.log");

export function readLastBuild(repoRoot: string): LastBuild | null {
  try {
    const build = JSON.parse(readFileSync(lastBuildPath(repoRoot), "utf8"));
    if (
      !Number.isSafeInteger(build?.pid) ||
      build.pid <= 0 ||
      typeof build.commit !== "string" ||
      typeof build.startedAt !== "string" ||
      !Number.isFinite(Date.parse(build.startedAt)) ||
      (build.finishedAt !== undefined && typeof build.finishedAt !== "string") ||
      (build.error !== undefined && typeof build.error !== "string")
    )
      return null;
    return build;
  } catch {
    // intentional-swallow: no build has run after a merge in this checkout.
    return null;
  }
}

export function isBuilding(
  build: LastBuild,
  liveness: (pid: number) => ProcessLiveness = processLiveness
): boolean {
  // After a restart of the machine, the id can belong to another process. So the time counts too.
  const age = Date.now() - Date.parse(build.startedAt);
  if (build.finishedAt || age > BUILD_LIMIT_MS + RECORD_MARGIN_MS) return false;
  return liveness(build.pid) !== "dead";
}

/** What went wrong with the last build, or null if it succeeded, still runs, or never ran. */
export function lastBuildProblem(
  repoRoot: string,
  liveness?: (pid: number) => ProcessLiveness
): string | null {
  const build = readLastBuild(repoRoot);
  if (!build || isBuilding(build, liveness)) return null;
  const of = `the build of ${build.commit.slice(0, 9)}, started ${build.startedAt},`;
  if (!build.finishedAt) return `${of} was stopped before it was done`;
  return build.error ? `${of} failed: ${build.error}` : null;
}

/** Public health must never interpolate record fields, even from older checkouts. */
export function publicBuildProblem(repoRoot: string): string | null {
  const build = readLastBuild(repoRoot);
  if (!build || isBuilding(build)) return null;
  if (!build.finishedAt) return "The last build was interrupted.";
  return build.error ? "The last build failed." : null;
}
