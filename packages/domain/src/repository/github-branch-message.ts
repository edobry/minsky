/**
 * Short messages that a machine leaves on a throwaway GitHub branch: read the
 * message of the branch's head commit, find such branches, delete them.
 */

import { MinskyError } from "../errors/index";
import {
  classifyOctokitError,
  type ErrorContext,
  GitHubApiError,
  handleOctokitError,
} from "./github-error-handler";
import { createOctokit, type GitHubContext } from "./github-pr-operations";

/** Which token deleted a branch, or that there was nothing left to delete. */
export type BranchDeletion = "service" | "user" | "already-gone";

const HEADS = "refs/heads/";

function contextOf(gh: GitHubContext, operation: string): ErrorContext {
  return { operation, owner: gh.owner, repo: gh.repo };
}

/** The message of the branch's head commit, or null when there is no such branch. */
export async function readBranchMessage(
  gh: GitHubContext,
  branch: string,
  connect: typeof createOctokit = createOctokit
): Promise<string | null> {
  try {
    const octokit = connect(await gh.getToken());
    const { data } = await octokit.rest.repos.getBranch({ owner: gh.owner, repo: gh.repo, branch });
    return data.commit.commit.message;
  } catch (error) {
    if (classifyOctokitError(error).status === 404) return null;
    return handleOctokitError(error, contextOf(gh, "read a branch"));
  }
}

/** The names of all branches that start with `prefix`. */
export async function listBranches(
  gh: GitHubContext,
  prefix: string,
  connect: typeof createOctokit = createOctokit
): Promise<string[]> {
  if (prefix.trim() === "") throw new MinskyError("listBranches: a prefix is required");
  try {
    const octokit = connect(await gh.getToken());
    const { data } = await octokit.rest.git.listMatchingRefs({
      owner: gh.owner,
      repo: gh.repo,
      ref: `heads/${prefix}`,
    });
    return data
      .map(({ ref }) => ref)
      .filter((ref) => ref.startsWith(HEADS + prefix))
      .map((ref) => ref.slice(HEADS.length));
  } catch (error) {
    return handleOctokitError(error, contextOf(gh, "list branches"));
  }
}

async function deleteWith(
  gh: GitHubContext,
  token: string,
  branch: string,
  connect: typeof createOctokit
): Promise<"deleted" | "already-gone"> {
  try {
    await connect(token).rest.git.deleteRef({
      owner: gh.owner,
      repo: gh.repo,
      ref: `heads/${branch}`,
    });
    return "deleted";
  } catch (error) {
    const { status, ghErrorsText } = classifyOctokitError(error);
    if (status === 422 && ghErrorsText.includes("reference does not exist")) return "already-gone";
    return handleOctokitError(error, contextOf(gh, "delete a branch"));
  }
}

/** GitHub can answer 404 instead of 403 to a token that may not write. */
function lacksPermission(error: unknown): boolean {
  return (
    error instanceof GitHubApiError &&
    ["permission", "not-found"].includes(error.classification.kind)
  );
}

/**
 * Delete a branch with the service token, and with the user token only if GitHub
 * refuses the first for lack of permission.
 */
export async function deleteBranch(
  gh: GitHubContext,
  branch: string,
  connect: typeof createOctokit = createOctokit
): Promise<BranchDeletion> {
  const token = await gh.getToken();
  const userToken = await gh.getUserToken?.();
  // Without a service account `getToken` gives the user's token.
  const isUserToken = token === userToken;
  try {
    const outcome = await deleteWith(gh, token, branch, connect);
    if (outcome === "already-gone") return outcome;
    return isUserToken ? "user" : "service";
  } catch (error) {
    if (!userToken || isUserToken || !lacksPermission(error)) throw error;
  }
  const outcome = await deleteWith(gh, userToken, branch, connect);
  return outcome === "deleted" ? "user" : outcome;
}
