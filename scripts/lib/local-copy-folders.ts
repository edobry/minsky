/**
 * The dated folders, the proof that this tool made them, retention, the status
 * file and the one-run-at-a-time lock (mt#5827).
 */
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { removeTree } from "./local-copy-fs";

const TOOL = "minsky-local-copy";
const MARKER = ".local-copy.json";
const STATUS = "status.json";
const LOCK = ".lock";

const GOOD = /^daily-\d{4}-\d{2}-\d{2}$/;
const INCOMPLETE = /^incomplete-\d{4}-\d{2}-\d{2}-\d{6}$/;
const PATTERNS = {
  incomplete: INCOMPLETE,
  partial: /^\.partial-daily-/,
  replaced: /^\.replaced-daily-/,
};

/** The marker records the folder's inode, so a copied or hand-made folder never matches. */
export function writeMarker(folder: string, complete: boolean): void {
  const marker = { tool: TOOL, ino: lstatSync(folder).ino, complete };
  writeFileSync(join(folder, MARKER), `${JSON.stringify(marker)}\n`, { mode: 0o600 });
}

/** Null unless this tool can prove it made `folder`. */
export function ownMarker(folder: string): { complete: boolean } | null {
  try {
    const info = lstatSync(folder);
    if (!info.isDirectory() || info.uid !== process.getuid?.()) return null;
    const marker = JSON.parse(readFileSync(join(folder, MARKER), "utf8"));
    if (marker?.tool !== TOOL || marker.ino !== info.ino) return null;
    return { complete: marker.complete === true };
  } catch {
    // intentional-swallow: a folder that cannot prove its origin is never removed.
    return null;
  }
}

function owned(dest: string, pattern: RegExp): string[] {
  if (!existsSync(dest)) return [];
  return readdirSync(dest)
    .filter((name) => pattern.test(name) && ownMarker(join(dest, name)))
    .sort()
    .reverse();
}

export function goodCopies(dest: string): string[] {
  return owned(dest, GOOD).filter((name) => ownMarker(join(dest, name))?.complete);
}

/** The good copies beyond the newest `keep`. `current` counts as present and is never listed. */
export function expiredCopies(dest: string, keep: number, current: string): string[] {
  return [current, ...goodCopies(dest).filter((name) => name !== current)]
    .slice(keep)
    .filter((name) => name !== current);
}

export function removeOwned(dest: string, kind: keyof typeof PATTERNS, spare?: string): void {
  for (const name of owned(dest, PATTERNS[kind])) {
    if (name !== spare) removeTree(join(dest, name));
  }
}

export function removeCopies(dest: string, names: string[]): void {
  for (const name of names) {
    if (ownMarker(join(dest, name))) removeTree(join(dest, name));
  }
}

export interface Status {
  lastAttemptAt: string;
  lastResult: "running" | "good" | "incomplete" | "failed";
  lastGoodAt: string | null;
  lastGoodFolder: string | null;
  problems: string[];
  notes: string[];
  leftOut: string[];
}

export function readStatus(dest: string): Status | null {
  try {
    return JSON.parse(readFileSync(join(dest, STATUS), "utf8")) as Status;
  } catch {
    // intentional-swallow: a missing or unreadable status means no good copy is on record.
    return null;
  }
}

export function writeStatus(dest: string, status: Status): void {
  const temporary = join(dest, `${STATUS}.${process.pid}`);
  try {
    writeFileSync(temporary, `${JSON.stringify(status, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, join(dest, STATUS));
  } catch (error) {
    // A full disk: the old status stays, so no good copy is recorded that did not happen.
    removeTree(temporary);
    throw error;
  }
}

/** Why the last good copy is too old, or null when it is recent enough. */
export function staleness(dest: string, maxAgeHours: number, now: Date): string | null {
  const status = readStatus(dest);
  if (!status?.lastGoodAt) return "no good copy is on record";
  const hours = (now.getTime() - Date.parse(status.lastGoodAt)) / 3_600_000;
  if (!(hours <= maxAgeHours)) {
    return `the last good copy is ${Math.round(hours)} hours old (${status.lastGoodAt})`;
  }
  if (!status.lastGoodFolder) return "the status file names no good copy";
  if (!existsSync(join(dest, status.lastGoodFolder))) {
    return `the last good copy, ${status.lastGoodFolder}, is gone`;
  }
  return null;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    // intentional-swallow: no such process.
    return false;
  }
}

/** Returns a release function. Throws while another run holds the lock. */
export function lock(dest: string): () => void {
  const path = join(dest, LOCK);
  for (let attempt = 0; ; attempt++) {
    try {
      writeFileSync(path, String(process.pid), { flag: "wx", mode: 0o600 });
      return () => removeTree(path);
    } catch (error) {
      const holder = Number(readFileSync(path, "utf8"));
      if (attempt > 0 || (holder > 0 && alive(holder))) {
        throw new Error(`another run holds ${path} (process ${holder})`, { cause: error });
      }
      removeTree(path);
    }
  }
}
