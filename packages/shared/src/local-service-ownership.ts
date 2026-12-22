/**
 * Who runs the Reviewer and the package lifecycle on this Mac: the tray app (`native`) or
 * the local cluster (`external`). The tray, Cockpit and the commands that move the Reviewer
 * all go by this one record.
 */

import { constants } from "node:fs";
import { chmod, mkdir, open, rename, rm, writeFile } from "node:fs/promises";
import { isAbsolute } from "node:path";

export type Owner = "native" | "external";
export interface Ownership {
  reviewer: Owner;
  packageLifecycle: Owner;
}
export type ReadOwnership = (path: string) => Promise<string | null>;
type Env = Record<string, string | undefined>;

/**
 * Where each Reviewer answers on 127.0.0.1. The ports differ because Docker holds the
 * cluster's port all the time, also while the Reviewer still runs on the Mac.
 */
export const REVIEWER_PORTS: Record<Owner, number> = { native: 3000, external: 51284 };

const NATIVE: Ownership = { reviewer: "native", packageLifecycle: "native" };
const PRIVATE_FILE = 0o600;

const isOwner = (value: unknown): value is Owner => value === "native" || value === "external";

// Match Ownership::read in cockpit-tray/src-tauri/src/supervisor/registry.rs.
// Only absence selects the default. Refuse links and never wait for a FIFO writer.
const readRecord: ReadOwnership = async (path) => {
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  ).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!file) return null;
  try {
    if (!(await file.stat()).isFile()) throw new Error("Expected a regular ownership record");
    return await file.readFile("utf8");
  } finally {
    await file.close();
  }
};

/** Undefined when the state folder is not an absolute path. */
function recordPath(env: Env): string | undefined {
  // Match Rust PathBuf::join. Leave '..' for the OS to resolve after following
  // any directory symlinks. Lexical normalization can select a different owner.
  const dir = env.MINSKY_STATE_DIR || (env.HOME ? `${env.HOME}/.local/state/minsky` : "");
  return isAbsolute(dir) ? `${dir}/local-service-ownership.json` : undefined;
}

function parse(raw: string): Ownership | "invalid" {
  const record: unknown = JSON.parse(raw);
  // JSON.parse collapses duplicate fields and accepts 1.0 and 1e0. The tray's
  // three-field record allows no colons inside keys or values and requires u8.
  if (
    typeof record === "object" &&
    record !== null &&
    Object.keys(record).length === 3 &&
    "version" in record &&
    record.version === 1 &&
    "packageLifecycle" in record &&
    isOwner(record.packageLifecycle) &&
    "reviewer" in record &&
    isOwner(record.reviewer) &&
    raw.split(":").length === 4 &&
    /:\s*1\s*[,}]/.test(raw)
  )
    return { reviewer: record.reviewer, packageLifecycle: record.packageLifecycle };
  return "invalid";
}

export async function localServiceOwnership(
  env: Env,
  read: ReadOwnership = readRecord
): Promise<Ownership | "invalid"> {
  const path = recordPath(env);
  if (!path) return "invalid";
  try {
    const raw = await read(path);
    return raw === null ? NATIVE : parse(raw);
  } catch {
    // intentional-swallow: a record that cannot be read selects nobody, and callers report that.
    return "invalid";
  }
}

/** The tray reads this selection at startup. Change it only with both owners offline. */
export async function reviewerOwner(env: Env, read?: ReadOwnership): Promise<Owner | "invalid"> {
  const ownership = await localServiceOwnership(env, read);
  return ownership === "invalid" ? ownership : ownership.reviewer;
}

export const ownershipRecord = (ownership: Ownership): string =>
  `${JSON.stringify({ version: 1, ...ownership })}\n`;

/** Hands the Reviewer over and keeps the other field. Readers see the old or the new record. */
export async function writeReviewerOwner(env: Env, reviewer: Owner): Promise<void> {
  const path = recordPath(env);
  const current = await localServiceOwnership(env);
  if (!path || current === "invalid")
    throw new Error("Repair local-service-ownership.json first. It cannot be read.");
  const next = `${path}.${process.pid}.tmp`;
  await mkdir(path.slice(0, path.lastIndexOf("/")), { recursive: true });
  try {
    await writeFile(next, ownershipRecord({ ...current, reviewer }), {
      mode: PRIVATE_FILE,
      flag: "wx",
    });
    await chmod(next, PRIVATE_FILE);
    await rename(next, path);
  } finally {
    await rm(next, { force: true });
  }
}
