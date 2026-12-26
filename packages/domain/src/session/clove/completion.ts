import { z } from "zod";
import { compareWorkspaceImageInputs, MINSKY_INSTALL } from "../workspace-image-inputs";
import { BUN_VERSION, checkTree, GIT, runChecked } from "./seed";
import { commitId, workspaceId, type CloveVolume } from "./volume";
import type { WorkspaceIdentity } from "./workspace";

const EMPTY_HOME = "/var/empty";
const ready = z.strictObject({
  state: z.literal("ready"),
  revision: z.number().int().positive().safe(),
  id: workspaceId,
  generation: workspaceId,
  backingId: z.string().min(1),
  targetCommit: commitId,
  branchName: z.string().min(1),
  repository: z.string().min(1),
  commit: commitId,
});

type Owner = Pick<CloveVolume, "id" | "generation" | "targetCommit" | "backingId">;

export function readCompletion(raw: string, owner: Owner) {
  const receipt = ready.parse(JSON.parse(raw));
  if (
    receipt.id !== owner.id ||
    receipt.generation !== owner.generation ||
    receipt.backingId !== owner.backingId ||
    receipt.targetCommit !== owner.targetCommit
  )
    throw new Error("Stale workspace completion");
  return receipt;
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
    state: "ready",
    revision: 1,
    branchName: input.branchName,
    repository: input.repository,
    commit: input.commit,
  });
}

/** Writes require the exact head. Reuse permits the worker's own edits and source-only commits. */
export async function confirmRevision(
  repo: string,
  expected: Pick<WorkspaceIdentity, "branchName" | "repository" | "commit">,
  reuse = false,
  git = (...args: string[]) => runChecked({ executable: GIT, args, cwd: repo, home: EMPTY_HOME }),
  compare = compareLiveCloveInputs
) {
  const head = commitId.parse((await git("rev-parse", "--verify", "HEAD")).trimEnd());
  if (
    (await git("symbolic-ref", "HEAD")) !== `refs/heads/${expected.branchName}\n` ||
    (await git("remote", "get-url", "--all", "origin")) !== `${expected.repository}\n` ||
    (await git("remote", "get-url", "--push", "--all", "origin")) !== `${expected.repository}\n`
  )
    throw new Error("Unexpected live workspace identity");
  if (head === expected.commit) return;
  if (!reuse || (await compare(repo, expected.commit, head)) !== "matching-inputs") {
    throw new Error("Unconfirmed install at this revision");
  }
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
