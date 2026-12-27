import { Database } from "bun:sqlite";
import { closeSync, constants, fstatSync, lstatSync, openSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// The host records its own PID, which can die while a child is still writing.
// Keep the lock in the actual writer. SQLite releases it even after SIGKILL.
export function holdOpsLock(job: "sampler" | "calibration" | "claude-refresh" | "notices") {
  const dir = join(homedir(), ".local/state/minsky/conductor");
  const parent = lstatSync(dir);
  const uid = process.getuid?.();
  if (!parent.isDirectory() || parent.uid !== uid || parent.mode & 0o077)
    throw new Error("unsafe-directory");
  const file = join(dir, `${job}-lock.sqlite`);
  const fd = openSync(
    file,
    constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    0o600
  );
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== uid || stat.mode & 0o077)
      throw new Error("unsafe-lock");
  } finally {
    // Closing any descriptor on this inode can release POSIX record locks.
    // Finish validation before SQLite acquires the writer lock.
    closeSync(fd);
  }
  const db = new Database(file, { readwrite: true, create: false });
  db.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE");
  process.once("exit", () => db.close(false));
}
