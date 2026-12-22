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

/**
 * Bring in a finished build. A folder that already has the files of a build that started
 * later is left alone, because that one read newer sources.
 *
 * @param startedAt  When this build started, before it read its first source file
 * @returns The targets that were left alone
 */
export function publishBuild(root: string, startedAt: number, parts: BuildPart[]): string[] {
  const statePath = join(root, `${PREFIX}.json`);
  const skipped: string[] = [];
  withSyncFileLock(
    statePath,
    () => {
      const startTimes: Record<string, number> = existsSync(statePath)
        ? JSON.parse(String(readFileSync(statePath, "utf8")))
        : {};
      for (const { source, target } of parts) {
        if ((startTimes[target] ?? 0) > startedAt && existsSync(join(root, target))) {
          skipped.push(target);
          continue;
        }
        publishFolder(source, join(root, target));
        startTimes[target] = startedAt;
        writeFileSync(statePath, JSON.stringify(startTimes));
      }
    },
    LOCK
  );
  return skipped;
}
