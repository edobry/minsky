/**
 * Short messages left on a throwaway GitHub branch: create such a branch, read
 * the message of its head commit, find such branches, ask who created one,
 * delete them.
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

/**
 * The longest each call below that takes `callLimit` may take. Shorter than the
 * client's own limit, because an enrolment answer must reach a machine that
 * waits two minutes and takes several of these calls.
 */
export const ENROLL_GITHUB_CALL_LIMIT_MS = 5_000;

const callLimit = () => ({ signal: AbortSignal.timeout(ENROLL_GITHUB_CALL_LIMIT_MS) });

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
      request: callLimit(),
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
 * Write with the service token, and with the user token only if GitHub refuses
 * the first for lack of permission. `by` says which one wrote.
 */
async function writeWithFallback<T>(
  gh: GitHubContext,
  write: (token: string) => Promise<T>
): Promise<{ value: T; by: "service" | "user" }> {
  const token = await gh.getToken();
  const userToken = await gh.getUserToken?.();
  // Without a service account `getToken` gives the user's token.
  const isUserToken = token === userToken;
  try {
    return { value: await write(token), by: isUserToken ? "user" : "service" };
  } catch (error) {
    if (!userToken || isUserToken || !lacksPermission(error)) throw error;
  }
  return { value: await write(userToken), by: "user" };
}

/** Delete a branch, with the service token if GitHub lets it. */
export async function deleteBranch(
  gh: GitHubContext,
  branch: string,
  connect: typeof createOctokit = createOctokit
): Promise<BranchDeletion> {
  const { value, by } = await writeWithFallback(gh, (token) =>
    deleteWith(gh, token, branch, connect)
  );
  return value === "already-gone" ? value : by;
}

/** The message and tree of the branch's head commit, or null when there is no such branch. */
export async function readBranchHead(
  gh: GitHubContext,
  branch: string,
  connect: typeof createOctokit = createOctokit
): Promise<{ message: string; treeSha: string; sha: string } | null> {
  try {
    const octokit = connect(await gh.getToken());
    const { data } = await octokit.rest.repos.getBranch({
      owner: gh.owner,
      repo: gh.repo,
      branch,
      request: callLimit(),
    });
    const { message, tree } = data.commit.commit;
    return { message, treeSha: tree.sha, sha: data.commit.sha };
  } catch (error) {
    if (classifyOctokitError(error).status === 404) return null;
    return handleOctokitError(error, contextOf(gh, "read a branch"));
  }
}

export type BranchListing =
  /** Nothing changed since the listing that gave the ETag. */
  { unchanged: true } | { unchanged: false; branches: string[]; etag?: string };

/** `listBranches` that costs nothing of GitHub's hourly allowance while nothing changes. */
export async function listBranchesSince(
  gh: GitHubContext,
  prefix: string,
  etag: string | undefined,
  connect: typeof createOctokit = createOctokit
): Promise<BranchListing> {
  if (prefix.trim() === "") throw new MinskyError("listBranchesSince: a prefix is required");
  try {
    const octokit = connect(await gh.getToken());
    const { data, headers } = await octokit.rest.git.listMatchingRefs({
      owner: gh.owner,
      repo: gh.repo,
      ref: `heads/${prefix}`,
      request: callLimit(),
      ...(etag === undefined ? {} : { headers: { "if-none-match": etag } }),
    });
    const branches = data
      .map(({ ref }) => ref)
      .filter((ref) => ref.startsWith(HEADS + prefix))
      .map((ref) => ref.slice(HEADS.length));
    return { unchanged: false, branches, etag: headers.etag };
  } catch (error) {
    if (classifyOctokitError(error).status === 304) return { unchanged: true };
    return handleOctokitError(error, contextOf(gh, "list branches"));
  }
}

/**
 * The login that GitHub records as the creator of the branch, or null while it
 * lists no creation yet, which can take some seconds.
 */
export async function readBranchCreator(
  gh: GitHubContext,
  branch: string,
  connect: typeof createOctokit = createOctokit
): Promise<{ login: string; sha: string } | null> {
  try {
    const octokit = connect(await gh.getToken());
    const { data } = await octokit.rest.repos.listActivities({
      owner: gh.owner,
      repo: gh.repo,
      ref: branch,
      activity_type: "branch_creation",
      request: callLimit(),
    });
    // Newest first, so a name that was used before gives the present branch's creator.
    const newest = data[0];
    const login = newest?.actor?.login;
    // `after` is the commit the branch was created at.
    return newest && login ? { login, sha: newest.after } : null;
  } catch (error) {
    return handleOctokitError(error, contextOf(gh, "read who created a branch"));
  }
}

/**
 * Create `branch` at a commit of its own: no parent, the tree `treeSha`, the
 * given message. "exists" when somebody else created the branch first.
 */
export async function createBranchWithMessage(
  gh: GitHubContext,
  { branch, treeSha, message }: { branch: string; treeSha: string; message: string },
  connect: typeof createOctokit = createOctokit
): Promise<"created" | "exists"> {
  const create = async (token: string): Promise<"created" | "exists"> => {
    const octokit = connect(token);
    const at = { owner: gh.owner, repo: gh.repo };
    try {
      const { data } = await octokit.rest.git.createCommit({
        ...at,
        message,
        tree: treeSha,
        parents: [],
        request: callLimit(),
      });
      await octokit.rest.git.createRef({
        ...at,
        ref: HEADS + branch,
        sha: data.sha,
        request: callLimit(),
      });
      return "created";
    } catch (error) {
      const { status, ghErrorsText } = classifyOctokitError(error);
      if (status === 422 && ghErrorsText.includes("reference already exists")) return "exists";
      return handleOctokitError(error, contextOf(gh, "create a branch"));
    }
  };
  return (await writeWithFallback(gh, create)).value;
}
