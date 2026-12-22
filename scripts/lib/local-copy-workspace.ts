/**
 * Saves what exists nowhere else in one git workspace (mt#5827): uncommitted and
 * untracked changes, and commits that main on GitHub does not contain. The
 * workspace itself is never written to.
 *
 * Another branch's remote-tracking ref proves nothing (mt#6033): it stays after
 * the branch is deleted on GitHub, which merging and deleting a workspace do.
 * Main only moves forward, so what it held at the last fetch is still there.
 */
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { safeTruncate } from "@minsky/shared/safe-truncate";
import { cloneTree, removeTree, type Copier } from "./local-copy-fs";
import { SKIPPED_DIR_NAMES } from "./local-copy-sources";

const GIT_TIMEOUT_MS = 5 * 60_000;
const SETTLE_ATTEMPTS = 3;
const NOTES_DIR = ".minsky/sessions";

export async function git(dir: string, args: string[], stdin?: string): Promise<string> {
  // A caller's GIT_DIR or GIT_INDEX_FILE (hooks set them) would redirect every command.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))
  );
  const child = Bun.spawn(
    [
      "git",
      ...["-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false"],
      ...["-c", "diff.noprefix=false", "-c", "diff.mnemonicPrefix=false"],
      "-C",
      dir,
      ...args,
    ],
    {
      env: { ...env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
      stdin: new TextEncoder().encode(stdin ?? ""),
      stdout: "pipe",
      stderr: "pipe",
      timeout: GIT_TIMEOUT_MS,
    }
  );
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0)
    throw new Error(`git ${args[0]} exited ${code}: ${safeTruncate(stderr.trim(), 300, "head")}`);
  return stdout;
}

const lines = (text: string): string[] => text.split("\n").filter(Boolean);

export interface WorkState {
  head: string | null;
  /** Saved name and commit of every local branch, tag, stash and in-progress operation. */
  tips: { name: string; sha: string }[];
  inMain: string[];
  tracked: string[];
  staged: boolean;
  untracked: string[];
  unpushed: number;
  notes: boolean;
  fingerprint: string;
}

/** Where git keeps `name`. In a linked worktree `.git` is a file, not the folder. */
async function gitPath(dir: string, name: string): Promise<string> {
  return (await git(dir, ["rev-parse", "--path-format=absolute", "--git-path", name])).trim();
}

/** The linked worktrees of a checkout whose folders still exist, itself not included. */
export async function linkedWorktrees(dir: string): Promise<string[]> {
  const listed = lines(await git(dir, ["worktree", "list", "--porcelain"]))
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length));
  // The first entry is the checkout git calls the main one.
  return listed.slice(1).filter((path) => existsSync(path));
}

export async function inspectWorkspace(dir: string): Promise<WorkState> {
  const refs = lines(await git(dir, ["for-each-ref", "--format=%(objectname) %(refname)"])).map(
    (line) => ({ sha: line.slice(0, line.indexOf(" ")), name: line.slice(line.indexOf(" ") + 1) })
  );
  // `--default` is not needed: an unborn HEAD prints nothing with `-q`.
  const head = await git(dir, ["rev-parse", "-q", "--verify", "HEAD"]).then(
    (out) => out.trim(),
    () => null
  );
  // git exits 1 when there is no remote at all. Then every commit counts as local only,
  // and any other git failure surfaces in the commands that follow.
  const urls = await git(dir, ["config", "--get-regexp", "^remote\\..*\\.url$"]).catch(() => "");
  const remotes = lines(urls)
    .filter((line) => /github\.com[:/]/.test(line))
    .map((line) => line.slice("remote.".length, line.indexOf(".url ")));
  // `HEAD` is the remote's default branch, for a checkout whose main has another name.
  const mainRefs = new Set(
    remotes.flatMap((r) => [`refs/remotes/${r}/main`, `refs/remotes/${r}/HEAD`])
  );
  const mainShas = [...new Set(refs.filter((ref) => mainRefs.has(ref.name)).map((ref) => ref.sha))];
  // A stale remote-tracking ref can name an object since pruned from a borrowed
  // object store. It excludes nothing, and git refuses the whole command over it.
  const found = mainShas.length
    ? lines(await git(dir, ["cat-file", "--batch-check"], `${mainShas.join("\n")}\n`))
    : [];
  const inMain = found.filter((l) => !l.endsWith(" missing")).map((l) => l.slice(0, 40));

  const tips = refs
    .filter((ref) => ref.name.startsWith("refs/heads/") || ref.name.startsWith("refs/tags/"))
    .map((ref) => ({ name: ref.name.slice("refs/".length), sha: ref.sha }));
  if (head) tips.push({ name: "head", sha: head });
  if (refs.some((ref) => ref.name === "refs/stash")) {
    lines(await git(dir, ["log", "-g", "--format=%H", "refs/stash"])).forEach((sha, i) =>
      tips.push({ name: `stash/${i}`, sha })
    );
  }
  for (const name of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REBASE_HEAD"]) {
    const file = await gitPath(dir, name);
    if (!existsSync(file)) continue;
    lines(readFileSync(file, "utf8")).forEach((sha, i) =>
      tips.push({ name: `operation/${name}-${i}`, sha: sha.slice(0, 40) })
    );
  }

  const status = (
    await git(dir, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"])
  )
    .split("\0")
    .filter(Boolean);
  const tracked = status.filter((s) => !s.startsWith("??")).map((s) => s.slice(3));
  const staged = status.some((s) => !s.startsWith("??") && !s.startsWith(" "));
  const untracked = status
    .filter((s) => s.startsWith("??"))
    .map((s) => s.slice(3))
    .filter((path) => !path.split("/").some((part) => SKIPPED_DIR_NAMES.has(part)));

  const revisions = [...tips.map((t) => t.sha), ...inMain.map((sha) => `^${sha}`)];
  const unpushed = tips.length
    ? Number(await git(dir, ["rev-list", "--count", "--stdin"], `${revisions.join("\n")}\n`))
    : 0;

  const stamps = [...tracked, ...untracked].map((path) => {
    try {
      const info = lstatSync(join(dir, path));
      return `${path}:${info.size}:${info.mtimeMs}`;
    } catch {
      // intentional-swallow: a deleted file is itself the change being recorded.
      return `${path}:absent`;
    }
  });
  return {
    head,
    tips,
    inMain,
    tracked,
    staged,
    untracked,
    unpushed,
    notes: existsSync(join(dir, NOTES_DIR)),
    fingerprint: JSON.stringify([tips, inMain.length, status, stamps]),
  };
}

export function hasWork(state: WorkState): boolean {
  return (
    state.tracked.length > 0 || state.untracked.length > 0 || state.unpushed > 0 || state.notes
  );
}

export function describeWork(state: WorkState): string {
  return [
    state.tracked.length && `${state.tracked.length} uncommitted`,
    state.untracked.length && `${state.untracked.length} untracked`,
    state.unpushed && `${state.unpushed} commits not in main`,
    state.notes && "session notes",
  ]
    .filter(Boolean)
    .join(", ");
}

/**
 * Commits are bundled from a scratch repository that borrows the workspace's
 * objects, so stashes get ref names without the workspace being written.
 * Returns the commits the bundle builds on, which a restore must already have.
 */
async function writeBundle(dir: string, dest: string, state: WorkState): Promise<string[]> {
  const scratch = join(dest, ".scratch.git");
  await git(dest, ["init", "--bare", "--quiet", scratch]);
  const objects = await gitPath(dir, "objects");
  writeFileSync(join(scratch, "objects/info/alternates"), `${objects}\n`);
  const refs = state.tips.map((tip) => ({ ref: `refs/saved/${tip.name}`, sha: tip.sha }));
  await git(
    scratch,
    ["update-ref", "--stdin"],
    refs.map((r) => `create ${r.ref} ${r.sha}\n`).join("")
  );
  const revisions = [...refs.map((r) => r.ref), ...state.inMain.map((sha) => `^${sha}`)];
  await git(
    scratch,
    ["bundle", "create", "--quiet", join(dest, "commits.bundle"), "--stdin"],
    `${revisions.join("\n")}\n`
  );
  // `--boundary` marks with `-` the excluded commits the included ones build on.
  const listed = await git(
    scratch,
    ["rev-list", "--boundary", "--stdin"],
    `${revisions.join("\n")}\n`
  );
  removeTree(scratch);
  return lines(listed)
    .filter((line) => line.startsWith("-"))
    .map((line) => line.slice(1));
}

async function writeWork(dir: string, dest: string, state: WorkState, copy: Copier): Promise<void> {
  mkdirSync(dest, { recursive: true, mode: 0o700 });
  const diff = ["diff", "--binary", "--full-index", "--no-ext-diff", "--no-textconv", "--no-color"];
  if (state.tracked.length && state.head) {
    await git(dir, [...diff, `--output=${join(dest, "changes.patch")}`, "HEAD", "--"]);
  }
  if (state.staged) {
    await git(dir, [...diff, "--cached", `--output=${join(dest, "staged.patch")}`, "--"]);
  }
  for (const path of state.untracked) {
    const relative = path.replace(/\/$/, "");
    await cloneTree(join(dir, relative), join(dest, "untracked", relative), copy);
  }
  if (state.notes) await cloneTree(join(dir, NOTES_DIR), join(dest, "session-notes"), copy);
  const bundleNeeds = state.unpushed > 0 ? await writeBundle(dir, dest, state) : [];
  writeFileSync(
    join(dest, "info.json"),
    `${JSON.stringify(
      {
        workspace: dir,
        head: state.head,
        branches: state.tips,
        uncommitted: state.tracked,
        untracked: state.untracked,
        commitsNotInMain: state.unpushed,
        bundleNeeds,
      },
      null,
      2
    )}\n`,
    { mode: 0o600 }
  );
}

export interface CaptureHooks {
  /** Runs between writing and re-checking, so a test can change the workspace there. */
  afterWrite?: (dir: string) => void;
}

/**
 * Save one workspace to `dest`. Returns the saved state, or null when there was
 * nothing to save. Throws when the workspace would not hold still.
 */
export async function captureWorkspace(
  dir: string,
  dest: string,
  copy: Copier,
  hooks: CaptureHooks = {}
): Promise<WorkState | null> {
  for (let attempt = 1; attempt <= SETTLE_ATTEMPTS; attempt++) {
    removeTree(dest);
    const before = await inspectWorkspace(dir);
    if (!hasWork(before)) return null;
    try {
      await writeWork(dir, dest, before, copy);
    } catch (error) {
      if (attempt === SETTLE_ATTEMPTS) throw error;
      continue;
    }
    hooks.afterWrite?.(dir);
    if ((await inspectWorkspace(dir)).fingerprint === before.fingerprint) return before;
  }
  throw new Error(`changed during each of ${SETTLE_ATTEMPTS} attempts to copy it`);
}
