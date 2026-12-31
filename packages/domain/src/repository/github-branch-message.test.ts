import { describe, expect, test } from "bun:test";
import {
  createBranchWithMessage,
  deleteBranch,
  listBranches,
  listBranchesSince,
  readBranchCreator,
  readBranchHead,
  readBranchMessage,
} from "./github-branch-message";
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
  const deleteLimits: unknown[] = [];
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
        deleteRef: async ({ ref, request }: { ref: string; request?: { signal?: unknown } }) => {
          deleteLimits.push(request?.signal);
          deletions.push({ token, ref });
          const refused = refusals[token];
          if (refused) throw refused;
        },
      },
    },
  })) as unknown as Parameters<typeof readBranchMessage>[2];
  return { connect, deletions, deleteLimits };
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
  test("each token's attempt has a time limit of its own", async () => {
    const { connect, deleteLimits } = github({}, { [SERVICE]: refusal(403, "Forbidden") });
    await deleteBranch(CONTEXT, BRANCH, connect);
    expect(deleteLimits).toHaveLength(2);
    expect(deleteLimits.every((signal) => signal instanceof AbortSignal)).toBe(true);
    expect(deleteLimits[0]).not.toBe(deleteLimits[1]);
  });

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

const EXISTS = refusal(422, "Reference already exists");

/** The calls that make a branch. `refusals` says what each token hears at the step. */
function writer(refusals: { commit?: Record<string, Error>; ref?: Record<string, Error> } = {}) {
  const calls: { token: string; call: string; args: Record<string, unknown> }[] = [];
  const connect = ((token: string) => ({
    rest: {
      git: {
        createCommit: async (args: Record<string, unknown>) => {
          calls.push({ token, call: "commit", args });
          const refused = refusals.commit?.[token];
          if (refused) throw refused;
          return { data: { sha: `commit-by-${token}` } };
        },
        createRef: async (args: Record<string, unknown>) => {
          calls.push({ token, call: "ref", args });
          const refused = refusals.ref?.[token];
          if (refused) throw refused;
        },
      },
    },
  })) as unknown as Parameters<typeof createBranchWithMessage>[2];
  return { connect, calls };
}

const NEW_BRANCH = { branch: "claude/enroll-new", treeSha: "tree-sha", message: "one line" };

describe("createBranchWithMessage", () => {
  test("makes a commit without parents on the given tree, then the branch", async () => {
    const { connect, calls } = writer();
    expect(await createBranchWithMessage(CONTEXT, NEW_BRANCH, connect)).toBe("created");
    expect(calls.map(({ token, call }) => [token, call])).toEqual([
      [SERVICE, "commit"],
      [SERVICE, "ref"],
    ]);
    expect(calls[0]?.args).toMatchObject({ message: "one line", tree: "tree-sha", parents: [] });
    expect(calls[1]?.args).toMatchObject({
      ref: "refs/heads/claude/enroll-new",
      sha: `commit-by-${SERVICE}`,
    });
  });

  test("a branch that is there already is told, not thrown", async () => {
    const { connect } = writer({ ref: { [SERVICE]: EXISTS } });
    expect(await createBranchWithMessage(CONTEXT, NEW_BRANCH, connect)).toBe("exists");
  });

  test("uses the user token when the service token lacks the permission", async () => {
    const { connect, calls } = writer({ commit: { [SERVICE]: FORBIDDEN } });
    expect(await createBranchWithMessage(CONTEXT, NEW_BRANCH, connect)).toBe("created");
    expect(calls.map(({ token }) => token)).toEqual([SERVICE, USER, USER]);
  });

  test("a server error is an error, and the user token is not tried", async () => {
    const { connect, calls } = writer({ commit: { [SERVICE]: refusal(502, "Bad gateway") } });
    await expect(createBranchWithMessage(CONTEXT, NEW_BRANCH, connect)).rejects.toThrow("502");
    expect(calls).toHaveLength(1);
  });
});

describe("reads for enrolment", () => {
  test("readBranchHead gives the head commit, its message and tree, or null", async () => {
    const connect = (() => ({
      rest: {
        repos: {
          getBranch: async ({ branch }: { branch: string }) => {
            if (branch !== BRANCH) throw refusal(404, "Branch not found");
            return { data: { commit: { sha: "c", commit: { message: "m", tree: { sha: "t" } } } } };
          },
        },
      },
    })) as unknown as Parameters<typeof readBranchHead>[2];
    expect(await readBranchHead(CONTEXT, BRANCH, connect)).toEqual({
      message: "m",
      treeSha: "t",
      sha: "c",
    });
    expect(await readBranchHead(CONTEXT, "claude/other", connect)).toBeNull();
  });

  test("listBranchesSince sends the ETag and takes 304 as nothing changed", async () => {
    const asked: unknown[] = [];
    const connect = (() => ({
      rest: {
        git: {
          listMatchingRefs: async ({ headers }: { headers?: Record<string, string> }) => {
            asked.push(headers);
            if (headers?.["if-none-match"] === "tag-1") throw refusal(304, "Not modified");
            return { data: [{ ref: `refs/heads/${BRANCH}` }], headers: { etag: "tag-1" } };
          },
        },
      },
    })) as unknown as Parameters<typeof listBranchesSince>[3];
    expect(await listBranchesSince(CONTEXT, "claude/", undefined, connect)).toEqual({
      unchanged: false,
      branches: [BRANCH],
      etag: "tag-1",
    });
    expect(await listBranchesSince(CONTEXT, "claude/", "tag-1", connect)).toEqual({
      unchanged: true,
    });
    expect(asked).toEqual([undefined, { "if-none-match": "tag-1" }]);
  });

  test("a listing that fails is an error, never an empty list", async () => {
    const connect = (() => ({
      rest: {
        git: {
          listMatchingRefs: async () => {
            throw refusal(502, "Bad gateway");
          },
        },
      },
    })) as unknown as Parameters<typeof listBranchesSince>[3];
    await expect(listBranchesSince(CONTEXT, "claude/", undefined, connect)).rejects.toThrow("502");
  });

  test("readBranchCreator asks for the branch's creation and gives its login and commit, or null", async () => {
    const asked: Record<string, unknown>[] = [];
    let entries: unknown[] = [];
    const connect = (() => ({
      rest: {
        repos: {
          listActivities: async (args: Record<string, unknown>) => {
            asked.push(args);
            return { data: entries };
          },
        },
      },
    })) as unknown as Parameters<typeof readBranchCreator>[2];
    expect(await readBranchCreator(CONTEXT, BRANCH, connect)).toBeNull();
    entries = [
      { actor: { login: "somebody" }, after: "c2" },
      { actor: { login: "earlier" }, after: "c1" },
    ];
    expect(await readBranchCreator(CONTEXT, BRANCH, connect)).toEqual({
      login: "somebody",
      sha: "c2",
    });
    expect(asked[0]).toMatchObject({ ref: BRANCH, activity_type: "branch_creation" });
  });
});
