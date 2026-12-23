import { Database } from "bun:sqlite";
import { closeSync, constants, fstatSync, lstatSync, openSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";

// A second open/close in this process could release SQLite's POSIX locks.
// Retain the connection through drain and exit. The OS releases its lock even on SIGKILL.
const held = new Map<string, Database>();

export function checkStateFile(path: string): void {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.nlink !== 1 || stat.mode & 0o002) {
      throw new Error("Unsafe ops state file");
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

/**
 * Requires a dedicated local POSIX directory shared only by trusted writers
 * (including the volume's fsGroup). Stop legacy writers before opting in.
 * Never remove or replace the owner file, even after a crash.
 */
export function acquireLoopOwner(statePath: string): boolean {
  const directory = dirname(statePath);
  const parent = lstatSync(directory);
  if (!parent.isDirectory() || parent.mode & 0o002) throw new Error("Unsafe ops state directory");
  const file = join(realpathSync(directory), `${basename(statePath)}.owner.sqlite`);
  if (held.has(file)) return false;
  const fd = openSync(
    file,
    constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    0o660
  );
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.mode & 0o002) {
      throw new Error("Unsafe ops owner file");
    }
  } finally {
    closeSync(fd);
  }

  const db = new Database(file, { readwrite: true, create: false });
  try {
    db.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE");
    checkStateFile(statePath);
    checkStateFile(`${statePath}.${process.pid}.tmp`);
  } catch (error) {
    db.close(false);
    throw error;
  }
  held.set(file, db);
  return true;
}
