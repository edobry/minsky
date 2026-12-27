#!/usr/bin/env bun
/**
 * Rebuild after a merge, in the background. Started by git's post-merge hook.
 *
 * The hook that pulls main stops git after some seconds, together with what git waits for.
 * So the build runs in a session of its own, and this returns at once. Its result goes
 * into a record (`packages/shared/src/last-build.ts`), its output into a log beside it.
 *
 * Merges come faster than builds, so one process builds at a time: when it is done and
 * the checkout has moved on, it builds again. A merge in the meantime starts nothing.
 */
import { spawn } from "child_process";
import { openSync } from "node:fs";
import { replaceBuildRecord } from "./lib/publish-build";
import {
  BUILD_LIMIT_MS,
  isBuilding,
  lastBuildLog,
  lastBuildPath,
  readLastBuild,
  type LastBuild,
} from "@minsky/shared/last-build";
import { withSyncFileLock } from "@minsky/shared/sync-file-lock";

/** Git runs its hooks in the top folder of the checkout. */
const ROOT = process.cwd();
const IN_BACKGROUND = "--in-background";

export interface BuildLoopDeps {
  root: string;
  pid: number;
  head: () => string;
  /** Returns why the build failed, or null. */
  build: () => string | null;
}

/** Build until the checkout stands still. Returns at once if another process does that. */
export function buildUntilCurrent({ root, pid, head, build }: BuildLoopDeps): void {
  const locked = <T>(action: () => T) =>
    withSyncFileLock(lastBuildPath(root), action, { label: "last-build" });
  const record = (last: LastBuild) => replaceBuildRecord(lastBuildPath(root), last);
  const start = (): LastBuild => {
    const last = { pid, commit: head(), startedAt: new Date().toISOString() };
    record(last);
    return last;
  };

  let current = locked(() => {
    const last = readLastBuild(root);
    return last && isBuilding(last) ? null : start();
  });
  while (current) {
    const building: LastBuild = current;
    const error = build();
    // Git moves the checkout before it runs its hook. So a merge that found this process
    // still building is seen here.
    current = locked(() => {
      if (head() !== building.commit) return start();
      record({
        ...building,
        finishedAt: new Date().toISOString(),
        ...(error ? { error } : {}),
      });
      return null;
    });
  }
}

if (import.meta.main) {
  if (process.argv.includes(IN_BACKGROUND)) {
    buildUntilCurrent({
      root: ROOT,
      pid: process.pid,
      head: () =>
        Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: ROOT, timeout: 10_000 })
          .stdout.toString()
          .trim(),
      // A process of its own, because the merge may have changed the build itself.
      build: () => {
        const result = Bun.spawnSync(["bun", "run", "build"], {
          cwd: ROOT,
          stdout: "inherit",
          stderr: "inherit",
          timeout: BUILD_LIMIT_MS,
        });
        if (result.success) return null;
        const reason = result.exitedDueToTimeout ? "it took too long; " : "";
        return `${reason}see ${lastBuildLog(ROOT)}`;
      },
    });
  } else {
    const log = openSync(lastBuildLog(ROOT), "w");
    spawn(process.execPath, [import.meta.path, IN_BACKGROUND], {
      cwd: ROOT,
      detached: true,
      stdio: ["ignore", log, log],
    }).unref();
    console.log(`Rebuilding in the background; output in ${lastBuildLog(ROOT)}`);
  }
}
