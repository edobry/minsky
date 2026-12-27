/** The whole way of one commit: fetch it, put its files and packages in place, check it. */
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { TypeChecker } from "../merge-combination/checks";
import { cleanEnvironment, startPrograms, type Programs } from "./environment";
import { LOCK, lockIn } from "./lock";
import { checkPush, type PartTime, type PushCheckInput, type PushCheckResult } from "./run";
import { checkOut, ensurePackages, fetchCommit, gitWith, readTree } from "./tree";

export const REPOSITORY = "https://github.com/edobry/minsky.git";

/** Where the copy of the repository, the work tree, the facts and the records are kept. */
export function defaultState(own: Record<string, string | undefined> = process.env): string {
  const base = own.XDG_STATE_HOME ?? join(own.HOME ?? homedir(), ".local/state");
  return join(base, "minsky/push-check");
}

export interface Settings {
  state: string;
  processes: number;
  types: TypeChecker;
  /** How much the programs give way to other work, as for `nice`. 0: not at all. */
  niceness: number;
}

/** The programs of a check: a clean environment, an empty home folder, and given way to others. */
export function programsFor({ state, niceness }: Pick<Settings, "state" | "niceness">): Programs {
  const home = join(state, "home");
  mkdirSync(home, { recursive: true });
  const prefix = niceness > 0 ? ["nice", "-n", String(niceness)] : [];
  return startPrograms(cleanEnvironment(home), prefix);
}

export interface CommitCheck extends PushCheckResult {
  head: string;
  /**
   * Nothing was checked, because another check has the state folder. That says nothing about the
   * commit: ask again later.
   */
  busy?: true;
  base?: string;
  mergeBase?: string;
  committedAt?: string;
}

async function timed<T>(parts: PartTime[], part: string, work: () => Promise<T>): Promise<T> {
  const startedAt = performance.now();
  try {
    return await work();
  } finally {
    const ms = performance.now() - startedAt;
    parts.push({ part, ms, busyMs: ms, programs: 1 });
  }
}

const EMPTY = {
  everything: [],
  tests: [],
  reached: 0,
  always: 0,
  bySteps: [],
  atLoad: 0,
  lint: 0,
  format: 0,
  filesRead: 0,
};

function noResult(head: string, parts: PartTime[], error: unknown): CommitCheck {
  const problem = error instanceof Error ? error.message : String(error);
  return { head, verdict: "no-result", failures: [], notes: [], problem, parts, selection: EMPTY };
}

/** How one check differs from the usual one. */
export type Options = Pick<PushCheckInput, "firstOnly" | "firstStep" | "onEvent">;

export interface Source {
  /** The repository that has the commit. */
  url?: string;
  baseBranch?: string;
  /**
   * The commit to compare with, when it is not where the push left the base branch. For a commit
   * that is merged already this is the one before it.
   */
  against?: string;
}

/**
 * Checks commit `head` against the base branch of its repository. Never rejects: what goes wrong is
 * a check without a result.
 *
 * One at a time for a state folder: the work tree there is shared. While another check has it,
 * the answer is `busy`.
 */
export async function checkCommit(
  settings: Settings,
  programs: Programs,
  head: string,
  source: Source = {},
  options: Options = {}
): Promise<CommitCheck> {
  let lock: ReturnType<typeof lockIn>;
  try {
    lock = lockIn(settings.state);
  } catch (error) {
    // A state folder that cannot be written, for example.
    return noResult(head, [], error);
  }
  if ("heldBy" in lock) {
    const problem =
      `process ${lock.heldBy} is checking a commit in ${settings.state}. ` +
      "Wait for it, or give this check a folder of its own with --state. " +
      `If that process is not a check, the file ${LOCK} there is left from before a restart of ` +
      "the machine: delete it.";
    return { ...noResult(head, [], new Error(problem)), busy: true };
  }
  try {
    return await checkWithLock(settings, programs, head, source, options);
  } finally {
    lock.release();
  }
}

async function checkWithLock(
  settings: Settings,
  programs: Programs,
  head: string,
  { url = REPOSITORY, baseBranch = "main", against }: Source,
  options: Options
): Promise<CommitCheck> {
  const { state } = settings;
  const startedAt = performance.now();
  const parts: PartTime[] = [];
  const git = gitWith(programs.exec);
  const [mirror, root] = [join(state, "mirror.git"), join(state, "tree")];
  const baseFolder = join(state, "base");
  programs.atMost(settings.processes);
  try {
    // A check that was stopped while it looked at the base has left that folder behind.
    if (existsSync(baseFolder)) {
      rmSync(baseFolder, { recursive: true, force: true });
      await git(mirror, "worktree", "prune");
    }
    const fetched = await timed(parts, "fetch", async () => {
      const found = await fetchCommit(git, mirror, url, head, baseBranch);
      if (against === undefined) return found;
      return { ...found, mergeBase: (await git(mirror, "rev-parse", against)).trim() };
    });
    const tree = await timed(parts, "files", async () => {
      await checkOut(git, mirror, root, head);
      return readTree(git, root, fetched.mergeBase);
    });
    const packages = await timed(parts, "packages", () =>
      ensurePackages(programs.exec, root, tree.files)
    );
    if (packages.problem !== undefined) throw new Error(packages.problem);
    const result = await checkPush({
      ...options,
      ...{ root, tree, programs, mergeBase: fetched.mergeBase, baseFolder, startedAt },
      processes: settings.processes,
      types: settings.types,
      cachePath: join(state, "facts.json"),
      installed: packages.findings,
    });
    return { ...result, ...fetched, head, parts: [...parts, ...result.parts] };
  } catch (error) {
    return noResult(head, parts, error);
  }
}

/** Checks the files in `root` as they are, with their own packages, against `base`. */
export async function checkHere(
  settings: Settings,
  programs: Programs,
  root: string,
  base: string,
  options: Options = {}
): Promise<CommitCheck> {
  const startedAt = performance.now();
  const parts: PartTime[] = [];
  const git = gitWith(programs.exec);
  programs.atMost(settings.processes);
  let head = "the files here";
  try {
    head = (await git(root, "rev-parse", "HEAD")).trim();
    const mergeBase = (await git(root, "merge-base", base, "HEAD")).trim();
    const tree = await timed(parts, "files", () => readTree(git, root, mergeBase));
    const result = await checkPush({
      ...options,
      ...{ root, tree, programs, mergeBase, startedAt },
      processes: settings.processes,
      types: settings.types,
      cachePath: join(settings.state, "facts.json"),
      baseFolder: join(settings.state, `base-${process.pid}`),
    });
    return { ...result, head, mergeBase, parts: [...parts, ...result.parts] };
  } catch (error) {
    return noResult(head, parts, error);
  }
}
