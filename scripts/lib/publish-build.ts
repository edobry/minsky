/**
 * Bring a finished build into the folders that Minsky serves and reads, without a moment
 * in which something is missing (mt#5890, mt#5975).
 *
 * A build writes into a staging folder of its own, so one that fails or is stopped never
 * touches the files in use. When it is complete, `publishBuild` brings it in: nothing is
 * deleted first, each file is written beside its target and renamed into place, and a
 * file that names others changes only after those are there.
 */
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { processLiveness } from "@minsky/shared/conversation-pid-map";
import { withSyncFileLock } from "@minsky/shared/sync-file-lock";

/**
 * Files that name others. They are written after all the rest, in this order.
 *
 * The migrations' snapshot for empty databases names an entry of their list, so it follows
 * the list. Its schema goes before its meta: a reader between the two then fails on an
 * object that exists already, and does not silently miss a table.
 */
const WRITTEN_LAST = [
  /(^|\/)meta\/_journal\.json$/,
  /(^|\/)bootstrap\/full-schema\.sql$/,
  /(^|\/)bootstrap\/meta\.json$/,
  /(^|\/)index\.html$/,
  /^\.build-stamp$/,
];

/**
 * The page's scripts and styles have a hash in their name. A browser tab that was opened
 * before a build still asks for the old ones, so they stay for a day after the last build
 * that had them.
 */
const PAGE_ASSET = /(^|\/)assets\//;
export const OLD_ASSETS_KEPT_MS = 24 * 60 * 60_000;

/** All names begin like this, for .gitignore. */
const PREFIX = "dist.new";
/**
 * Bringing in a build takes under a second, and longer on a busy machine. A lock that is
 * older than a minute was left by a process that was stopped.
 */
const LOCK = { label: "build", staleMs: 60_000, retryDelayMs: 50, retries: 1_500 };

/** What changes a folder that is in use. Tests look at the folder after each call. */
export interface PublishDeps {
  rename: (from: string, to: string) => void;
  remove: (path: string) => void;
  now: () => number;
}
const realDeps: PublishDeps = { rename: renameSync, remove: rmSync, now: Date.now };

function listFiles(folder: string): string[] {
  if (!existsSync(folder)) return [];
  return readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(folder, join(entry.parentPath, entry.name)).split(sep).join("/"));
}

const rank = (file: string) => WRITTEN_LAST.findIndex((pattern) => pattern.test(file));

/** Make `target` hold the files of `source`, as described at the top of this file. */
export function publishFolder(source: string, target: string, deps: PublishDeps = realDeps): void {
  const now = deps.now();
  const files = listFiles(source).sort((a, b) => rank(a) - rank(b));
  for (const file of files) {
    const from = join(source, file);
    const to = join(target, file);
    if (existsSync(to) && readFileSync(from).equals(readFileSync(to))) {
      // The time says when a build last had the file. The tray reads it off index.html.
      utimesSync(to, now / 1000, now / 1000);
      continue;
    }
    mkdirSync(dirname(to), { recursive: true });
    const staged = `${to}.${process.pid}.new`;
    copyFileSync(from, staged);
    utimesSync(staged, now / 1000, now / 1000);
    deps.rename(staged, to);
  }
  const wanted = new Set(files);
  for (const file of listFiles(target)) {
    if (wanted.has(file)) continue;
    const path = join(target, file);
    if (PAGE_ASSET.test(file) && now - statSync(path).mtimeMs < OLD_ASSETS_KEPT_MS) continue;
    deps.remove(path);
  }
}

/** A folder for this build. Leftovers of builds that were stopped are removed. */
export function createStagingFolder(root: string): string {
  for (const name of readdirSync(root)) {
    const pid = name.match(/^dist\.new-(\d+)$/)?.[1];
    if (pid && processLiveness(Number(pid)) === "dead")
      rmSync(join(root, name), { recursive: true, force: true });
  }
  const folder = join(root, `${PREFIX}-${process.pid}`);
  rmSync(folder, { recursive: true, force: true });
  mkdirSync(folder);
  return folder;
}

/** One folder of a finished build, and the folder it is for, relative to the root. */
export interface BuildPart {
  source: string;
  target: string;
}

/** Both build records have a single writer under their respective locks. */
export function replaceBuildRecord(
  path: string,
  record: object,
  rename: PublishDeps["rename"] = renameSync
): void {
  const staged = `${path}.${process.pid}.new`;
  try {
    writeFileSync(staged, JSON.stringify(record));
    rename(staged, path);
  } finally {
    rmSync(staged, { force: true });
  }
}

interface PublicationDeps {
  rename?: PublishDeps["rename"];
  now?: PublishDeps["now"];
  publish?: typeof publishFolder;
}

// A damaged record loses the start times of ALL targets, including those this build
// does not write. Keep the recovery time across subsequent single-target publications.
const RECOVERED_AT = "$recoveredAt";
export const PAGE_FOLDER = "src/cockpit/web/dist";
const pendingKey = (target: string) => `$pending:${target}`;
const completedKey = (target: string) => `$completed:${target}`;
const TARGETS = ["dist", PAGE_FOLDER];
const STATE_KEYS = new Set([
  ...TARGETS,
  ...TARGETS.map(pendingKey),
  ...TARGETS.map(completedKey),
  RECOVERED_AT,
]);

function readStartTimes(path: string, deps: PublicationDeps): Record<string, number> {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  try {
    const times = JSON.parse(raw);
    if (
      times !== null &&
      typeof times === "object" &&
      !Array.isArray(times) &&
      Object.keys(times).length > 0 &&
      Object.keys(times).every((key) => STATE_KEYS.has(key)) &&
      TARGETS.every((target) => {
        const pending = times[pendingKey(target)];
        const completed = times[completedKey(target)];
        if (pending === undefined) return completed === undefined;
        return target in times && (completed === undefined || completed <= pending);
      }) &&
      Object.values(times).every(
        (time) => typeof time === "number" && Number.isSafeInteger(time) && time >= 0
      )
    )
      return times;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    // A truncated file needs the same recovery as a record with invalid timestamps.
  }
  const recoveredAt = (deps.now ?? Date.now)();
  const repaired: Record<string, number> = { [RECOVERED_AT]: recoveredAt };
  // The previous publisher only skips strictly later timestamps. Include writers
  // started in the same millisecond, even for targets outside this call.
  for (const target of TARGETS) repaired[target] = recoveredAt + 1;
  replaceBuildRecord(path, repaired, deps.rename);
  throw new Error(`Invalid build state at ${path}. Preserved existing files, start a new build.`);
}

function hasEntryPoints(target: string, folder: string): boolean {
  const entries = target === PAGE_FOLDER ? ["index.html"] : ["minsky.js", "cockpit-web/index.html"];
  return entries.every((entry) =>
    statSync(join(folder, entry), { throwIfNoEntry: false })?.isFile()
  );
}

/**
 * Legacy writers update only the bare key, after copying. An older one may restore
 * a missing directory. Keep the pending fence in that case. A strictly newer stamp
 * supersedes the reservation only when the target also has its entry points.
 * Equal stamps are ambiguous and must stay pending.
 */
function reconcileLegacy(
  root: string,
  path: string,
  times: Record<string, number>,
  deps: PublicationDeps
): void {
  let changed = false;
  for (const target of TARGETS) {
    const pending = pendingKey(target);
    const reserved = times[pending];
    const stamp = times[target];
    if (reserved === undefined || stamp === undefined || stamp === reserved) continue;
    const prior = completedKey(target);
    const present = hasEntryPoints(target, join(root, target));
    if (stamp > reserved && present) {
      delete times[pending];
      delete times[prior];
    } else {
      if (present) times[prior] = stamp;
      times[target] = Math.max(stamp, reserved);
      times[pending] = times[target];
    }
    changed = true;
  }
  if (changed) replaceBuildRecord(path, times, deps.rename);
}

/**
 * Bring in a finished build. A folder that already has the files of a build that started
 * later is left alone, because that one read newer sources.
 *
 * @param startedAt  When this build started, before it read its first source file
 * @returns The targets that were left alone
 */
export function publishBuild(
  root: string,
  startedAt: number,
  parts: BuildPart[],
  deps: PublicationDeps = {}
): string[] {
  const statePath = join(root, `${PREFIX}.json`);
  const skipped: string[] = [];
  withSyncFileLock(
    statePath,
    () => {
      const startTimes = readStartTimes(statePath, deps);
      reconcileLegacy(root, statePath, startTimes, deps);
      // Both callers treat a skip as success. Recovery needs a fresh build instead.
      if ((startTimes[RECOVERED_AT] ?? -1) >= startedAt) {
        throw new Error("Build predates publication state recovery, start a new build.");
      }
      const interrupted: string[] = [];
      for (const { source, target } of parts) {
        const folder = join(root, target);
        const pending = pendingKey(target);
        const prior = completedKey(target);
        const fence = startTimes[target] ?? 0;
        if (fence > startedAt) {
          // Entry points prove only that there is something to preserve. They can
          // be from a previous build, so only the completion record permits a skip.
          const present = hasEntryPoints(target, folder);
          if (pending in startTimes && (present || prior in startTimes)) {
            interrupted.push(target);
            continue;
          }
          if (present) {
            skipped.push(target);
            continue;
          }
        }

        // A publisher loaded before the checkout changed checks only the bare target.
        // Keep the prior completion separately while reserving that key. A first
        // publication has no prior completion, even on retry.
        if (!(pending in startTimes) && target in startTimes) startTimes[prior] = fence;
        startTimes[target] = Math.max(fence, startedAt);
        startTimes[pending] = startTimes[target];
        replaceBuildRecord(statePath, startTimes, deps.rename);
        (deps.publish ?? publishFolder)(source, folder);
        startTimes[target] = startedAt;
        delete startTimes[pending];
        delete startTimes[prior];
        replaceBuildRecord(statePath, startTimes, deps.rename);
      }
      if (interrupted.length) {
        throw new Error(
          `Interrupted newer publication of ${interrupted.join(", ")}, start a new build.`
        );
      }
    },
    LOCK
  );
  return skipped;
}
