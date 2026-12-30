import { describe, expect, test } from "bun:test";
import { deleteBranch, listBranches, readBranchMessage } from "./github-branch-message";
import type { GitHubContext } from "./github-pr-operations";

const BRANCH = "claude/tailnet-ab12cd34-request-1";
const SERVICE = "service-token";
const USER = "user-token";

const CONTEXT: GitHubContext = {
  owner: "test-owner",
  repo: "test-repo",
  getToken: async () => SERVICE,
  getUserToken: async () => USER,
};

/** What Octokit throws for a reply with this status. */
const refusal = (status: number, message: string) =>
  Object.assign(new Error(message), { status, response: { status, data: { message } } });

const FORBIDDEN = refusal(403, "Resource not accessible by integration");
const GONE = refusal(422, "Reference does not exist");

/** GitHub with these branches. `refusals` says what each token hears when it deletes. */
function github(branches: Record<string, string>, refusals: Record<string, Error> = {}) {
  const deletions: { token: string; ref: string }[] = [];
  const connect = ((token: string) => ({
    rest: {
      repos: {
        getBranch: async ({ branch }: { branch: string }) => {
          const message = branches[branch];
          if (message === undefined) throw refusal(404, "Branch not found");
          return { data: { commit: { commit: { message } } } };
        },
      },
      git: {
        listMatchingRefs: async ({ ref }: { ref: string }) => ({
          data: Object.keys(branches)
            .map((name) => ({ ref: `refs/heads/${name}` }))
            .filter((entry) => entry.ref.startsWith(`refs/${ref}`)),
        }),
        deleteRef: async ({ ref }: { ref: string }) => {
          deletions.push({ token, ref });
          const refused = refusals[token];
          if (refused) throw refused;
        },
      },
    },
  })) as unknown as Parameters<typeof readBranchMessage>[2];
  return { connect, deletions };
}

describe("readBranchMessage", () => {
  test("returns the whole message of the branch's head commit", async () => {
    const { connect } = github({ [BRANCH]: "first line\n\nsecond" });
    expect(await readBranchMessage(CONTEXT, BRANCH, connect)).toBe("first line\n\nsecond");
  });

  test("returns null for a branch that is not there", async () => {
    expect(await readBranchMessage(CONTEXT, BRANCH, github({}).connect)).toBeNull();
  });

  test("a failure is an error, not a missing branch", async () => {
    const failing = (() => ({
      rest: {
        repos: {
          getBranch: async () => {
            throw refusal(502, "Bad gateway");
          },
        },
      },
    })) as unknown as Parameters<typeof readBranchMessage>[2];
    await expect(readBranchMessage(CONTEXT, BRANCH, failing)).rejects.toThrow("502");
  });
});

describe("listBranches", () => {
  test("lists only the branches with the prefix, by their names", async () => {
    const { connect } = github({ [BRANCH]: "", "claude/tailnet-ffffffff-request-1": "", main: "" });
    expect(await listBranches(CONTEXT, "claude/tailnet-ab12cd34-", connect)).toEqual([BRANCH]);
  });

  test("an empty prefix is refused, so that nobody gets every branch by mistake", async () => {
    await expect(listBranches(CONTEXT, " ", github({}).connect)).rejects.toThrow("prefix");
  });
});

describe("deleteBranch", () => {
  test("deletes with the service token", async () => {
    const { connect, deletions } = github({});
    expect(await deleteBranch(CONTEXT, BRANCH, connect)).toBe("service");
    expect(deletions).toEqual([{ token: SERVICE, ref: `heads/${BRANCH}` }]);
  });

  test("deletes with the user token when the service token lacks the permission", async () => {
    const { connect, deletions } = github({}, { [SERVICE]: FORBIDDEN });
    expect(await deleteBranch(CONTEXT, BRANCH, connect)).toBe("user");
    expect(deletions.map(({ token }) => token)).toEqual([SERVICE, USER]);
  });

  test("a branch that is already gone is fine, with either token", async () => {
    const first = github({}, { [SERVICE]: GONE });
    expect(await deleteBranch(CONTEXT, BRANCH, first.connect)).toBe("already-gone");
    const second = github({}, { [SERVICE]: FORBIDDEN, [USER]: GONE });
    expect(await deleteBranch(CONTEXT, BRANCH, second.connect)).toBe("already-gone");
  });

  test("fails when both tokens are refused, without a token in the error", async () => {
    const { connect, deletions } = github({}, { [SERVICE]: FORBIDDEN, [USER]: FORBIDDEN });
    const error = await deleteBranch(CONTEXT, BRANCH, connect).catch((thrown: Error) => thrown);
    expect(error).toMatchObject({ classification: { kind: "permission" } });
    expect(String(error)).not.toContain(SERVICE);
    expect(String(error)).not.toContain(USER);
    expect(deletions).toHaveLength(2);
  });

  test("without a service account the user token is named, and tried only once", async () => {
    const context = { ...CONTEXT, getToken: async () => USER };
    expect(await deleteBranch(context, BRANCH, github({}).connect)).toBe("user");
    const refused = github({}, { [USER]: FORBIDDEN });
    await expect(deleteBranch(context, BRANCH, refused.connect)).rejects.toThrow("Permission");
    expect(refused.deletions).toHaveLength(1);
  });

  test("fails without a user token to fall back on", async () => {
    const { connect } = github({}, { [SERVICE]: FORBIDDEN });
    const context = { ...CONTEXT, getUserToken: undefined };
    await expect(deleteBranch(context, BRANCH, connect)).rejects.toThrow("Permission Denied");
  });

  test.each([
    ["a rate limit", refusal(403, "API rate limit exceeded")],
    ["a server error", refusal(502, "Bad gateway")],
  ])("%s is no lack of permission, so the user token is not tried", async (_name, refused) => {
    const { connect, deletions } = github({}, { [SERVICE]: refused });
    await expect(deleteBranch(CONTEXT, BRANCH, connect)).rejects.toThrow("GitHub");
    expect(deletions.map(({ token }) => token)).toEqual([SERVICE]);
  });
});
