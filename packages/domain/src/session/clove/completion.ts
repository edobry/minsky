import { constants } from "node:fs";
import { open, readdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import {
  checkedWorkspaceInstallInputs,
  compareWorkspaceImageInputs,
  isWorkspaceInstallInput,
  isWorkspacePackageRoot,
  MINSKY_INSTALL,
} from "../workspace-image-inputs";
import { BUN_VERSION, checkTree, GIT, runChecked } from "./seed";
import { commitId, workspaceId, type CloveVolume } from "./volume";
import type { WorkspaceIdentity } from "./workspace";

const EMPTY_HOME = "/var/empty";
export const READY = "ready";
export const NEEDS_INSTALL = "needs-install";
export const NEEDS_VERIFICATION = "needs-verification";
const finished = z.strictObject({
  state: z.enum([READY, NEEDS_VERIFICATION, NEEDS_INSTALL]),
  revision: z.number().int().positive().safe(),
  id: workspaceId,
  generation: workspaceId,
  backingId: z.string().min(1),
  targetCommit: commitId,
  branchName: z.string().min(1),
  repository: z.string().min(1),
  commit: commitId,
});

const ready = finished.extend({ state: z.literal(READY) });

type Owner = Pick<CloveVolume, "id" | "generation" | "targetCommit" | "backingId">;

function readFinished(raw: string, owner: Owner) {
  const receipt = finished.parse(JSON.parse(raw));
  if (
    receipt.id !== owner.id ||
    receipt.generation !== owner.generation ||
    receipt.backingId !== owner.backingId ||
    receipt.targetCommit !== owner.targetCommit
  )
    throw new Error("Stale workspace completion");
  return receipt;
}

/** Dispatch requires a published install. Only another update may retry verification. */
export function readCompletion(raw: string, owner: Owner) {
  return ready.parse(readFinished(raw, owner));
}

export function firstCompletion(owner: Owner, input: WorkspaceIdentity) {
  const { id, generation, targetCommit, backingId } = owner;
  if (id !== input.id || input.commit !== targetCommit)
    throw new Error("Unexpected initial target");
  return ready.parse({
    id,
    generation,
    targetCommit,
    backingId,
    state: READY,
    revision: 1,
    branchName: input.branchName,
    repository: input.repository,
    commit: input.commit,
  });
}

interface InputDisk {
  entries(directory: string): Promise<{ name: string; kind: string }[]>;
  read(path: string): Promise<{ bytes: Uint8Array; mode: number }>;
}

const localInputs: InputDisk = {
  async entries(directory) {
    const entries = await readdir(directory, { withFileTypes: true });
    return entries.map((entry) => ({
      name: entry.name,
      kind: entry.isDirectory() ? "directory" : entry.isFile() ? "file" : "other",
    }));
  },
  async read(path) {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.nlink !== 1) throw new Error("Unsafe install input");
      return { bytes: await file.readFile(), mode: stat.mode };
    } finally {
      await file.close();
    }
  },
};

/** Read actual bytes, including ignored files. A clean Git index cannot prove what Bun will read. */
async function confirmInstallInputs(
  repo: string,
  commit: string,
  git: (...args: string[]) => Promise<string>,
  disk: InputDisk,
  profile: "image" | "ordinary" = "image"
) {
  const tree = await git("ls-tree", "-rz", "--full-tree", commit);
  if (profile === "image") checkTree(tree);
  const remaining = checkedWorkspaceInstallInputs(
    tree,
    await git("ls-files", "--stage", "-z"),
    profile
  );
  const directories = [""];
  for (const directory of directories) {
    for (const { name, kind } of await disk.entries(join(repo, directory))) {
      const path = join(directory, name);
      if (!directory && name === ".git") continue;
      if (name === "node_modules") continue;
      if (kind === "directory") {
        if (isWorkspaceInstallInput(path, true)) throw new Error("Directory at install input");
        directories.push(path);
        continue;
      }
      if (kind !== "file" && isWorkspacePackageRoot(path))
        throw new Error("Unsafe install input directory");
      if (!isWorkspaceInstallInput(path)) continue;
      const expected = remaining.get(path);
      if (!expected || kind !== "file") throw new Error("Unexpected install input");

      // Hash the unfiltered bytes with Git's blob header. No clean filter or stat cache participates.
      const { bytes, mode } = await disk.read(join(repo, path));
      const oid = new Bun.CryptoHasher("sha1")
        .update(`blob ${bytes.byteLength}\0`)
        .update(bytes)
        .digest("hex");
      if (oid !== expected.oid || (mode & 0o100 ? "100755" : "100644") !== expected.mode)
        throw new Error("Changed install input");
      remaining.delete(path);
    }
  }
  if (remaining.size) throw new Error("Missing install input");
}

type Target = Pick<WorkspaceIdentity, "branchName" | "repository" | "commit">;
const readGit =
  (repo: string) =>
  (...args: string[]) =>
    runChecked({ executable: GIT, args, cwd: repo, home: EMPTY_HOME });

async function workspaceHead(expected: Target, git: ReturnType<typeof readGit>) {
  const head = commitId.parse((await git("rev-parse", "--verify", "HEAD")).trimEnd());
  if (
    (await git("symbolic-ref", "HEAD")) !== `refs/heads/${expected.branchName}\n` ||
    (await git("remote", "get-url", "--all", "origin")) !== `${expected.repository}\n` ||
    (await git("remote", "get-url", "--push", "--all", "origin")) !== `${expected.repository}\n`
  )
    throw new Error("Unexpected live workspace identity");
  return head;
}

/** Check the live target separately from the last installed commit. A conflict can finish
 * while the index is unmerged, but only this allocation can store its checkpoint. */
export async function confirmUpdateRecord(
  repo: string,
  input: WorkspaceIdentity,
  raw: string,
  owner: Owner,
  git = readGit(repo)
) {
  const installed = readFinished(raw, owner);
  if (
    input.id !== installed.id ||
    input.repository !== installed.repository ||
    input.branchName !== installed.branchName ||
    (await workspaceHead(input, git)) !== input.commit
  ) {
    throw new Error("Unexpected workspace update target");
  }
  return installed;
}

/** Never start over an unresolved merge, even after its files have been staged. */
export async function confirmUpdateTarget(
  repo: string,
  input: WorkspaceIdentity,
  raw: string,
  owner: Owner,
  git = readGit(repo)
) {
  const record = await confirmUpdateRecord(repo, input, raw, owner, git);
  await confirmNoMerge(git);
  return record;
}

// Rolling back to a known failure may span a merge conflict. It still requires
// the same branch, origin and exact HEAD, and can never mark a workspace ready.
/** A fallback can use another package manager or contain source symlinks.
 * Check the ordinary install inputs in both revisions, including removed paths. */
export async function compareFallbackInputs(
  repo: string,
  before: string,
  after: string,
  git = readGit(repo)
) {
  const paths = await git(
    "diff",
    "--no-renames",
    "--name-only",
    "-z",
    commitId.parse(before),
    commitId.parse(after),
    "--"
  );
  if (paths && !paths.endsWith("\0")) throw new Error("Incomplete fallback input comparison");
  return paths.split("\0").some((path) => path && isWorkspaceInstallInput(path))
    ? ("inputs-changed" as const)
    : ("matching-inputs" as const);
}

export async function confirmFallbackHead(
  repo: string,
  input: WorkspaceIdentity,
  git = readGit(repo)
) {
  if ((await workspaceHead(input, git)) !== input.commit) {
    throw new Error("Unexpected fallback checkout revision");
  }
}

export async function confirmFallbackTarget(
  repo: string,
  input: WorkspaceIdentity,
  git = readGit(repo)
) {
  await confirmFallbackHead(repo, input, git);
  await confirmNoMerge(git);
}

/** An ordinary clone may use another package manager or have source links.
 * Verify the actual install files without requiring a Clove seed or its Bun profile. */
export async function confirmFallbackInputs(
  repo: string,
  input: WorkspaceIdentity,
  git = readGit(repo),
  disk: InputDisk = localInputs
) {
  await confirmFallbackTarget(repo, input, git);
  await confirmInstallInputs(repo, input.commit, git, disk, "ordinary");
}

async function confirmNoMerge(git: ReturnType<typeof readGit>) {
  if (
    (await git("rev-parse", "--revs-only", "MERGE_HEAD")) ||
    (await git("ls-files", "--unmerged", "-z"))
  ) {
    throw new Error("Resolve and commit the pending merge before retrying the update");
  }
}

/** Writes require the exact head. Reuse permits the worker's own edits and source-only commits. */
export async function confirmRevision(
  repo: string,
  expected: Target,
  reuse = false,
  git = readGit(repo),
  compare = compareLiveCloveInputs,
  disk: InputDisk = localInputs
) {
  const head = await workspaceHead(expected, git);
  if (
    head !== expected.commit &&
    (!reuse || (await compare(repo, expected.commit, head)) !== "matching-inputs")
  ) {
    throw new Error("Unconfirmed install at this revision");
  }
  await confirmInstallInputs(repo, expected.commit, git, disk);
}

/** Use the image's complete input definition, but read both commits from the live private clone. */
export async function compareLiveCloveInputs(workdir: string, before: string, after: string) {
  const revision = (ref: string) => ({
    repository: workdir,
    ref: commitId.parse(ref),
    install: MINSKY_INSTALL,
    platform: process.platform,
    arch: process.arch,
    bunVersion: BUN_VERSION,
  });
  const result = await compareWorkspaceImageInputs(
    revision(before),
    revision(after),
    async (args, input) => {
      const output = await runChecked({
        executable: GIT,
        args,
        input,
        cwd: workdir,
        home: EMPTY_HOME,
      });
      // Never let a new symlink redirect a private refresh or its nested install.
      if (args[0] === "ls-tree") checkTree(output);
      return output;
    }
  );
  if (
    result.candidate &&
    (!("sourceCommit" in result) || result.sourceCommit !== before || result.targetCommit !== after)
  ) {
    throw new Error("Unexpected live workspace revisions");
  }
  return result.reason;
}
