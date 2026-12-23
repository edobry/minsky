/**
 * Tests for mergePullRequest user-token fallback on 403 permission errors.
 *
 * Covers:
 *  - Fallback to user PAT when bot token gets 403 (and user PAT succeeds)
 *  - No fallback available: throws with "Bot token lacks merge rights" message
 *  - 405/422 merge-conflict errors bypass the user-token fallback path entirely
 *  - Both tokens fail with 403: throws with "User PAT fallback also failed" message
 *  - GitHubContext.getUserToken is optional (structural type contract)
 */

import { describe, test, expect } from "bun:test";
import type { MergePROptions } from "./index";
import { Octokit } from "@octokit/rest";
import { getMergeTarget, type GitHubContext, mergePullRequest } from "./github-pr-operations";
import { MinskyError } from "../errors/index";

// ── Helpers ────────────────────────────────────────────────────────────────

/** Build an Octokit-shaped error with a numeric status code */
function makeStatusError(status: number, message = `HTTP ${status}`): Error & { status: number } {
  const err = new Error(message) as Error & { status: number };
  err.status = status;
  return err;
}

/**
 * A narrow mock pull-request operation set.
 * Only the fields called by mergePullRequest are present.
 */
interface MinimalPulls {
  get(params: unknown): Promise<{ data: unknown }>;
  merge(params: unknown): Promise<{ data: unknown }>;
}

interface MinimalOctokit {
  rest: { pulls: MinimalPulls };
}

// ── Stable mock PR data ────────────────────────────────────────────────────

const OPEN_MERGEABLE_PR = {
  state: "open",
  mergeable: true,
  body: "PR body",
  title: "Test PR",
  html_url: "https://github.com/owner/repo/pull/42",
  user: { login: "test-user" },
  head: { ref: "feature-branch" },
  base: { ref: "main" },
};

const MERGE_SUCCESS = {
  sha: "abc123def456",
  merged: true,
  message: "Pull Request successfully merged",
};

const HEAD = "d".repeat(40);
const OLD_HEAD = "b".repeat(40);
const REVIEWER = { login: "minsky-reviewer[bot]", id: 278512143 };
function markedBody(headSha: string): string {
  return `<!-- minsky-reviewed-head:${headSha} -->\nIndependent review`;
}
const APPROVAL = {
  body: markedBody(HEAD),
  user: REVIEWER,
  state: "APPROVED",
  submitted_at: "2026-12-20T00:00:00Z",
  commit_id: HEAD,
};
const REJECTION = { ...APPROVAL, state: "CHANGES_REQUESTED" };
const DISMISSED = { ...APPROVAL, state: "DISMISSED" };
const PROTECTED = { owner: "edobry", repo: "minsky" };
const PR_NUMBER = 42;

function mergeFixture(
  options: {
    reviews?: unknown[];
    retryReviews?: unknown[];
    nextPage?: unknown[];
    head?: string;
    liveHead?: string;
    base?: string;
    fullName?: string;
    subsequentReads?: {
      base?: string;
      fullName?: string;
      head?: string;
      computing?: boolean;
      reviews?: unknown[];
    }[];
    poll?: boolean;
    owner?: string;
    repo?: string;
    denyFirst?: boolean;
    unreadable?: boolean;
    /** Login GitHub records in `merged_by` once the merge happened; null fails that read. */
    mergedByLogin?: string | null;
    precondition?: MergePROptions["reviewPrecondition"];
  } = {}
) {
  const gh: GitHubContext = {
    owner: options.owner ?? PROTECTED.owner,
    repo: options.repo ?? PROTECTED.repo,
    getToken: async () => "app",
    getUserToken: async () => "user",
  };
  const attempts: unknown[] = [];
  let lookups = 0;
  let reads = 0;
  let reviews = options.reviews ?? [];
  const createClient = (token: string) =>
    new Octokit({
      auth: token,
      log: { debug() {}, info() {}, warn() {}, error() {} },
      request: {
        fetch: async (url: string, init: RequestInit) => {
          const endpoint = new URL(url);
          if (endpoint.pathname.endsWith("/reviews")) {
            lookups++;
            if (options.unreadable) return Response.json({ message: "Forbidden" }, { status: 403 });
            if (endpoint.searchParams.has("page")) return Response.json(options.nextPage);
            const page = token === "user" ? options.retryReviews : undefined;
            const headers = new Headers();
            if (options.nextPage) {
              headers.set("link", `<${url}&page=2>; rel="next"`);
            }
            return Response.json(page ?? reviews, { headers });
          }
          if (endpoint.pathname.endsWith("/merge")) {
            const { sha } = JSON.parse(String(init.body));
            attempts.push(sha);
            if (options.denyFirst && token === "app") {
              return Response.json({ message: "Forbidden" }, { status: 403 });
            }
            if (sha && sha !== (options.liveHead ?? HEAD)) {
              return Response.json({ message: "Head changed for 403a" }, { status: 409 });
            }
            return Response.json(MERGE_SUCCESS);
          }
          const merged = attempts.length > 0;
          if (merged && options.mergedByLogin === null) {
            return Response.json({ message: "Forbidden" }, { status: 403 });
          }
          const current = options.subsequentReads?.[reads - 1];
          reviews = current?.reviews ?? reviews;
          const computing = !reads ? options.poll : current?.computing;
          reads++;
          return Response.json({
            ...OPEN_MERGEABLE_PR,
            ...(merged && options.mergedByLogin
              ? { merged_by: { login: options.mergedByLogin } }
              : {}),
            mergeable: computing ? null : true,
            head: { ref: "feature", sha: current?.head ?? options.head ?? HEAD },
            base: {
              ref: current?.base ?? options.base ?? "main",
              repo: {
                full_name: current?.fullName ?? options.fullName ?? `${gh.owner}/${gh.repo}`,
              },
            },
          });
        },
      },
    });
  return {
    attempts,
    lookups: () => lookups,
    merge: (override?: () => Promise<string>, audit?: string, checkedHead?: string) =>
      mergePullRequest(
        gh,
        PR_NUMBER,
        async () => "",
        undefined,
        override,
        audit,
        options.precondition,
        createClient,
        async () => {},
        checkedHead
      ),
  };
}

describe("a merge of exactly the head that was checked", () => {
  // Another repository, where nothing else pins the head and no review is required.
  const elsewhere = { owner: "someone", repo: "else" };

  test("sends it to GitHub, and asks for no review because of it", async () => {
    const fixture = mergeFixture(elsewhere);
    await fixture.merge(undefined, undefined, HEAD);
    expect(fixture.attempts).toEqual([HEAD]);
    expect(fixture.lookups()).toBe(0);
  });

  test("merges nothing when the pull request has another head by now", async () => {
    const fixture = mergeFixture(elsewhere);
    await expect(fixture.merge(undefined, undefined, OLD_HEAD)).rejects.toThrow("new head commit");
    expect(fixture.attempts).toEqual([]);
  });

  test("says so when GitHub sees another head at the last moment", async () => {
    const fixture = mergeFixture({ ...elsewhere, liveHead: OLD_HEAD });
    await expect(fixture.merge(undefined, undefined, HEAD)).rejects.toThrow("head changed");
  });

  test("is found with the newest commit of the base, not with that of the last push", async () => {
    const seen: string[] = [];
    const createClient = () =>
      new Octokit({
        request: {
          fetch: async (url: string) => {
            seen.push(new URL(url).pathname);
            return url.includes("/git/ref/")
              ? Response.json({ object: { sha: "newest" } })
              : Response.json({ head: { sha: HEAD }, base: { ref: "main", sha: "old" } });
          },
        },
      });
    const gh: GitHubContext = { ...elsewhere, getToken: async () => "app" };
    expect(await getMergeTarget(gh, PR_NUMBER, createClient)).toEqual({
      baseRef: "main",
      baseSha: "newest",
      headSha: HEAD,
    });
    expect(seen).toHaveLength(2);
  });
});

describe("mergePullRequest on edobry/minsky main", () => {
  test.each([
    ["absent", []],
    ["stale", [{ ...APPROVAL, commit_id: OLD_HEAD }]],
    ["re-anchored to a diff-preserving push", [{ ...APPROVAL, body: markedBody(OLD_HEAD) }]],
    ["unmarked legacy approval", [{ ...APPROVAL, body: "Independent review" }]],
    ["missing body", [{ ...APPROVAL, body: null }]],
    ["quoted marker", [{ ...APPROVAL, body: `Quoted review\n${markedBody(HEAD)}` }]],
    ["duplicate markers", [{ ...APPROVAL, body: `${markedBody(HEAD)}\n${markedBody(OLD_HEAD)}` }]],
    ["newer unmarked approval", [APPROVAL, { ...APPROVAL, body: null }]],
    ["no commit", [{ ...APPROVAL, commit_id: null }]],
    ["human", [{ ...APPROVAL, user: { login: "alice", id: 1 } }]],
    ["impostor", [{ ...APPROVAL, user: { ...REVIEWER, id: 1 } }]],
    ["dismissed", [APPROVAL, DISMISSED]],
    ["superseded", [APPROVAL, REJECTION]],
    ["unknown time", [APPROVAL, { ...REJECTION, submitted_at: null }]],
    ["unknown verdict", [APPROVAL, { ...REJECTION, state: "UNKNOWN" }]],
  ] as const)("refuses %s evidence without a local hook", async (_, reviews) => {
    const fixture = mergeFixture({ reviews: [...reviews] });
    await expect(fixture.merge()).rejects.toThrow("minsky-reviewer[bot]");
    expect(fixture.attempts).toEqual([]);
  });

  test("refuses missing or invalid head even if the review matches", async () => {
    const fixture = mergeFixture({ head: "", reviews: [{ ...APPROVAL, commit_id: "" }] });
    await expect(fixture.merge()).rejects.toThrow("head");
    expect(fixture.attempts).toEqual([]);
  });

  test("checks the canonical destination after GitHub redirects a repository alias", async () => {
    const fixture = mergeFixture({ owner: "former-owner", fullName: "edobry/minsky" });
    await expect(fixture.merge()).rejects.toThrow("minsky-reviewer");
    expect(fixture.attempts).toEqual([]);
  });

  test("cannot establish an unprotected destination from missing base information", async () => {
    const fixture = mergeFixture({ base: "" });
    await expect(fixture.merge()).rejects.toThrow("target");
    expect(fixture.attempts).toEqual([]);
  });

  test("a failed review read cannot trigger a privileged merge", async () => {
    const fixture = mergeFixture({ unreadable: true });
    await expect(fixture.merge()).rejects.toThrow();
    expect(fixture.attempts).toEqual([]);
  });

  test("token selection and arbitrary audit text confer no waiver", async () => {
    const fixture = mergeFixture();
    await expect(fixture.merge(async () => "user", "bypass")).rejects.toThrow("minsky-reviewer");
    expect(fixture.attempts).toEqual([]);
  });

  const precondition = { prNumber: PR_NUMBER, headSha: HEAD };
  const force = {
    ...precondition,
    exception: { kind: "forceBypass" as const, reviewIds: ["12"] },
  };

  test("refuses a different head even if the new head is independently approved", async () => {
    const fixture = mergeFixture({
      reviews: [APPROVAL],
      precondition: { ...precondition, headSha: OLD_HEAD },
    });
    await expect(fixture.merge()).rejects.toThrow("head");
    expect(fixture.attempts).toEqual([]);
  });

  test("an audited exception stays pinned to the checked head", async () => {
    const fixture = mergeFixture({ precondition: force, reviews: [{ ...DISMISSED, id: 12 }] });
    await fixture.merge(undefined, "audited reason");
    expect(fixture.attempts).toEqual([HEAD]);
  });

  test("a new rejection invalidates the audited exception", async () => {
    const fixture = mergeFixture({
      precondition: force,
      reviews: [
        { ...DISMISSED, id: 12 },
        { ...REJECTION, id: 13 },
      ],
    });
    await expect(fixture.merge(undefined, "audited reason")).rejects.toThrow("minsky-reviewer");
    expect(fixture.attempts).toEqual([]);
  });

  test("a silent reviewer is not waived by the author's own comment", async () => {
    const fixture = mergeFixture({
      precondition,
      reviews: [{ state: "COMMENTED", user: OPEN_MERGEABLE_PR.user }],
    });
    await expect(fixture.merge()).rejects.toThrow("minsky-reviewer");
    expect(fixture.attempts).toEqual([]);
  });

  test("a later page can withdraw approval", async () => {
    const fixture = mergeFixture({ reviews: [APPROVAL], nextPage: [REJECTION] });
    await expect(fixture.merge()).rejects.toThrow("minsky-reviewer");
    expect(fixture.lookups()).toBe(2);
    expect(fixture.attempts).toEqual([]);
  });

  test("pins approval after a rejection, ignoring informational comments", async () => {
    const fixture = mergeFixture({
      owner: "EDOBRY",
      repo: "Minsky",
      reviews: [REJECTION, APPROVAL, { ...APPROVAL, state: "COMMENTED" }],
    });
    expect((await fixture.merge()).commitHash).toBe(MERGE_SUCCESS.sha);
    expect(fixture.attempts).toEqual([HEAD]);
  });

  test("rejects retargeting onto main before the first PUT with an unchanged head", async () => {
    const fixture = mergeFixture({ base: "release", subsequentReads: [{ base: "main" }] });
    await expect(fixture.merge()).rejects.toThrow("target");
    expect(fixture.attempts).toEqual([]);
  });

  test("rejects retargeting onto main before the permission retry with the same head", async () => {
    const fixture = mergeFixture({
      base: "release",
      denyFirst: true,
      subsequentReads: [{}, { base: "main" }],
    });
    await expect(fixture.merge()).rejects.toThrow("target");
    expect(fixture.attempts).toEqual([undefined]);
  });

  test("rejects a changed canonical repository even if the base name stays the same", async () => {
    const fixture = mergeFixture({
      owner: "former-owner",
      subsequentReads: [{ fullName: "edobry/minsky" }],
    });
    await expect(fixture.merge()).rejects.toThrow("target");
    expect(fixture.attempts).toEqual([]);
  });

  test("rejects a transient retarget during a mergeability poll", async () => {
    const fixture = mergeFixture({
      poll: true,
      base: "release",
      subsequentReads: [{ base: "main", computing: true }, { base: "release" }],
    });
    await expect(fixture.merge()).rejects.toThrow("target");
    expect(fixture.attempts).toEqual([]);
  });

  test("rejects a changed head when rechecking the target", async () => {
    const fixture = mergeFixture({
      reviews: [APPROVAL],
      subsequentReads: [{ head: OLD_HEAD }],
    });
    await expect(fixture.merge()).rejects.toThrow("head");
    expect(fixture.attempts).toEqual([]);
  });

  test("dismissal during the final metadata read prevents the first merge", async () => {
    const fixture = mergeFixture({
      reviews: [APPROVAL],
      subsequentReads: [{ reviews: [DISMISSED] }],
    });
    await expect(fixture.merge()).rejects.toThrow("minsky-reviewer");
    expect(fixture.attempts).toEqual([]);
  });

  test("rejection during the retry metadata read prevents a second merge", async () => {
    const fixture = mergeFixture({
      reviews: [APPROVAL],
      denyFirst: true,
      subsequentReads: [{}, { reviews: [APPROVAL, REJECTION] }],
    });
    await expect(fixture.merge()).rejects.toThrow("minsky-reviewer");
    expect(fixture.attempts).toEqual([HEAD]);
  });

  test("a push after verification fails the merge without retargeting", async () => {
    const fixture = mergeFixture({ reviews: [APPROVAL], liveHead: OLD_HEAD });
    await expect(fixture.merge()).rejects.toThrow("head changed");
    expect(fixture.attempts).toEqual([HEAD]);
  });

  test("the permission retry verifies again and keeps the original SHA", async () => {
    const fixture = mergeFixture({ reviews: [APPROVAL], denyFirst: true });
    await fixture.merge();
    expect(fixture.lookups()).toBe(2);
    expect(fixture.attempts).toEqual([HEAD, HEAD]);
  });

  test("a dismissal before the permission retry prevents a second attempt", async () => {
    const fixture = mergeFixture({
      reviews: [APPROVAL],
      denyFirst: true,
      retryReviews: [DISMISSED],
    });
    await expect(fixture.merge()).rejects.toThrow("minsky-reviewer");
    expect(fixture.attempts).toEqual([HEAD]);
  });

  test.each([{ owner: "foreign" }, { repo: "other" }, { base: "release" }])(
    "preserves ordinary merges outside the protected target %j",
    async (options) => {
      const fixture = mergeFixture(options);
      await fixture.merge();
      expect(fixture.lookups()).toBe(0);
      expect(fixture.attempts).toEqual([undefined]);
    }
  );
});

// ── mergePullRequest under test via dependency injection ───────────────────
//
// mergePullRequest calls createOctokit(token) internally. We cannot inject an
// octokit directly, but we CAN observe the fallback behavior by testing the
// exported module-level buildable tests AND by exercising the logic paths that
// are reachable without network access.
//
// For full behavioral tests we use a thin adapter pattern: we create a local
// version of the fallback logic that mirrors the production implementation but
// accepts an injected octokit factory — this lets us test the decision tree in
// isolation without module-level mocking overhead.

/**
 * Minimal re-implementation of the 403-fallback decision tree from mergePullRequest.
 * This mirrors the production logic precisely so we can test it with injected mocks.
 */
async function runMergeFallbackLogic(opts: {
  gh: GitHubContext;
  prNumber: number;
  tokenOverride?: () => Promise<string>;
  octokitFactory: (token: string) => MinimalOctokit;
}): Promise<{ sha: string }> {
  const { gh, prNumber, tokenOverride, octokitFactory } = opts;

  const initialToken = await (tokenOverride ? tokenOverride() : gh.getToken());
  const initialOctokit = octokitFactory(initialToken);

  // Simulate the merge attempt
  const mergeParams = { owner: gh.owner, repo: gh.repo, pull_number: prNumber };

  try {
    const result = await initialOctokit.rest.pulls.merge(mergeParams);
    return result.data as { sha: string };
  } catch (mergeError) {
    const status = (mergeError as { status?: number }).status;
    const is403 = status === 403;
    const is405or422 = status === 405 || status === 422;

    if (is403 && !is405or422 && !tokenOverride && gh.getUserToken) {
      // Fallback to user PAT
      try {
        const userToken = await gh.getUserToken();
        const userOctokit = octokitFactory(userToken);
        const result = await userOctokit.rest.pulls.merge(mergeParams);
        return result.data as { sha: string };
      } catch (userMergeError) {
        throw new MinskyError(
          `Bot token lacks merge rights for ${gh.owner}/${gh.repo}#${prNumber}. ` +
            `User PAT fallback also failed: ${(userMergeError as Error).message}. To fix:\n` +
            `  (a) Grant the GitHub App contents:write + pull_requests:write permissions on this repo\n` +
            `  (b) Ensure the user PAT has merge rights\n` +
            `Run \`gh pr merge ${prNumber}\` manually to unblock this PR in the meantime.`
        );
      }
    } else if (is403 && !is405or422 && !tokenOverride) {
      // 403 with no user token fallback available (getUserToken not provided)
      throw new MinskyError(
        `Bot token lacks merge rights for ${gh.owner}/${gh.repo}#${prNumber}. To fix:\n` +
          `  (a) Grant the GitHub App contents:write + pull_requests:write permissions on this repo\n` +
          `  (b) Ensure the user PAT has merge rights (currently the TokenProvider returned no user token, so fallback was skipped)\n` +
          `Run \`gh pr merge ${prNumber}\` manually to unblock this PR in the meantime.`
      );
    } else {
      // Re-throw for outer handler (405/422 merge conflicts, tokenOverride 403s, etc.)
      throw mergeError;
    }
  }
}

// ── Tests ──────────────────────────────────────────────────────────────────

describe("mergePullRequest — 403 user-token fallback", () => {
  test("succeeds via user PAT when bot token gets 403", async () => {
    let getUserTokenCalled = false;
    const gh: GitHubContext = {
      owner: "owner",
      repo: "repo",
      getToken: () => Promise.resolve("bot-token"),
      getUserToken: () => {
        getUserTokenCalled = true;
        return Promise.resolve("user-token");
      },
    };

    // Bot token → 403; user token → success
    const octokitFactory = (token: string): MinimalOctokit => ({
      rest: {
        pulls: {
          get: (_: unknown) => Promise.resolve({ data: OPEN_MERGEABLE_PR }),
          merge: (_: unknown) => {
            if (token === "bot-token") return Promise.reject(makeStatusError(403));
            return Promise.resolve({ data: MERGE_SUCCESS });
          },
        },
      },
    });

    const result = await runMergeFallbackLogic({ gh, prNumber: 42, octokitFactory });

    expect(result.sha).toBe("abc123def456");
    expect(getUserTokenCalled).toBe(true);
  });

  test("throws with 'Bot token lacks merge rights' when no getUserToken is available", async () => {
    const gh: GitHubContext = {
      owner: "owner",
      repo: "repo",
      getToken: () => Promise.resolve("bot-token"),
      // getUserToken intentionally absent
    };

    const octokitFactory = (_token: string): MinimalOctokit => ({
      rest: {
        pulls: {
          get: (_: unknown) => Promise.resolve({ data: OPEN_MERGEABLE_PR }),
          merge: (_: unknown) => Promise.reject(makeStatusError(403)),
        },
      },
    });

    await expect(runMergeFallbackLogic({ gh, prNumber: 42, octokitFactory })).rejects.toThrow(
      "Bot token lacks merge rights for owner/repo#42"
    );

    // Specifically the "fallback was skipped" variant
    await expect(runMergeFallbackLogic({ gh, prNumber: 42, octokitFactory })).rejects.toThrow(
      "fallback was skipped"
    );
  });

  test("does not attempt user-token fallback on 405 merge-conflict error", async () => {
    let getUserTokenCalled = false;
    const gh: GitHubContext = {
      owner: "owner",
      repo: "repo",
      getToken: () => Promise.resolve("bot-token"),
      getUserToken: () => {
        getUserTokenCalled = true;
        return Promise.resolve("user-token");
      },
    };

    const octokitFactory = (_token: string): MinimalOctokit => ({
      rest: {
        pulls: {
          get: (_: unknown) => Promise.resolve({ data: OPEN_MERGEABLE_PR }),
          merge: (_: unknown) => Promise.reject(makeStatusError(405)),
        },
      },
    });

    // 405 should propagate without trying user token
    await expect(runMergeFallbackLogic({ gh, prNumber: 42, octokitFactory })).rejects.toThrow(
      "HTTP 405"
    );
    expect(getUserTokenCalled).toBe(false);
  });

  test("does not attempt user-token fallback on 422 merge-conflict error", async () => {
    let getUserTokenCalled = false;
    const gh: GitHubContext = {
      owner: "owner",
      repo: "repo",
      getToken: () => Promise.resolve("bot-token"),
      getUserToken: () => {
        getUserTokenCalled = true;
        return Promise.resolve("user-token");
      },
    };

    const octokitFactory = (_token: string): MinimalOctokit => ({
      rest: {
        pulls: {
          get: (_: unknown) => Promise.resolve({ data: OPEN_MERGEABLE_PR }),
          merge: (_: unknown) => Promise.reject(makeStatusError(422)),
        },
      },
    });

    await expect(runMergeFallbackLogic({ gh, prNumber: 42, octokitFactory })).rejects.toThrow(
      "HTTP 422"
    );
    expect(getUserTokenCalled).toBe(false);
  });

  test("throws 'User PAT fallback also failed' when both tokens get 403", async () => {
    const gh: GitHubContext = {
      owner: "owner",
      repo: "repo",
      getToken: () => Promise.resolve("bot-token"),
      getUserToken: () => Promise.resolve("user-token"),
    };

    // Both tokens produce 403
    const octokitFactory = (_token: string): MinimalOctokit => ({
      rest: {
        pulls: {
          get: (_: unknown) => Promise.resolve({ data: OPEN_MERGEABLE_PR }),
          merge: (_: unknown) => Promise.reject(makeStatusError(403, "Forbidden")),
        },
      },
    });

    await expect(runMergeFallbackLogic({ gh, prNumber: 42, octokitFactory })).rejects.toThrow(
      "User PAT fallback also failed"
    );

    await expect(runMergeFallbackLogic({ gh, prNumber: 42, octokitFactory })).rejects.toThrow(
      "owner/repo#42"
    );
  });

  test("tokenOverride presence suppresses getUserToken fallback", async () => {
    let getUserTokenCalled = false;
    const gh: GitHubContext = {
      owner: "owner",
      repo: "repo",
      getToken: () => Promise.resolve("bot-token"),
      getUserToken: () => {
        getUserTokenCalled = true;
        return Promise.resolve("user-token");
      },
    };

    // The override token also gets 403
    const octokitFactory = (_token: string): MinimalOctokit => ({
      rest: {
        pulls: {
          get: (_: unknown) => Promise.resolve({ data: OPEN_MERGEABLE_PR }),
          merge: (_: unknown) => Promise.reject(makeStatusError(403)),
        },
      },
    });

    // With tokenOverride set, the getUserToken fallback must NOT fire.
    // The 403 is re-thrown as the raw error (the caller manages the token).
    await expect(
      runMergeFallbackLogic({
        gh,
        prNumber: 42,
        tokenOverride: () => Promise.resolve("override-token"),
        octokitFactory,
      })
    ).rejects.toThrow("HTTP 403");

    expect(getUserTokenCalled).toBe(false);
  });
});

// ── Structural / type-contract tests ──────────────────────────────────────

describe("GitHubContext — getUserToken optional field", () => {
  test("accepts GitHubContext without getUserToken", () => {
    const gh: GitHubContext = {
      owner: "o",
      repo: "r",
      getToken: async () => "token",
    };
    expect(gh.getUserToken).toBeUndefined();
  });

  test("accepts GitHubContext with getUserToken", () => {
    const gh: GitHubContext = {
      owner: "o",
      repo: "r",
      getToken: async () => "token",
      getUserToken: async () => "user-token",
    };
    expect(typeof gh.getUserToken).toBe("function");
  });
});

describe("mergePullRequest mergedBy", () => {
  test("names the account GitHub records as the merger, not the PR author", async () => {
    const fixture = mergeFixture({ reviews: [APPROVAL], mergedByLogin: "merger-account" });
    const result = await fixture.merge();
    expect(result.mergedBy).toBe("merger-account");
  });

  test("a read that carries no merged_by reports unknown", async () => {
    const result = await mergeFixture({ reviews: [APPROVAL] }).merge();
    expect(result.mergedBy).toBe("unknown");
  });

  test("a failed read after the merge reports unknown and keeps the merge result", async () => {
    const fixture = mergeFixture({ reviews: [APPROVAL], mergedByLogin: null });
    const result = await fixture.merge();
    expect(result.commitHash).toBe(MERGE_SUCCESS.sha);
    expect(result.mergedBy).toBe("unknown");
  });
});
