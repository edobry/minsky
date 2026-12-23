/**
 * One check at a time in a state folder. The watcher and a check by hand share the work tree there:
 * a second one would swap the files under the tests of the first, and the first would then record
 * a verdict for files of another commit.
 */
import { linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    // intentional-swallow: no such process. That is the answer.
    return false;
  }
}

export const LOCK = "check.lock";

export interface Lock {
  release(): void;
}

/**
 * Takes the folder for this process, or says which process has it. A process that is gone holds
 * nothing: what it left behind is taken over.
 */
export function lockIn(
  folder: string,
  pid: number = process.pid,
  running: (pid: number) => boolean = isRunning
): Lock | { heldBy: number } {
  mkdirSync(folder, { recursive: true });
  const path = join(folder, LOCK);
  // Written beside it and linked: the lock is there with its holder's number in it or not at
  // all, never empty for a moment. A link fails when the name is taken, so two cannot both get it.
  const own = `${path}.${pid}`;
  writeFileSync(own, String(pid));
  try {
    // Twice: after a lock that was left behind is removed, the second try takes it.
    for (const _try of [1, 2]) {
      try {
        linkSync(own, path);
        return { release: () => rmSync(path, { force: true }) };
      } catch (error) {
        // The name is taken: whose it is decides what happens, just below. Anything else, such
        // as a folder that cannot be written, is for the caller.
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      let holder: number;
      try {
        holder = Number(String(readFileSync(path)).trim());
      } catch {
        // intentional-swallow: its holder let go between the two lines above. Try again.
        continue;
      }
      if (holder > 0 && running(holder)) return { heldBy: holder };
      rmSync(path, { force: true });
    }
    return { heldBy: Number.NaN };
  } finally {
    rmSync(own, { force: true });
  }
}
