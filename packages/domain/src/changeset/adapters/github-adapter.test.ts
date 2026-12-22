/**
 * Regression tests for mt#1430 — `changeset_list`/`changeset_search`/`get`/`info`
 * threw "GitHubChangesetAdapter requires sessionProvider in deps" because the
 * adapter required `deps.sessionProvider` EAGERLY at construction, while the
 * factory (`GitHubChangesetAdapterFactory.createAdapter`) constructs it with no
 * deps. Read operations (list/search/get) use Octokit directly and never need a
 * sessionProvider; only the mutation methods do. The fix makes the dependency
 * lazy: construction succeeds without a provider, and the "requires sessionProvider"
 * error is raised only if a session-dependent operation actually runs.
 *
 * These tests avoid the network (Octokit) by exercising construction and the
 * private session-provider resolver directly.
 */

import { describe, expect, test } from "bun:test";

import { GitHubChangesetAdapter, GitHubChangesetAdapterFactory } from "./github-adapter";
import type { SessionProviderInterface } from "../../session/index";
import { MinskyError } from "../../errors/index";
import type { Octokit } from "@octokit/rest";

const REPO_URL = "https://github.com/edobry/minsky";

/** Minimal stand-in; only stored/returned by the resolver, never invoked here. */
const FAKE_SESSION_PROVIDER = { __brand: "fake" } as unknown as SessionProviderInterface;

describe("GitHubChangesetAdapter sessionProvider (mt#1430)", () => {
  test("constructs WITHOUT a sessionProvider (regression — previously threw)", () => {
    expect(() => new GitHubChangesetAdapter(REPO_URL)).not.toThrow();
    expect(() => new GitHubChangesetAdapter(REPO_URL, {})).not.toThrow();
  });

  test("constructs WITH a sessionProvider", () => {
    expect(
      () => new GitHubChangesetAdapter(REPO_URL, {}, { sessionProvider: FAKE_SESSION_PROVIDER })
    ).not.toThrow();
  });

  test("the factory's createAdapter no longer throws (the actual broken path)", async () => {
    const factory = new GitHubChangesetAdapterFactory();
    const adapter = await factory.createAdapter(REPO_URL);
    expect(adapter.platform).toBe("github-pr");
  });

  test("a session-dependent operation errors clearly when no provider was given", async () => {
    const adapter = new GitHubChangesetAdapter(REPO_URL, {});
    // White-box: reach the private resolver a mutation method would call.
    const getSessionProvider = (
      adapter as unknown as { getSessionProvider: () => Promise<SessionProviderInterface> }
    ).getSessionProvider.bind(adapter);
    await expect(getSessionProvider()).rejects.toThrow(MinskyError);
    await expect(getSessionProvider()).rejects.toThrow(/requires a sessionProvider/i);
  });

  test("a session-dependent operation resolves the injected provider", async () => {
    const adapter = new GitHubChangesetAdapter(
      REPO_URL,
      {},
      { sessionProvider: FAKE_SESSION_PROVIDER }
    );
    const getSessionProvider = (
      adapter as unknown as { getSessionProvider: () => Promise<SessionProviderInterface> }
    ).getSessionProvider.bind(adapter);
    await expect(getSessionProvider()).resolves.toBe(FAKE_SESSION_PROVIDER);
  });

  test("a mutation method errors with a clear MinskyError (not a TypeError) without a provider (R1)", async () => {
    const adapter = new GitHubChangesetAdapter(REPO_URL, {});
    // create() -> ensureRepositoryBackend() -> getSessionProvider() throws the clear
    // error BEFORE any network, so callers never hit the opaque
    // "Cannot read properties of undefined (reading 'pr')" TypeError.
    const create = () =>
      adapter.create({
        title: "t",
        description: "d",
        targetBranch: "main",
      } as unknown as Parameters<GitHubChangesetAdapter["create"]>[0]);
    await expect(create()).rejects.toThrow(MinskyError);
    await expect(create()).rejects.toThrow(/requires a sessionProvider/i);
  });
});

/**
 * A fake Octokit that records every endpoint it is asked for. `pullCount` PRs are
 * returned by the list request; every per-PR endpoint returns nothing.
 */
function recordingOctokit(pullCount: number) {
  const calls: string[] = [];
  const listArgs: Array<Record<string, unknown>> = [];
  const pulls = Array.from({ length: pullCount }, (_, index) => ({
    number: index + 1,
    title: `PR ${index + 1}`,
    body: "a long description",
    state: "open",
    draft: index === 1,
    merged_at: null,
    user: { login: index === 0 ? "dependabot[bot]" : "someone" },
    base: { ref: "main", sha: "base" },
    head: { ref: `branch-${index + 1}`, sha: "head" },
    url: "https://api.github.com/pr",
    html_url: "https://github.com/pr",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-02T00:00:00Z",
  }));
  const endpoint = (name: string, data: unknown) => async (args: Record<string, unknown>) => {
    calls.push(name);
    if (name === "pulls.list") listArgs.push(args);
    return { data };
  };
  const octokit = {
    rest: {
      pulls: {
        list: endpoint("pulls.list", pulls),
        listReviews: endpoint("pulls.listReviews", []),
        listCommentsForReview: endpoint("pulls.listCommentsForReview", []),
        listCommits: endpoint("pulls.listCommits", []),
      },
      issues: { listComments: endpoint("issues.listComments", []) },
    },
  } as unknown as Octokit;
  return { octokit, calls, listArgs };
}

function adapterWith(octokit: Octokit) {
  return new GitHubChangesetAdapter(
    REPO_URL,
    {},
    { octokitOverride: octokit, githubConfigSource: () => null }
  );
}

describe("GitHubChangesetAdapter.listSummaries (mt#5772)", () => {
  test("makes one PR list request and no review, comment or commit request", async () => {
    const { octokit, calls } = recordingOctokit(3);
    const result = await adapterWith(octokit).listSummaries({ status: "open" });

    expect(calls).toEqual(["pulls.list"]);
    expect(result.truncated).toBe(false);
    expect(result.rows).toHaveLength(3);
    expect(result.rows[0]).toEqual({
      id: "1",
      title: "PR 1",
      status: "open",
      sourceBranch: "branch-1",
      targetBranch: "main",
      author: "dependabot[bot]",
      updatedAt: "2026-01-02T00:00:00Z",
    });
    expect(result.rows[1]?.status).toBe("draft");
  });

  test("the default list still requests reviews, comments and commits per PR", async () => {
    const { octokit, calls } = recordingOctokit(2);
    await adapterWith(octokit).list({ status: "open" });

    for (const name of ["pulls.listReviews", "issues.listComments", "pulls.listCommits"]) {
      expect(calls.filter((call) => call === name)).toHaveLength(2);
    }
  });

  test("asks for 100 by default, and reports a list that fills the limit", async () => {
    const full = recordingOctokit(2);
    const cut = await adapterWith(full.octokit).listSummaries({ limit: 2 });
    expect(cut.truncated).toBe(true);
    expect(cut.limit).toBe(2);

    const open = recordingOctokit(2);
    const whole = await adapterWith(open.octokit).listSummaries();
    expect(open.listArgs[0]?.per_page).toBe(100);
    expect(whole.truncated).toBe(false);
  });

  test("a limit above GitHub's page size is reported as the page size", async () => {
    const { octokit, listArgs } = recordingOctokit(100);
    const result = await adapterWith(octokit).listSummaries({ limit: 500 });
    expect(listArgs[0]?.per_page).toBe(100);
    expect(result.limit).toBe(100);
    expect(result.truncated).toBe(true);
  });

  test("a client-side filter does not hide that the fetched page was full", async () => {
    const { octokit } = recordingOctokit(3);
    const result = await adapterWith(octokit).listSummaries({
      limit: 3,
      author: "dependabot[bot]",
    });
    expect(result.rows).toHaveLength(1);
    expect(result.truncated).toBe(true);
  });
});
