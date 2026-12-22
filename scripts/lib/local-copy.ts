/**
 * One run of the local copy (mt#5827): what it would do, and doing it.
 *
 * A copy is built as `.partial-daily-DATE-PID` and renamed to `daily-DATE` only
 * when everything in it was saved. Anything less is renamed `incomplete-…`, and
 * no good copy is removed.
 */
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { DELETING_SUFFIX } from "@minsky/domain/utils/directory-jobs";
import { dumpDatabase, type DatabaseTarget } from "./local-copy-database";
import * as folders from "./local-copy-folders";
import { cloneTree, cpCopier, removeTree, scanTree, type Copier } from "./local-copy-fs";
import { LEFT_OUT, REPOSITORIES, SOURCES, WORKSPACES_DIR, type Source } from "./local-copy-sources";
import {
  captureWorkspace,
  describeWork,
  hasWork,
  inspectWorkspace,
  linkedWorktrees,
  type CaptureHooks,
} from "./local-copy-workspace";

const WORKSPACE_CONCURRENCY = 4;

export interface Options {
  home: string;
  dest: string;
  keep: number;
  database?: DatabaseTarget;
  sources?: readonly Source[];
  repositories?: readonly Source[];
  copy?: Copier;
  now?: Date;
  hooks?: CaptureHooks;
  log?: (line: string) => void;
}

export interface Result {
  status: folders.Status;
  folder: string | null;
}

const message = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

function localDate(now: Date): string {
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

function inside(child: string, parent: string): boolean {
  return resolve(child) === resolve(parent) || resolve(child).startsWith(resolve(parent) + sep);
}

function validate(options: Options): void {
  if (!Number.isInteger(options.keep) || options.keep < 1) {
    throw new Error("the number of days to keep must be a whole number, 1 or more");
  }
  const listed = [...(options.sources ?? SOURCES), ...(options.repositories ?? REPOSITORIES)];
  const taken = [...listed.map((s) => s.path), WORKSPACES_DIR];
  for (const path of taken) {
    if (inside(options.dest, join(options.home, path))) {
      throw new Error(`the destination is inside ${path}, which the copy takes`);
    }
  }
}

/** Copy-on-write only works within one volume; elsewhere `cp -c` would copy every byte. */
function requireSameVolume(source: string, dest: string): void {
  let existing = resolve(dest);
  while (!existsSync(existing)) existing = dirname(existing);
  if (statSync(source).dev !== statSync(existing).dev) {
    throw new Error("is on another volume than the destination, so it cannot be copy-on-write");
  }
}

function present(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
}

async function inParallel<T>(items: T[], work: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  await Promise.all(
    Array.from({ length: WORKSPACE_CONCURRENCY }, async () => {
      for (let item = queue.shift(); item !== undefined; item = queue.shift()) await work(item);
    })
  );
}

function workspaceEntries(home: string): { name: string; path: string; repository: boolean }[] {
  const root = join(home, WORKSPACES_DIR);
  return readdirSync(root)
    .sort()
    .map((name) => {
      const path = join(root, name);
      return { name, path, repository: existsSync(join(path, ".git")) };
    });
}

/** A delete renames a workspace to `<id>.deleting` before it removes it. */
const beingDeleted = (name: string): boolean => name.endsWith(DELETING_SUFFIX);
const deletingNote = (name: string): string => `workspace ${name} is being deleted, left out`;

interface Checkout {
  path: string;
  /** Where it goes under `repositories/` in the copy. */
  name: string;
}

/** The listed checkouts that exist, each followed by its linked worktrees. */
async function checkouts(
  options: Options,
  problems: string[],
  notes: string[]
): Promise<Checkout[]> {
  const found: Checkout[] = [];
  for (const source of options.repositories ?? REPOSITORIES) {
    const path = join(options.home, source.path);
    if (!present(path)) {
      (source.required ? problems : notes).push(`~/${source.path} is missing`);
      continue;
    }
    found.push({ path, name: source.path });
    try {
      (await linkedWorktrees(path)).forEach((worktree, i) =>
        found.push({ path: worktree, name: `${source.path}.worktree-${i + 1}` })
      );
    } catch (error) {
      problems.push(`worktrees of ~/${source.path}: ${message(error)}`);
    }
  }
  return found;
}

async function describeCheckout(label: string, path: string): Promise<string | null> {
  try {
    const state = await inspectWorkspace(path);
    return hasWork(state) ? `  ${label}: ${describeWork(state)}` : null;
  } catch (error) {
    return `  ${label}: git failed, would be copied whole (${message(error)})`;
  }
}

/** Save one git checkout to `target`. True when it had work to save. */
async function saveCheckout(
  options: Options,
  path: string,
  target: string,
  notes: string[]
): Promise<boolean> {
  const copy = options.copy ?? cpCopier;
  requireSameVolume(path, options.dest);
  try {
    return (await captureWorkspace(path, target, copy, options.hooks)) !== null;
  } catch (error) {
    if (message(error).startsWith("changed during")) throw error;
    // A repository git cannot read is still saved, as plain files.
    removeTree(target);
    await cloneTree(path, `${target}.whole`, copy);
    notes.push(`${path} copied whole, git failed: ${message(error)}`);
    return true;
  }
}

async function planWorkspaces(options: Options): Promise<string[]> {
  let entries: ReturnType<typeof workspaceEntries>;
  try {
    entries = workspaceEntries(options.home);
  } catch (error) {
    return [`Workspaces: cannot be read (${message(error)})`];
  }
  const work: string[] = [];
  const deleting = entries.filter((entry) => beingDeleted(entry.name));
  const kept = entries.filter((entry) => !beingDeleted(entry.name));
  let repositories = 0;
  await inParallel(kept, async (entry) => {
    if (!entry.repository) return;
    repositories++;
    const line = await describeCheckout(entry.name, entry.path);
    if (line) work.push(line);
  });
  return [
    `Workspaces: ${repositories} repositories, ${work.length} with something to save; ` +
      `${kept.length - repositories} other entries copied whole.`,
    ...deleting.map((entry) => `  ${deletingNote(entry.name)}`),
    ...work.sort(),
  ];
}

async function planCheckouts(options: Options): Promise<string[]> {
  const missing: string[] = [];
  const found = await checkouts(options, missing, missing);
  const output = ["Checkouts and their worktrees:", ...missing.map((line) => `  ${line}`)];
  for (const { path, name } of found) {
    output.push((await describeCheckout(name, path)) ?? `  ${name}: nothing to save`);
  }
  return output;
}

/** The dry run. Reads only. */
export async function plan(options: Options): Promise<string[]> {
  validate(options);
  const log: string[] = [];
  const date = localDate(options.now ?? new Date());
  log.push(`Would write ${join(options.dest, `daily-${date}`)}`, "", "Folders:");
  for (const source of options.sources ?? SOURCES) {
    const path = join(options.home, source.path);
    if (!present(path)) {
      log.push(`  ~/${source.path}: MISSING${source.required ? " (required)" : ""}`);
    } else if (lstatSync(path).isDirectory()) {
      const scan = scanTree(path);
      const skipped = scan.skipped.length ? `, ${scan.skipped.length} folders left out` : "";
      log.push(`  ~/${source.path}: ${scan.files} files${skipped}`);
    } else {
      log.push(`  ~/${source.path}: 1 file`);
    }
  }

  log.push(
    "",
    ...(await planCheckouts(options)),
    "",
    ...(await planWorkspaces(options)),
    "",
    `Database: ${options.database ? `dump of container ${options.database.container}` : "not dumped"}`,
    "",
    `Would remove after a good copy (keeping ${options.keep}):`
  );
  const expired = folders.expiredCopies(options.dest, options.keep, `daily-${date}`);
  log.push(...(expired.length ? expired.map((name) => `  ${name}`) : ["  nothing"]));
  log.push("", "Left out:", ...LEFT_OUT.map((item) => `  ${item}`));
  return log;
}

async function fill(
  options: Options,
  folder: string,
  problems: string[],
  notes: string[]
): Promise<void> {
  const copy = options.copy ?? cpCopier;
  const log = options.log ?? (() => {});
  for (const source of options.sources ?? SOURCES) {
    const path = join(options.home, source.path);
    try {
      if (!present(path)) {
        (source.required ? problems : notes).push(`~/${source.path} is missing`);
        continue;
      }
      requireSameVolume(path, options.dest);
      await cloneTree(path, join(folder, "folders", source.path), copy);
      log(`copied ~/${source.path}`);
    } catch (error) {
      problems.push(`~/${source.path}: ${message(error)}`);
    }
  }

  for (const { path, name } of await checkouts(options, problems, notes)) {
    try {
      await saveCheckout(options, path, join(folder, "repositories", name), notes);
      log(`saved ~/${name}`);
    } catch (error) {
      problems.push(`${path}: ${message(error)}`);
    }
  }

  let saved = 0;
  try {
    const root = join(options.home, WORKSPACES_DIR);
    const listedFrom = statSync(root).ino;
    // A folder removed and made again is another one: what was listed is gone.
    const rootStillThere = (): boolean =>
      statSync(root, { throwIfNoEntry: false })?.ino === listedFrom;
    const entries = workspaceEntries(options.home);
    requireSameVolume(root, options.dest);
    await inParallel(entries, async (entry) => {
      const target = join(folder, "workspaces", entry.name);
      if (beingDeleted(entry.name)) {
        notes.push(deletingNote(entry.name));
        return;
      }
      try {
        if (!entry.repository) {
          await cloneTree(entry.path, target, copy);
          return;
        }
        if (await saveCheckout(options, entry.path, target, notes)) saved++;
      } catch (error) {
        // Deleted since it was listed: there is nothing left to save. Only while the
        // folder holding it is there: if that is gone, nothing says it was on purpose.
        if (!present(entry.path) && rootStillThere()) {
          removeTree(target);
          removeTree(`${target}.whole`);
          notes.push(`workspace ${entry.name} was deleted during the run, left out`);
          return;
        }
        problems.push(`workspace ${entry.name}: ${message(error)}`);
      }
    });
    if (!rootStillThere()) {
      problems.push(`the workspaces folder ${root} disappeared during the run`);
    }
    log(`${entries.length} workspace entries read, ${saved} had work to save`);
  } catch (error) {
    problems.push(`workspaces: ${message(error)}`);
  }

  if (options.database) {
    try {
      mkdirSync(join(folder, "database"), { mode: 0o700 });
      await dumpDatabase(options.database, join(folder, "database", "dump.pgc.gpg"));
      log("database dumped and encrypted");
    } catch (error) {
      problems.push(message(error));
    }
  }
}

const RESTORE = `How to restore from this copy

folders/<path>                    the same path under your home folder. Copy it back with cp -c -R.
workspaces/<id>/info.json         where the workspace was and what was saved from it.
workspaces/<id>/commits.bundle    commits main on GitHub did not have: clone the repository
                                  from GitHub, then: git fetch <bundle> 'refs/saved/*:refs/saved/*'
                                  (bundleNeeds in info.json names the commits of main it builds on)
workspaces/<id>/changes.patch     uncommitted changes: check out the head in info.json,
                                  then: git apply <patch>
workspaces/<id>/staged.patch      what was staged, if anything.
workspaces/<id>/untracked/        new files, at their paths in the repository.
repositories/<path>/              the same files for a checkout under your home folder;
                                  <path>.worktree-N is one of its linked worktrees.
database/dump.pgc.gpg             gpg --decrypt, then pg_restore.
`;

/** Rename `partial` to `final`. An earlier copy of the same day survives any failure. */
function swapIn(partial: string, final: string, aside: string): void {
  if (!present(final)) return renameSync(partial, final);
  if (!folders.ownMarker(final)) throw new Error(`${final} exists and this tool did not make it`);
  renameSync(final, aside);
  try {
    renameSync(partial, final);
  } catch (error) {
    try {
      renameSync(aside, final);
    } catch {
      // Both renames failed. Say where today's earlier good copy is now.
      throw new Error(`could not install ${final}; the earlier copy of today is at ${aside}`, {
        cause: error,
      });
    }
    throw error;
  }
}

export async function run(options: Options): Promise<Result> {
  validate(options);
  const now = options.now ?? new Date();
  const name = `daily-${localDate(now)}`;
  mkdirSync(options.dest, { recursive: true, mode: 0o700 });
  const release = folders.lock(options.dest);
  try {
    const previous = folders.readStatus(options.dest);
    const status: folders.Status = {
      lastAttemptAt: now.toISOString(),
      lastResult: "running",
      lastGoodAt: previous?.lastGoodAt ?? null,
      lastGoodFolder: previous?.lastGoodFolder ?? null,
      problems: [],
      notes: [],
      leftOut: [...LEFT_OUT],
    };
    folders.removeOwned(options.dest, "partial");
    folders.writeStatus(options.dest, status);

    const partial = join(options.dest, `.partial-${name}-${process.pid}`);
    let folder: string | null = null;
    try {
      mkdirSync(partial, { mode: 0o700 });
      folders.writeMarker(partial, false);
      await fill(options, partial, status.problems, status.notes);
      writeFileSync(join(partial, "RESTORE.txt"), RESTORE, { mode: 0o600 });
      if (status.problems.length === 0) {
        const final = join(options.dest, name);
        folders.writeMarker(partial, true);
        swapIn(partial, final, join(options.dest, `.replaced-${name}-${process.pid}`));
        folder = final;
        status.lastResult = "good";
        status.lastGoodAt = now.toISOString();
        status.lastGoodFolder = name;
      } else {
        status.lastResult = "incomplete";
      }
    } catch (error) {
      status.lastResult = "failed";
      status.problems.push(message(error));
    }

    if (status.lastResult !== "good" && present(partial)) {
      const time = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
      const incomplete = `incomplete-${localDate(now)}-${time}`;
      try {
        renameSync(partial, join(options.dest, incomplete));
        folder = join(options.dest, incomplete);
        folders.removeOwned(options.dest, "incomplete", incomplete);
      } catch (error) {
        status.problems.push(`could not set the partial copy aside: ${message(error)}`);
      }
    }
    folders.writeStatus(options.dest, status);
    if (status.lastResult === "good") {
      folders.removeCopies(options.dest, folders.expiredCopies(options.dest, options.keep, name));
      folders.removeOwned(options.dest, "incomplete");
      folders.removeOwned(options.dest, "replaced");
    }
    return { status, folder };
  } finally {
    release();
  }
}
