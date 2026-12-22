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

export const lastBuildPath = (repoRoot: string): string => join(repoRoot, "dist.new.last.json");
export const lastBuildLog = (repoRoot: string): string => join(repoRoot, "dist.new.log");

export function readLastBuild(repoRoot: string): LastBuild | null {
  try {
    return JSON.parse(readFileSync(lastBuildPath(repoRoot), "utf8")) as LastBuild;
  } catch {
    // intentional-swallow: no build has run after a merge in this checkout.
    return null;
  }
}

export function isBuilding(
  build: LastBuild,
  liveness: (pid: number) => ProcessLiveness = processLiveness
): boolean {
  return !build.finishedAt && liveness(build.pid) !== "dead";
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
