/**
 * One Cockpit owns the chats with a process per reply in a state folder (mt#7117). Only it opens,
 * feeds, stops, settles and removes them, so their files have one writer at a time.
 *
 * `<state dir>/drives/.owner-<k>` holds its pid and start time. An owner whose process is gone is
 * followed by the next number, which only one can create. A pid that went to another program has
 * another start time, so it does not count.
 */
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { log } from "@minsky/shared/logger";
import { createOnce, exists, namesIn, readIdentity } from "./claude-reply-files";
import { drivesRoot } from "./claude-reply-folder";
import { identityOf, isSameProcess } from "./claude-reply-process";

export const OTHER_OWNER =
  "Another Cockpit runs this chat. Use that one, or try again here once it has ended.";

const PREFIX = ".owner-";
/** The file that makes this process the owner, by folder. */
const owned = new Map<string, string>();
const claims = new Map<string, Promise<boolean>>();

const numbers = (root: string): number[] =>
  namesIn(root)
    .filter((name) => /^\.owner-\d+$/.test(name))
    .map((name) => Number(name.slice(PREFIX.length)));

export function ownsTrialChats(root: string = drivesRoot()): boolean {
  const path = owned.get(root);
  return path !== undefined && exists(path);
}

/** True when this process owns them, or does from now on. */
export function claimTrialChats(root: string = drivesRoot()): Promise<boolean> {
  if (ownsTrialChats(root)) return Promise.resolve(true);
  const running = claims.get(root);
  if (running) return running;
  const claim = takeOver(root).finally(() => claims.delete(root));
  claims.set(root, claim);
  return claim;
}

async function takeOver(root: string): Promise<boolean> {
  const own = await identityOf(process.pid);
  if (!own) throw new Error("ps does not list this process");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const last = Math.max(0, ...numbers(root));
  const owner = last > 0 ? readIdentity(join(root, `${PREFIX}${last}`)) : null;
  if (owner && (await isSameProcess(owner))) return false;

  const path = join(root, `${PREFIX}${last + 1}`);
  if (!createOnce(path, `${own.pid} ${own.startedAt}`)) return false;
  // Slow since the look above, and others came and went meanwhile: the highest number counts.
  const all = numbers(root);
  if (Math.max(...all) !== last + 1) {
    rmSync(path, { force: true });
    return false;
  }
  for (const n of all) if (n <= last) rmSync(join(root, `${PREFIX}${n}`), { force: true });
  owned.set(root, path);
  log.info(`[driven-session] this Cockpit owns the chats with a process per reply (${root})`);
  return true;
}
