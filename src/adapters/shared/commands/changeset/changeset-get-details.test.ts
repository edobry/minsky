/**
 * `changeset_get` with `details: true` on the default read binding (mt#5678):
 * an adapter built with no session provider must still return the diff.
 *
 * The Octokit is the real one, over a fake `fetch` that answers only the
 * endpoints a read needs and refuses every other request, so no run of this
 * file can reach GitHub.
 */

import { describe, expect, test } from "bun:test";
import { Octokit } from "@octokit/rest";
import { createChangesetService } from "@minsky/domain/changeset/index";
import { GitHubChangesetAdapter } from "@minsky/domain/changeset/adapters/github-adapter";
import { createChangesetGetExecutor } from "./changeset-commands";

const REPO_URL = "https://github.com/edobry/minsky";
const API = "https://api.github.com/repos/edobry/minsky";
const DIFF = "diff --git a/a.ts b/a.ts\n+added line\n";

function pullResponse(merged: boolean) {
  return {
    number: 42,
    title: "Test PR",
    body: "PR description",
    user: { login: "octocat" },
    state: merged ? "closed" : "open",
    draft: false,
    merged_at: merged ? "2026-07-23T19:09:35Z" : null,
    base: { ref: "main", sha: "base-sha" },
    head: { ref: "feature", sha: "head-sha" },
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-02T00:00:00Z",
    url: `${API}/pulls/42`,
    html_url: "https://github.com/edobry/minsky/pull/42",
    // More than one listFiles page would hold, so a count of fetched files is told apart.
    additions: 660,
    deletions: 80,
    changed_files: 120,
  };
}

/** The read path as production binds it: no session provider, no repository backend. */
function readBinding(options: { merged?: boolean } = {}) {
  const requests: string[] = [];
  const fakeFetch = async (url: string, init?: { headers?: Record<string, string> }) => {
    const path = url.split("?")[0] ?? url;
    const wantsDiff = (init?.headers?.accept ?? "").includes("diff");
    requests.push(`${wantsDiff ? "DIFF " : ""}${path.replace(API, "")}`);

    const json = (data: unknown, status = 200) =>
      new Response(JSON.stringify(data), {
        status,
        headers: { "content-type": "application/json" },
      });
    if (path === API) return json({});
    if (path === `${API}/pulls/42` && wantsDiff) {
      return new Response(DIFF, {
        headers: { "content-type": "application/vnd.github.v3.diff; charset=utf-8" },
      });
    }
    if (path === `${API}/pulls/42`) return json(pullResponse(options.merged ?? false));
    if (path === `${API}/pulls/999`) return json({ message: "Not Found" }, 404);
    if (/\/(pulls\/42\/(reviews|commits)|issues\/42\/comments)$/.test(path)) return json([]);
    throw new Error(`Unexpected request: ${url}`);
  };
  const octokit = new Octokit({
    request: { fetch: fakeFetch },
    log: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
  });

  const createService = async (repoUrl: string) => {
    const service = await createChangesetService(repoUrl);
    service.registerAdapterFactory({
      platform: "github-pr",
      canHandle: () => true,
      createAdapter: async (url) =>
        new GitHubChangesetAdapter(url, {}, { octokitOverride: octokit }),
    });
    return service;
  };

  const execute = createChangesetGetExecutor(createService);
  const get = (id: string, details: boolean) =>
    execute({ id, details, json: true, repo: REPO_URL });

  return { get, requests };
}

describe("changeset.get details without a session provider (mt#5678)", () => {
  for (const merged of [false, true]) {
    test(`returns identity, diff and statistics for ${merged ? "a merged" : "an open"} PR`, async () => {
      const { get } = readBinding({ merged });

      const result = await get("42", true);

      expect(result).toMatchObject({
        success: true,
        data: {
          id: "42",
          title: "Test PR",
          status: merged ? "merged" : "open",
          fullDiff: DIFF,
          diffStats: { filesChanged: 120, additions: 660, deletions: 80 },
        },
      });
    });
  }

  test("details false returns basic data without requesting a diff", async () => {
    const { get, requests } = readBinding();

    const result = await get("42", false);

    expect(result).toMatchObject({ success: true, data: { id: "42", title: "Test PR" } });
    expect(result.data).not.toHaveProperty("fullDiff");
    expect(requests.filter((r) => r.startsWith("DIFF "))).toEqual([]);
  });

  for (const details of [false, true]) {
    test(`an unknown ID reports missing with details ${details}`, async () => {
      const { get } = readBinding();

      const result = await get("999", details);

      expect(result.success).toBe(false);
      expect(result.error).toContain("Changeset not found: 999");
    });
  }
});
