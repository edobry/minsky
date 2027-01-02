/**
 * Steps on files that happen fully or not at all (mt#7117). What a chat
 * keeps on disk is built from these: see ./claude-reply-folder.ts.
 */
import {
  closeSync,
  fsyncSync,
  linkSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { log } from "@minsky/shared/logger";
import { getLoggableErrorSummary } from "@minsky/domain/schemas/error";

export function codeOf(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | null)?.code;
}

/** True when `step` worked, false when another caller was first (or the file is gone). */
export function won(step: () => void): boolean {
  try {
    step();
    return true;
  } catch (err) {
    const code = codeOf(err);
    if (code === "EEXIST" || code === "ENOENT" || code === "ENOTEMPTY") return false;
    throw err;
  }
}

export function readJson<T>(path: string): T | null {
  let text: string;
  try {
    text = readFileSync(path, "utf8") as string;
  } catch (err) {
    if (codeOf(err) === "ENOENT") return null;
    throw err;
  }
  try {
    return JSON.parse(text) as T;
  } catch (err) {
    log.error(`[driven-session] damaged file put aside: ${path}: ${getLoggableErrorSummary(err)}`);
    won(() => renameSync(path, `${path}.damaged`));
    return null;
  }
}

/** On the disk, not only handed over, so that a power cut cannot leave an empty file under its name. */
function writeDraft(path: string, content: string): string {
  const draft = `${path}.${randomUUID()}.tmp`;
  const fd = openSync(draft, "wx", 0o600);
  try {
    writeFileSync(fd, content);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  return draft;
}

/** Replace `path` in one step, so a reader sees the old or the new content. */
export function writeWhole(path: string, content: string): void {
  renameSync(writeDraft(path, content), path);
}

/** Create `path` with this content unless it exists. */
export function createOnce(path: string, content: string): boolean {
  const draft = writeDraft(path, content);
  try {
    return won(() => linkSync(draft, path));
  } finally {
    rmSync(draft, { force: true });
  }
}

/** Who a process is, as "<pid> <start time>". Null without the file. */
export function readIdentity(path: string): { pid: number; startedAt: string } | null {
  let text: string;
  try {
    text = readFileSync(path, "utf8") as string;
  } catch (err) {
    if (codeOf(err) === "ENOENT") return null;
    throw err;
  }
  const [pid = "0", ...rest] = text.trim().split(/\s+/);
  return { pid: Number(pid), startedAt: rest.join(" ") };
}

export function exists(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false }) !== undefined;
}

export function namesIn(dir: string): string[] {
  return exists(dir) ? (readdirSync(dir) as string[]) : [];
}
