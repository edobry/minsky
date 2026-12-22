/**
 * Long work on a whole directory tree: deleting it, or installing into it (mt#5905).
 *
 * One MCP server does this for every conversation on the machine, so it must not hold the event
 * loop. That means other calls run meanwhile. The two rules here keep that safe: a directory that
 * is being deleted is no longer found under its name, and jobs on one directory never overlap.
 */
import { existsSync } from "node:fs";
import { rename } from "node:fs/promises";

/** Marks a directory that is being deleted, or that an interrupted delete left behind. */
export const DELETING_SUFFIX = ".deleting";

/** Where `directory` is moved while its contents are deleted. */
export function deletingPath(directory: string): string {
  return `${directory}${DELETING_SUFFIX}`;
}

/** True when `directory`, or what an interrupted delete left of it, is on disk. */
export function directoryRemains(
  directory: string,
  exists: (path: string) => boolean = existsSync
): boolean {
  return exists(directory) || exists(deletingPath(directory));
}

export interface RemoveDirectoryFs {
  rename: (from: string, to: string) => Promise<void>;
  /** Delete a tree. Not an error when it is absent. */
  removeTree: (path: string) => Promise<void>;
}

/**
 * Its own process, not `fs.rm`: the server restarts whenever its code changes, and gives running
 * calls 30 seconds. On a busy machine a workspace takes longer. This process outlives the server
 * and finishes; `fs.rm` would stop half way and leave gigabytes behind.
 */
async function removeTree(path: string): Promise<void> {
  const child = Bun.spawn(["rm", "-rf", "--", path], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
  });
  const [stderr, exitCode] = await Promise.all([new Response(child.stderr).text(), child.exited]);
  if (exitCode !== 0) throw new Error(`rm failed (exit code ${exitCode}): ${stderr.trim()}`);
}

/**
 * Delete a directory tree and resolve once it is gone. Not an error when it is absent.
 *
 * The directory is renamed first, which is instant, so nobody can mistake a half-deleted tree for
 * a real one. If a delete is cut short all the same, the next call for the same path finishes it.
 */
export function removeDirectory(
  directory: string,
  fs: RemoveDirectoryFs = { rename, removeTree }
): Promise<void> {
  if (directory.endsWith(DELETING_SUFFIX)) {
    // The remains themselves, found by a cleanup: already out of the way.
    return runInDirectoryOrder(directory.slice(0, -DELETING_SUFFIX.length), () =>
      fs.removeTree(directory)
    );
  }
  return runInDirectoryOrder(directory, async () => {
    const doomed = deletingPath(directory);
    // Remains of an interrupted delete would make the rename fail.
    await fs.removeTree(doomed);
    try {
      await fs.rename(directory, doomed);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    await fs.removeTree(doomed);
  });
}

interface DirectoryJob {
  directory: string;
  ended: Promise<unknown>;
}

const jobs = new Set<DirectoryJob>();

function overlap(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/**
 * Run `job` after every earlier job in this process on the same directory, or on one inside or
 * around it, has ended. Jobs on other directories run at the same time. A job must not wait for
 * another job on its own directory: that one waits for it.
 */
export function runInDirectoryOrder<T>(directory: string, job: () => Promise<T>): Promise<T> {
  const earlier = [...jobs].filter((other) => overlap(other.directory, directory));
  const result = Promise.all(earlier.map(({ ended }) => ended)).then(job);
  const entry: DirectoryJob = {
    directory,
    // Never rejects: a failed job is its own caller's business, not the next job's.
    ended: result.then(
      () => jobs.delete(entry),
      () => jobs.delete(entry)
    ),
  };
  jobs.add(entry);
  return result;
}
