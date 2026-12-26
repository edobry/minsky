import { join } from "node:path";
import { commitId } from "./volume";
import type { PinnedTarget } from "./checkout";

const LOCAL = "refs/heads/";
const REMOTE = "refs/remotes/origin/";
const MAIN = "main";
const MAIN_REF = `${LOCAL}${MAIN}`;
const REMOTE_MAIN = `${REMOTE}${MAIN}`;
const REV = "rev-parse";
const HEAD = "HEAD";
const ORIGIN = "origin";
const BRANCH = "branch";
const REMOTE_COMMAND = "remote";
const GET_URL = "get-url";
const ALL = "--all";

export type WorkerGit = (...args: string[]) => Promise<string>;

export function parseAdvertisement(output: string, branchName: string) {
  const lines = output.split("\n");
  const refs = new Map<string, string>();
  const taskRef = `${LOCAL}${branchName}`;
  if (lines.pop() !== "" || taskRef === MAIN_REF) throw new Error("Invalid ref advertisement");
  for (const line of lines) {
    const [sha, ref, extra] = line.split("\t");
    if (!ref || extra !== undefined || (ref !== MAIN_REF && ref !== taskRef) || refs.has(ref)) {
      throw new Error("Unexpected advertised ref");
    }
    refs.set(ref, commitId.parse(sha));
  }
  const branch = refs.get(taskRef);
  return { main: commitId.parse(refs.get(MAIN_REF)), ...(branch ? { branch } : {}) };
}

async function requireLine(git: WorkerGit, expected: string, ...args: string[]) {
  if ((await git(...args)) !== `${expected}\n`) throw new Error("Unexpected private Git state");
}

async function verifyFetched(git: WorkerGit, target: PinnedTarget, origin: string) {
  await requireLine(git, ORIGIN, REMOTE_COMMAND);
  await requireLine(git, origin, REMOTE_COMMAND, GET_URL, ALL, ORIGIN);
  await requireLine(git, origin, REMOTE_COMMAND, GET_URL, "--push", ALL, ORIGIN);
  await requireLine(git, "false", REV, "--is-shallow-repository");
  await requireLine(git, target.main, REV, "--verify", REMOTE_MAIN);
  if (target.recoverFromRemoteBranch) {
    await requireLine(git, target.commit, REV, "--verify", `${REMOTE}${target.branchName}`);
  } else if (
    target.main !== target.commit ||
    (await git("for-each-ref", "--format=%(refname)", `${REMOTE}${target.branchName}`))
  ) {
    throw new Error("Unexpected new branch target or remote tracking ref");
  }
}

/** Only on an unissued private worker, after the trusted object alternate is in place. */
export async function restoreHistory(git: WorkerGit, target: PinnedTarget, origin: string) {
  const { branchName, commit } = target;
  await git("check-ref-format", "--branch", branchName);
  await git(REMOTE_COMMAND, "add", ORIGIN, origin);
  await git(
    "fetch",
    "--unshallow",
    "--tags",
    "--no-recurse-submodules",
    ORIGIN,
    `+${LOCAL}*:${REMOTE}*`
  );
  await verifyFetched(git, target, origin);
  await git(REMOTE_COMMAND, "set-head", ORIGIN, MAIN);
  await git(BRANCH, "--track", MAIN, REMOTE_MAIN);
  await git("checkout", "-b", branchName, commit);
  if (target.recoverFromRemoteBranch) {
    await git(BRANCH, `--set-upstream-to=${REMOTE}${branchName}`, branchName);
  }
}

export async function verifyHistory(
  git: WorkerGit,
  target: PinnedTarget,
  origin: string,
  repo: string,
  phase: "pristine" | "prepared" = "pristine"
) {
  const local = `${LOCAL}${target.branchName}`;
  const tracking = target.recoverFromRemoteBranch ? `${REMOTE}${target.branchName}` : "";
  const upstream = ["for-each-ref", "--format=%(upstream)"];
  await requireLine(git, repo, REV, "--show-toplevel");
  await requireLine(git, join(repo, ".git"), REV, "--absolute-git-dir");
  await verifyFetched(git, target, origin);
  await requireLine(git, local, "symbolic-ref", HEAD);
  await requireLine(git, REMOTE_MAIN, "symbolic-ref", `${REMOTE}${HEAD}`);
  await requireLine(git, target.main, REV, "--verify", MAIN_REF);
  await requireLine(git, target.commit, REV, "--verify", local);
  await requireLine(git, target.commit, REV, "--verify", HEAD);
  await requireLine(git, REMOTE_MAIN, ...upstream, MAIN_REF);
  await requireLine(git, tracking, ...upstream, local);
  if (phase === "prepared") {
    // The normal prepare hook can regenerate tracked outputs. Its caller records those changes.
    await git(
      "diff",
      "--quiet",
      HEAD,
      "--",
      "bun.lock",
      "bunfig.toml",
      "package.json",
      ":(glob)packages/*/package.json",
      ":(glob)services/*/package.json"
    );
    return;
  }
  if (await git("status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none")) {
    throw new Error("Unexpected changes in unissued Clove checkout");
  }
}
