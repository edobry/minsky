import { describe, expect, test } from "bun:test";
import express from "express";
import { createPassLoader } from "../reviewer-history/passes";
import { createQueueListGate } from "./reviewer-history";
import { createProjectScopeMiddleware } from "../project-scope";
import { ALL_PROJECTS } from "@minsky/domain/project/scope";
import {
  MINSKY_REVIEWER_USER_ID,
  reviewerHeadMarker,
} from "@minsky/domain/repository/review-verdict";
import {
  mountReviewerQueueRoutes,
  ProjectRegistryUnavailable,
  readQueue,
  readQueueDetail,
  type QueueSources,
} from "./reviewer-queue";

const slug = "team/example";
const scope = "project-id";
const otherSlug = "team/other";
const sha = "a".repeat(40);
const old = "b".repeat(40);
const now = Date.parse("2026-12-01T12:00:00Z");
const minute = 60_000;
const queueFreshMs = 15_000;
const at = (minutes: number) => new Date(now - minutes * minute).toISOString();
const key = { owner: "team", repo: "example", pr: 7, sha };
const selector = { project: slug };
const detail = { ...selector, repository: slug, pr: key.pr, sha };
const project = { slug, id: scope, repoUrl: null };
const actor = { __typename: "Bot", login: "minsky-reviewer", databaseId: MINSKY_REVIEWER_USER_ID };
const url = "https://github.com/team/example/pull/7";
const posted = {
  state: "APPROVED",
  body: reviewerHeadMarker(sha),
  submittedAt: at(5),
  commit: { oid: sha },
  author: actor,
  url: `${url}#pullrequestreview-1`,
};
const pull = {
  number: key.pr,
  title: "Update tests",
  headRefName: "feature",
  headRefOid: sha,
  isDraft: false,
  createdAt: at(60),
  updatedAt: at(4),
  reviews: { nodes: [] as (typeof posted)[], pageInfo: { hasPreviousPage: false } },
};
const review = (...nodes: (typeof posted)[]) => ({
  ...pull,
  reviews: { ...pull.reviews, nodes },
});

function list(nodes: unknown[], nameWithOwner = slug, more = false, endCursor?: string) {
  const pageInfo = { hasNextPage: more, endCursor };
  return { repository: { nameWithOwner, pullRequests: { nodes, pageInfo } } };
}

const empty = {
  ...key,
  acquired: null,
  expires: null,
  failure: null,
  failures: null,
  circuit: null,
  delivery: null,
  outcome: null,
  deliveries: null,
  duplicates: 0,
  latest_delivery: null,
  since: null,
  iteration: null,
  findings: [],
};

function sources(nodes: unknown[], evidence: Record<string, unknown> = {}): QueueSources {
  return {
    projects: async () => [project],
    defaultRepo: async () => null,
    github: async () => async () => list(nodes),
    checks: async () => null,
    query: async () => async () => [{ ...empty, ...evidence }],
  };
}

// One empty activity record per requested head, however many pages supplied them.
const echoKeys: QueueSources["query"] = async () => async (_sql, params) => {
  const keys = JSON.parse(String(params?.[0])) as Record<string, unknown>[];
  return keys.map((item) => ({ ...empty, ...item }));
};

async function queue(deps: QueueSources) {
  return readQueue(selector, scope, deps, now);
}

async function withRoute(
  deps: QueueSources,
  run: (get: (params: string) => Promise<Response>) => Promise<void>,
  resolve: express.RequestHandler = (req, _res, next) => {
    req.projectScope = req.query.project === slug ? scope : ALL_PROJECTS;
    next();
  },
  runList?: ReturnType<typeof createQueueListGate>
) {
  const app = express();
  app.use(resolve);
  mountReviewerQueueRoutes(app, deps, () => now, runList);
  const server = app.listen(0, "127.0.0.1");
  try {
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No bound port");
    const endpoint = `http://127.0.0.1:${address.port}/api/reviewer/queue`;
    const get = (params: string) => fetch(`${endpoint}?${params}`);
    await run(get);
  } finally {
    server.close();
  }
}

describe("Reviewer queue", () => {
  test("a current comment after a push does not revive an old approval", async () => {
    const earlier = { ...posted, body: reviewerHeadMarker(old), commit: { oid: old } };
    const comment = { ...posted, state: "COMMENTED", submittedAt: at(1) };
    const afterPush = await queue(sources([review(earlier, comment)]));
    expect(afterPush.rows[0]).toMatchObject({
      state: "posted",
      verdict: "commented",
      reviewed: sha,
    });
    const unchanged = await queue(sources([review(posted, comment)]));
    expect(unchanged.rows[0]).toMatchObject({ state: "posted", verdict: "approved" });
  });

  test("malformed review evidence cannot hide an otherwise valid open PR", async () => {
    const malformed = { ...pull, reviews: { nodes: [{ state: "APPROVED" }] } };
    const result = await queue(sources([malformed]));
    expect(result.rows[0]).toMatchObject({ state: "unknown", verdict: null, sha });
    expect(result.unavailable).toContain("bot reviews");
  });

  test("verified error comments never become reviews or displace a standing decision", async () => {
    const header = "**Independent adversarial review (Chinese-wall)**\nTier: 2\n\n---\n\n";
    const error = "**reviewer-service error: chain-of-thought leakage detected**";
    const skipped = "⚠️ **Automated review skipped** — the reviewer returned no content.";
    for (const text of [skipped, error, header + error]) {
      const notice = {
        ...posted,
        state: "COMMENTED",
        submittedAt: at(2),
        body: `${reviewerHeadMarker(sha)}\n${text}`,
        url: `${url}#pullrequestreview-9`,
      };
      const only = await queue(sources([review(notice)], { iteration: 1 }));
      expect(only.rows[0]).toMatchObject({ state: "failed", verdict: null, iteration: null });
      const withVerdict = await queue(sources([review(posted, notice)], { iteration: 1 }));
      expect(withVerdict.rows[0]).toMatchObject({
        state: "failed",
        verdict: "approved",
        reviewUrl: posted.url,
        iteration: 1,
      });
      const historical = { ...notice, body: `${reviewerHeadMarker(old)}\n${text}` };
      expect((await queue(sources([review(historical)]))).rows[0]).toMatchObject({
        state: "unreviewed",
        verdict: null,
      });
    }
    const comment = {
      ...posted,
      state: "COMMENTED",
      body: `${reviewerHeadMarker(sha)}\n${header}## Findings\nPreserve this notice:\n${error}`,
    };
    expect((await queue(sources([review(comment)]))).rows[0]).toMatchObject({
      state: "posted",
      verdict: "commented",
    });
  });

  test("a failed scope lookup explains a registry outage without widening either read", async () => {
    const deps = sources([]);
    let forgeReads = 0;
    deps.github = async () => {
      forgeReads++;
      return null;
    };
    await withRoute(
      deps,
      async (get) => {
        const params = `project=${slug}`;
        for (const path of [params, `${params}&repository=${slug}&pr=7&sha=${sha}`]) {
          deps.projects = async () => {
            throw new ProjectRegistryUnavailable("Persistence is not configured: private cause");
          };
          const outage = await get(path);
          expect(outage.status).toBe(503);
          expect(await outage.json()).toEqual({
            error: "Project registry unavailable. Persistence is not configured.",
          });
          // Finding the project on a later registry read cannot authorize the original request.
          deps.projects = async () => [project];
          const unresolved = await get(path);
          expect(unresolved.status).toBe(503);
          expect(await unresolved.json()).toEqual({ error: "Project unavailable" });
        }
        expect(forgeReads).toBe(0);
      },
      createProjectScopeMiddleware({ getDb: async () => null })
    );
  });

  test("activity and pass keys use the verified repository spelling from GitHub", async () => {
    const deps = sources([]);
    const canonical = { ...key, owner: "Team", repo: "ExAmple" };
    deps.github = async () => async () => list([review(posted)], "Team/ExAmple");
    const lookups: unknown[] = [];
    deps.query = async () => async (_sql, params) => {
      lookups.push(JSON.parse(String(params?.[0])));
      return [{ ...empty, ...canonical, iteration: 1 }];
    };
    deps.loadPasses = async (keys) => {
      lookups.push(keys);
      return [];
    };
    const { rows } = await queue(deps);
    expect(lookups).toEqual([
      [
        { ...canonical, opened: pull.createdAt },
        { ...canonical, opened: pull.createdAt, stored_owner: key.owner, stored_repo: key.repo },
      ],
      [{ ...canonical, iteration: 1 }],
    ]);
    expect(rows[0]).toMatchObject({ ...canonical, verdict: "approved" });
  });

  test("only exact aliases of the selected repository enter the activity lookup", async () => {
    const deps = sources([]);
    deps.projects = async () => [
      { ...project, repoUrl: "https://github.com/TEAM/EXAMPLE" },
      { ...project, id: "other", slug: otherSlug },
    ];
    deps.github = async () => async () => list([pull], "Team/ExAmple");
    let keys: unknown;
    deps.query = async () => async (_sql, params) => {
      keys = JSON.parse(String(params?.[0]));
      return [];
    };
    await queue(deps);
    const canonical = { ...key, owner: "Team", repo: "ExAmple", opened: pull.createdAt };
    expect(keys).toEqual([
      canonical,
      { ...canonical, stored_owner: "TEAM", stored_repo: "EXAMPLE" },
      { ...canonical, stored_owner: key.owner, stored_repo: key.repo },
    ]);
  });

  test("a project outage explains the cause without credentialed reads or private detail", async () => {
    const deps = sources([]);
    let reads = 0;
    deps.github = async () => {
      reads++;
      return null;
    };
    await withRoute(deps, async (get) => {
      const missing = "Persistence is not configured";
      const failed = "Postgres initialization failed";
      for (const [cause, message] of [
        [missing, missing],
        ["Postgres IS configured, but persistence failed to initialize", failed],
        ["Postgres IS configured, but initialization failed AT BOOT", failed],
        ["Unexpected driver diagnostic", "Check project storage"],
      ] as const) {
        deps.projects = async () => {
          throw new ProjectRegistryUnavailable(`${cause}: private diagnostic`);
        };
        const response = await get(`project=${slug}`);
        expect(response.status).toBe(503);
        expect(await response.json()).toEqual({
          error: `Project registry unavailable. ${message}.`,
        });
      }
      expect(reads).toBe(0);
    });
  });

  test("route validates selectors before any repository access and rejects a changed head", async () => {
    const deps = sources([]);
    const seen: string[] = [];
    deps.github = async () => async (_document, variables) => {
      seen.push(String(variables.pr ?? "list"));
      return variables.pr
        ? {
            repository: {
              nameWithOwner: slug,
              pullRequest: { number: key.pr, state: "OPEN", headRefOid: old, reviewThreads: null },
            },
          }
        : list([]);
    };
    await withRoute(deps, async (get) => {
      expect((await get("project=none")).status).toBe(503);
      expect((await get("project=all&project=team/example")).status).toBe(400);
      expect((await get("repository=team/example")).status).toBe(400);
      expect((await get("project=all&pr=7&sha=abc&repository=team/example")).status).toBe(400);
      expect(seen).toEqual([]);
      const result = await get(`project=${slug}`);
      expect(result.status).toBe(200);
      expect(result.headers.get("cache-control")).toBe("no-store");
      expect(await result.json()).toEqual({ at: at(0), rows: [], unavailable: [] });
      const moved = await get(`project=${slug}&repository=${slug}&pr=7&sha=${sha}`);
      expect(moved.status).toBe(409);
      expect(seen).toEqual(["list", "7"]);
    });
  });

  test("a handler defect differs from project, database and forge outages", async () => {
    const deps = sources([pull]);
    await withRoute(deps, async (get) => {
      const params = `project=${slug}`;
      deps.github = async () => {
        throw new Error("private forge diagnostic");
      };
      for (const path of [params, `${params}&repository=${slug}&pr=7&sha=${sha}`]) {
        const outage = await get(path);
        expect(outage.status).toBe(503);
        expect(await outage.text()).not.toContain("private");
      }
      deps.projects = async () => {
        throw Object.assign(new Error("private query"), { code: "ECONNRESET" });
      };
      const reset = await get(params);
      expect(reset.status).toBe(503);
      expect(await reset.text()).not.toContain("private");
      deps.projects = async () => {
        throw new TypeError("private handler detail");
      };
      const defect = await get(params);
      expect(defect.status).toBe(500);
      expect(await defect.json()).toEqual({ error: "Reviewer queue error" });
    });
  });

  test("intervention precedes recency and the oldest issue in a group appears first", async () => {
    const deps = sources([pull, { ...pull, number: 9 }, { ...pull, number: 8 }]);
    deps.query = async () => async () => [
      { ...empty, acquired: at(2), expires: at(-1) },
      { ...empty, pr: 9, failure: at(4), failures: 2 },
      { ...empty, pr: 8, failure: at(25), failures: 4 },
    ];
    expect((await queue(deps)).rows.map((row) => row.pr)).toEqual([8, 9, 7]);
  });

  test("duplicate activity and unavailable optional readers do not invent attributable passes", async () => {
    const deps = sources([review(posted)], { iteration: 1 });
    deps.loadPasses = async () => {
      throw new Error("sensitive");
    };
    const result = await queue(deps);
    expect(result.rows[0]?.passes).toBeNull();
    expect(result.unavailable).toContain("pass evidence");
    deps.query = async () => async () => [empty, { ...empty, iteration: 1 }];
    expect((await queue(deps)).rows[0]).toMatchObject({ state: "unknown", passes: null });
  });

  test("loads CI and unresolved bot threads separately and refuses a head that moved", async () => {
    const deps = sources([]);
    const comment = {
      author: actor,
      url: `${url}#discussion_r123`,
      pullRequestReview: { url: posted.url },
    };
    const thread = {
      path: "src/index.ts",
      line: 13,
      isResolved: false,
      isOutdated: false,
      comments: { nodes: [comment] },
    };
    const pr = {
      number: key.pr,
      headRefOid: sha,
      state: "OPEN",
      reviewThreads: {
        pageInfo: { hasNextPage: false },
        nodes: [thread, { ...thread, isResolved: true }, { ...thread, isOutdated: true }],
      },
    };
    deps.github = async () => async () => ({
      repository: { nameWithOwner: slug, pullRequest: pr },
    });
    deps.checks = async () => async (commit) => {
      expect(commit).toBe(sha);
      return {
        allPassed: false,
        summary: { passed: 1, pending: 1, failed: 0, total: 2 },
        checks: [],
      };
    };
    const result = await readQueueDetail(detail, scope, deps, now);
    expect(result.ci).toMatchObject({ pending: 1 });
    expect(result.threads).toEqual([
      { file: thread.path, line: thread.line, url: comment.url, reviewUrl: posted.url },
    ]);
    deps.checks = async () => async () => ({
      allPassed: true,
      legacyStatusesUnreadable: true,
      summary: { passed: 1, failed: 0, pending: 0, total: 1 },
      checks: [],
    });
    expect((await readQueueDetail(detail, scope, deps, now)).ci).toEqual({
      passed: 1,
      failed: 0,
      pending: 0,
      total: 1,
      incomplete: true,
    });
    pr.reviewThreads.pageInfo.hasNextPage = true;
    expect((await readQueueDetail(detail, scope, deps, now)).threads).toBeNull();
    pr.headRefOid = old;
    await expect(readQueueDetail(detail, scope, deps, now)).rejects.toThrow(/head changed/i);
  });

  test("a base read can still finish after the optional budget without starting pass SQL", async () => {
    const baseStarted = Promise.withResolvers<void>();
    const finishBase = Promise.withResolvers<void>();
    const cutoff = Promise.withResolvers<void>();
    const gate = createQueueListGate((ms) => ({
      elapsed: ms < queueFreshMs ? cutoff.promise : Promise.withResolvers<void>().promise,
      clear: () => {},
    }));
    const deps = sources([review(posted)]);
    deps.query = async () => async () => {
      baseStarted.resolve();
      await finishBase.promise;
      return [{ ...empty, iteration: 1 }];
    };
    let connections = 0;
    deps.loadPasses = createPassLoader(async () => {
      connections++;
      return async () => [];
    });
    await withRoute(
      deps,
      async (get) => {
        const first = get(`project=${slug}`);
        await baseStarted.promise;
        cutoff.resolve();
        finishBase.resolve();
        const result = await first;
        expect(result.status).toBe(200);
        expect(await result.json()).toMatchObject({
          rows: [{ verdict: "approved", passes: null }],
          unavailable: ["pass evidence"],
        });
        expect(connections).toBe(0);
      },
      undefined,
      gate
    );
  });

  test.each(["connection", "probe", "batch"])(
    "a stalled pass %s keeps the base queue usable and retains the busy slot",
    async (stage) => {
      const entered = Promise.withResolvers<void>();
      const pending = Promise.withResolvers<void>();
      const timeout = Promise.withResolvers<void>();
      let starts = 0;
      const gate = createQueueListGate((ms) => {
        if (ms < queueFreshMs) starts++;
        return {
          elapsed:
            ms < queueFreshMs && starts === 1
              ? timeout.promise
              : Promise.withResolvers<void>().promise,
          clear: () => {},
        };
      });
      const reads: string[] = [];
      const record = async (name: string) => {
        reads.push(name);
        if (starts === 1 && name === stage) {
          entered.resolve();
          await pending.promise;
        }
      };
      const deps = sources([review(posted)], { iteration: 1 });
      deps.loadPasses = createPassLoader(async () => {
        await record("connection");
        return async (sql) => {
          const check = sql.includes("to_regclass");
          await record(check ? "probe" : "batch");
          return check ? [{ available: true }] : [];
        };
      });
      await withRoute(
        deps,
        async (get) => {
          const params = `project=${slug}`;
          const first = get(params);
          try {
            await entered.promise;
            timeout.resolve();
            const result = await first;
            expect(result.status).toBe(200);
            expect(await result.json()).toMatchObject({
              rows: [{ verdict: "approved", passes: null }],
              unavailable: ["pass evidence"],
            });
            const busy = await get(params);
            expect(busy.status).toBe(503);
            expect(await busy.json()).toMatchObject({ error: "Reviewer queue busy or timed out" });
          } finally {
            pending.resolve();
          }
          const next = await get(params);
          expect(next.status).toBe(200);
          expect(await next.json()).toMatchObject({ unavailable: [] });
          const sequence = ["connection", "probe", "batch"];
          expect(reads).toEqual([...sequence.slice(0, sequence.indexOf(stage) + 1), ...sequence]);
        },
        undefined,
        gate
      );
    }
  );

  test("the shared batch reader keeps a posted review usable on older schemas and driver text", async () => {
    const deps = sources([review(posted)], { iteration: 1 });
    const observed = {
      index: 0,
      parentIndex: null,
      role: "primary",
      mode: "verification",
      scope: "full",
      provider: "brand",
      model: "ready",
      outcome: "returned",
      calls: 1,
      retries: 0,
      unit: "diff",
      supplied: 1,
      total: 1,
      truncated: false,
      coverage: "complete",
    };
    const requests: unknown[] = [];
    let available = false;
    deps.loadPasses = createPassLoader(async () => async (sql, params) => {
      if (sql.includes("to_regclass")) return [{ available }];
      requests.push(JSON.parse(String(params?.[0])));
      return [{ ...key, iteration: 1, passes: JSON.stringify([observed]) }];
    });
    const older = await queue(deps);
    expect(older.rows[0]).toMatchObject({ verdict: "approved", passes: null });
    expect(older.unavailable).toContain("pass evidence");
    expect(requests).toEqual([]);
    available = true;
    const current = await queue(deps);
    expect(requests).toEqual([[{ ...key, iteration: 1 }]]);
    expect(current.rows[0]).toMatchObject({ verdict: "approved", passes: [observed] });
    expect(current.unavailable).not.toContain("pass evidence");
  });

  test("only unambiguous, matching pass evidence is served, including partial coverage", async () => {
    const pass = {
      index: 0,
      role: "primary",
      parentIndex: null,
      mode: "initial",
      scope: "incremental",
      provider: "openai",
      model: "example",
      coverage: "partial",
      supplied: 2,
      total: 3,
      unit: "chunks",
      truncated: true,
      calls: 1,
      retries: 0,
      outcome: "returned",
    } as const;
    const exact = { ...key, iteration: 1, passes: [pass] };
    const deps = sources([review(posted)], { iteration: 1 });
    deps.loadPasses = async (keys) => {
      expect(keys).toEqual([{ ...key, iteration: 1 }]);
      return [exact];
    };
    expect((await queue(deps)).rows[0]?.passes).toEqual([pass]);
    const malformed = { ...exact, passes: [{ ...pass, calls: -1 }] };
    for (const rows of [
      [exact, malformed],
      [malformed, exact],
      [exact, exact],
      [malformed],
      [exact, { ...malformed, owner: "TEAM" }, exact],
    ]) {
      deps.loadPasses = async () => rows;
      const result = await queue(deps);
      expect(result.rows[0]?.passes).toBeNull();
      expect(result.unavailable).toContain("pass evidence");
    }
    for (const rows of [[], [{ ...exact, sha: old }], [{ ...exact, iteration: 2 }]]) {
      deps.loadPasses = async () => rows;
      const result = await queue(deps);
      expect(result.rows[0]?.passes).toBeNull();
      expect(result.unavailable).not.toContain("pass evidence");
    }
    deps.loadPasses = async () => [{ ...exact, iteration: 0 }];
    expect((await queue(deps)).rows[0]?.passes).toBeNull();
    deps.loadPasses = async () => [{ ...malformed, iteration: 2 }, exact];
    expect((await queue(deps)).rows[0]?.passes).toEqual([pass]);
    deps.query = async () => async () => [{ ...empty, iteration: 2 }];
    deps.loadPasses = async () => [
      exact,
      { ...exact, iteration: 2, passes: [{ ...pass, calls: 3 }] },
    ];
    expect((await queue(deps)).rows[0]?.passes?.[0]?.calls).toBe(3);
  });

  test("a moved commit and a later approval for an older head cannot authorize the new one", async () => {
    const stale = { ...posted, body: reviewerHeadMarker(old), submittedAt: at(1) };
    const result = await queue(sources([review(posted, stale)]));
    expect(result.rows[0]).toMatchObject({
      state: "stale",
      sha,
      reviewed: old,
      verdict: null,
      branch: "feature",
    });
    expect(JSON.stringify(result)).not.toContain("minsky-reviewed-head");
  });

  test("dismissals, ambiguous reviewers and incomplete review histories withdraw verdicts", async () => {
    for (const pr of [
      review(posted, { ...posted, state: "DISMISSED", submittedAt: at(1) }),
      review({ ...posted, author: { ...actor, databaseId: 1 } }),
      review({ ...posted, body: "" }),
      review({ ...posted, body: `${posted.body}\n${posted.body}` }),
      { ...pull, reviews: { nodes: [posted], pageInfo: { hasPreviousPage: true } } },
    ]) {
      const result = await queue(sources([pr]));
      expect(result.rows[0]).toMatchObject({ state: "unknown", verdict: null });
    }
  });

  test("only the repository and exact head carrying a lease are running", async () => {
    const deps = sources([pull], { acquired: at(12), expires: at(-1) });
    deps.projects = async () => [project, { ...project, slug: otherSlug, id: "other" }];
    deps.github = async (repo) => async () => list([pull], `team/${repo.repo}`);
    const result = await readQueue({}, ALL_PROJECTS, deps, now);
    expect(result.rows[0]).toMatchObject({
      state: "delayed",
      repo: key.repo,
      elapsedMs: 12 * minute,
      changesetId: "team/example#7",
    });
    expect(result.rows[1]).toMatchObject({ repo: "other", state: "unknown", elapsedMs: null });
  });

  test("separates active, lapsed, absent and intentionally skipped work", async () => {
    const cases = [
      [{ acquired: at(1), expires: at(-1) }, "running"],
      [{ acquired: at(15), expires: at(1) }, "unknown"],
      [{}, "unreviewed"],
      [{ delivery: at(8), outcome: "skipped", deliveries: 1 }, "skipped"],
      [{ delivery: at(2), outcome: "duplicate", deliveries: 2 }, "unknown"],
      [{ failure: at(8), failures: 3, circuit: true }, "failed"],
    ] as const;
    for (const [evidence, state] of cases) {
      const result = await queue(sources([pull], evidence));
      expect(result.rows[0]?.state).toBe(state);
    }
  });

  test("a concurrent duplicate leaves the real failure visible with and without an approval", async () => {
    for (const [item, verdict] of [
      [pull, null],
      [review(posted), "approved"],
    ] as const) {
      const result = await queue(
        sources([item], {
          delivery: at(1),
          latest_delivery: at(1),
          outcome: "failed",
          deliveries: 2,
          duplicates: 1,
        })
      );
      expect(result.rows[0]).toMatchObject({
        state: "failed",
        verdict,
        activityAt: at(1),
        deliveries: 2,
        duplicates: 1,
      });
    }
  });

  test("a single PostgreSQL activity batch restores running and posted heads", async () => {
    // mt#6653: Drizzle returns raw timestamptz text, including the cutoff on every older PR.
    const active = key.pr + 1;
    const createdAt = at(30 * 60);
    const deps = sources([
      { ...review(posted), createdAt },
      { ...pull, number: active, headRefOid: old, createdAt },
    ]);
    const since = "2026-11-30 07:00:00-05";
    const deliverySince = at(24 * 60);
    let queries = 0;
    deps.query = async () => async () => {
      queries++;
      return [
        {
          ...empty,
          pr: active,
          sha: old,
          acquired: "2026-12-01 06:59:00.123456-05",
          expires: "2026-12-01 07:01:00-05",
          since,
        },
        {
          ...empty,
          delivery: "2026-12-01 06:55:00-05",
          latest_delivery: "2026-12-01 06:55:00-05",
          outcome: "review_submitted",
          deliveries: 1,
          iteration: 1,
          since,
        },
      ];
    };

    const result = await queue(deps);

    expect(queries).toBe(1);
    expect(result.rows.find((row) => row.pr === active)).toMatchObject({
      state: "running",
      elapsedMs: minute - 123,
      activityAt: "2026-12-01T11:59:00.123Z",
      deliverySince,
    });
    expect(result.rows.find((row) => row.pr === key.pr)).toMatchObject({
      state: "posted",
      verdict: "approved",
      deliverySince,
      deliveries: 1,
      iteration: 1,
    });
    // Both heads have evidence of their own, so the cutoff hides nothing from the reader.
    expect(result.unavailable).toEqual([]);
  });

  test("minute offsets and repeated local hours use the supplied zone", async () => {
    const deps = sources([pull], {
      failure: "2026-12-01 17:29:00.5+05:30",
      failures: 1,
    });
    expect((await queue(deps)).rows[0]).toMatchObject({
      state: "failed",
      activityAt: "2026-12-01T11:59:00.500Z",
    });

    const repeated = sources(
      [{ ...pull, createdAt: "2026-11-01T05:00:00Z", updatedAt: "2026-11-01T05:30:00Z" }],
      { acquired: "2026-11-01 01:30:00-04", expires: "2026-11-01 01:30:00-05" }
    );
    const during = Date.parse("2026-11-01T06:15:00Z");
    const result = await readQueue(selector, scope, repeated, during);
    expect(result.rows[0]).toMatchObject({ state: "delayed", elapsedMs: 45 * minute });
  });

  test("invalid instants affect only their head, preserving Date and ISO activity", async () => {
    const malformed = key.pr + 1;
    const deps = sources([pull, { ...pull, number: malformed }]);
    for (const failure of [
      "2026-02-29 06:59:00-05",
      "2026-12-01 06:59:00",
      "2026-12-01 06:59:00-05:60",
      "2026-12-01 06:59:00+16",
      "2026-12-01T06:59:00+24:00",
      "infinity",
      new Date(NaN),
    ]) {
      deps.query = async () => async () => [
        { ...empty, acquired: new Date(at(1)), expires: "2026-12-01T07:01:00-05:00" },
        { ...empty, pr: malformed, failure },
      ];

      const result = await queue(deps);

      expect(result.rows.find((row) => row.pr === key.pr)).toMatchObject({
        state: "running",
        elapsedMs: minute,
      });
      expect(result.rows.find((row) => row.pr === malformed)).toMatchObject({
        state: "unknown",
        reason: "Review activity unavailable",
      });
      expect(result.unavailable).toContain("activity records");
    }
  });

  test("limits old PR delivery reads and reports the missing earlier history", async () => {
    const since = at(24 * 60);
    const deps = sources([{ ...pull, createdAt: at(30 * 24 * 60) }]);
    let requestedSince: unknown;
    deps.query = async () => async (_statement, params) => {
      requestedSince = params?.[1];
      return [{ ...empty, since }];
    };
    const result = await queue(deps);
    expect(requestedSince).toBe(since);
    expect(result.unavailable).toContain("earlier deliveries");
    expect(result.rows[0]).toMatchObject({ state: "unknown", deliverySince: since });
  });

  test("a verdict on the current commit stands at any age until newer evidence contradicts it", async () => {
    // mt#7167: the delivery window limits what the queue reads, not how long a review counts.
    const since = at(24 * 60);
    const createdAt = at(30 * 24 * 60);
    for (const [state, verdict] of [
      ["CHANGES_REQUESTED", "changes_requested"],
      ["APPROVED", "approved"],
    ] as const) {
      const older = { ...review({ ...posted, submittedAt: at(25 * 60), state }), createdAt };
      const result = await queue(sources([older], { since }));
      expect(result.rows[0]).toMatchObject({
        state: "posted",
        verdict,
        reviewed: sha,
        reviewUrl: posted.url,
        deliverySince: since,
      });
      expect(result.unavailable).toEqual([]);

      const failed = await queue(sources([older], { since, failure: at(24 * 60 + 5) }));
      expect(failed.rows[0]).toMatchObject({ state: "failed", verdict });
    }
  });

  test("an old review without a commit marker stays unconfirmed for that reason alone", async () => {
    const unmarked = {
      ...review({ ...posted, submittedAt: at(25 * 60), body: "Approved" }),
      createdAt: at(30 * 24 * 60),
    };
    const result = await queue(sources([unmarked], { since: at(24 * 60) }));
    expect(result.rows[0]).toMatchObject({
      state: "unknown",
      reason: "Standing bot review unconfirmed",
      verdict: null,
    });
    expect(result.unavailable).toEqual(["bot reviews"]);
  });

  test("a successful retry supersedes old failures and a later failure retains the standing decision", async () => {
    const deps = sources([review(posted)], { failure: at(9), failures: 3, circuit: false });
    expect((await queue(deps)).rows[0]).toMatchObject({
      state: "posted",
      verdict: "approved",
      failures: 0,
      reviewUrl: posted.url,
    });
    const later = sources([review(posted)], { failure: at(1), failures: 2, circuit: true });
    expect((await queue(later)).rows[0]).toMatchObject({
      state: "failed",
      verdict: "approved",
      failures: 2,
    });
  });

  test("links blocking findings to the unique current round and keeps unassessed separate", async () => {
    const finding = { file: "src/index.ts", line: 13, severity: "BLOCKING", disposition: null };
    const deps = sources([review({ ...posted, state: "CHANGES_REQUESTED" })], {
      iteration: 2,
      findings: [finding],
    });
    const row = (await queue(deps)).rows[0];
    expect(row).toMatchObject({ verdict: "changes_requested", iteration: 2, findings: [finding] });
    expect(row?.passes).toBeNull();
    deps.github = async () => async () => list([review(posted, { ...posted, submittedAt: at(1) })]);
    expect((await queue(deps)).rows[0]).toMatchObject({ iteration: null, findings: null });
  });

  test("a failed activity source is distinct from a successful read with no matching head", async () => {
    const diagnostic = "private query error";
    const failedQueries: QueueSources["query"][] = [
      async () => async (_sql, _params, failed) => {
        failed?.();
        return [];
      },
      async () => async () => {
        throw new Error(diagnostic);
      },
      async () => {
        throw new Error(diagnostic);
      },
    ];
    for (const query of failedQueries) {
      const result = await queue({ ...sources([pull]), query });
      expect(result.rows[0]?.state).toBe("unknown");
      // Name the whole source only when the batch failed. A missing head alone cannot prove that.
      expect(result.unavailable).toEqual(["activity query"]);
      expect(JSON.stringify(result)).not.toContain(diagnostic);
    }

    for (const rows of [[], [{ ...empty, sha: old }], [{ ...empty, since: "invalid" }]]) {
      const result = await queue({ ...sources([pull]), query: async () => async () => rows });
      expect(result.rows[0]?.state).toBe("unknown");
      expect(result.unavailable).toEqual(["activity records"]);
      expect(JSON.stringify(result)).not.toContain(diagnostic);
    }
  });

  test("unknown, conflicting and non-GitHub projects cannot widen the reader", async () => {
    const deps = sources([pull]);
    let reads = 0;
    deps.github = async () => {
      reads++;
      return async () => list([pull]);
    };
    await expect(readQueue(selector, ALL_PROJECTS, deps, now)).rejects.toThrow();
    await expect(readQueue({ project: otherSlug }, scope, deps, now)).rejects.toThrow();
    await expect(
      readQueueDetail({ ...detail, repository: otherSlug }, scope, deps, now)
    ).rejects.toThrow();
    deps.projects = async () => [{ ...project, repoUrl: "https://example.invalid/team/example" }];
    await expect(queue(deps)).rejects.toThrow();
    expect(reads).toBe(0);
  });

  test("a clipped list, an inaccessible repository and a verified empty list are distinct", async () => {
    const deps = sources([]);
    expect(await queue(deps)).toMatchObject({ rows: [], unavailable: [] });
    deps.github = async () => async () => list([pull], slug, true);
    expect((await queue(deps)).unavailable).toContain("pull requests");
    deps.github = async () => async () => list([pull], otherSlug);
    await expect(queue(deps)).rejects.toThrow();
    deps.github = async () => null;
    await expect(queue(deps)).rejects.toThrow();
  });

  test("every page of open PRs is read, and a failed page keeps the ones before it", async () => {
    const deps = sources([]);
    const cursors: unknown[] = [];
    let broken = false;
    deps.github = async () => async (_document, variables) => {
      cursors.push(variables.after);
      if (!variables.after) return list([pull], slug, true, "second");
      if (broken) throw new Error("private forge diagnostic");
      return list([{ ...pull, number: 8 }]);
    };
    deps.query = echoKeys;
    const complete = await queue(deps);
    expect(complete.rows.map((row) => row.pr).sort()).toEqual([7, 8]);
    expect(complete.unavailable).toEqual([]);
    expect(cursors).toEqual([undefined, "second"]);

    broken = true;
    const clipped = await queue(deps);
    expect(clipped.rows.map((row) => row.pr)).toEqual([7]);
    expect(clipped.unavailable).toEqual(["pull requests"]);
    expect(JSON.stringify(clipped)).not.toContain("private");
  });

  test("a further page that hangs gives up at its own limit and keeps the queue usable", async () => {
    const deps = sources([]);
    const waiting = Promise.withResolvers<void>();
    const cutoff = Promise.withResolvers<void>();
    let requests = 0;
    let cleared = 0;
    deps.github = async () => async (_document, variables) => {
      requests++;
      if (!variables.after) return list([pull], slug, true, "second");
      waiting.resolve();
      return Promise.withResolvers<unknown>().promise;
    };
    deps.query = echoKeys;
    const limits: number[] = [];
    const reading = readQueue(selector, scope, deps, now, undefined, (ms) => {
      limits.push(ms);
      return { elapsed: cutoff.promise, clear: () => cleared++ };
    });
    await waiting.promise;
    cutoff.resolve();
    const result = await reading;
    expect(result.rows.map((row) => row.pr)).toEqual([7]);
    expect(result.unavailable).toEqual(["pull requests"]);
    expect(limits).toHaveLength(1);
    // The pass details stop at half the window. Paging has to end before that.
    expect(limits[0]).toBeLessThan(queueFreshMs / 2);
    expect({ requests, cleared }).toEqual({ requests: 2, cleared: 1 });
  });

  test("further pages share one budget across repositories and stop when it is spent", async () => {
    const deps = sources([]);
    let requests = 0;
    deps.github = async (repo) => async () => {
      requests++;
      return list([{ ...pull, number: requests }], `team/${repo.repo}`, true, `page-${requests}`);
    };
    deps.query = echoKeys;
    const single = await queue(deps);
    expect(requests).toBe(9);
    expect(single.rows).toHaveLength(9);
    expect(single.unavailable).toEqual(["pull requests"]);

    requests = 0;
    deps.projects = async () => [project, { ...project, slug: otherSlug, id: "other" }];
    const both = await readQueue({}, ALL_PROJECTS, deps, now);
    expect(requests).toBe(10);
    expect(both.unavailable).toEqual(["pull requests"]);
  });

  test("26 heads, another refresh and one push cost three list requests and zero detail reads", async () => {
    const deps = sources([]);
    let requests = 0;
    let queries = 0;
    let checks = 0;
    const pulls = Array.from({ length: 26 }, (_, i) => ({ ...pull, number: i + 1 }));
    deps.github = async () => async (_document, variables) => {
      expect(variables).toMatchObject({ owner: key.owner, repo: key.repo });
      requests++;
      return list(pulls);
    };
    deps.query = async () => async (_sql, params) => {
      queries++;
      const keys = JSON.parse(String(params?.[0])) as Record<string, unknown>[];
      return keys.map((item) => ({ ...empty, ...item }));
    };
    deps.checks = async () => {
      checks++;
      return null;
    };
    expect((await queue(deps)).rows).toHaveLength(26);
    expect((await queue(deps)).rows).toHaveLength(26);
    pulls[0] = { ...pull, number: 1, headRefOid: old };
    expect((await queue(deps)).rows.find(({ pr }) => pr === 1)?.sha).toBe(old);
    expect({ requests, queries, checks }).toEqual({ requests: 3, queries: 3, checks: 0 });
  });
});
