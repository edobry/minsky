import { describe, expect, test } from "bun:test";
import express from "express";
import {
  createHistoryGate,
  mountReviewerHistoryRoutes,
  readReviewerHistory,
} from "./reviewer-history";
import type { QueryRowsFn } from "../widgets/reviewer-bot-status";

const now = Date.parse("2026-12-25T00:00:00Z");
const day = 86_400_000;
const project = "team/app";
const sha = "a".repeat(40);
const base = { owner: "team", repo: "app", pr: 1, sha, iteration: 1, at: new Date(now - day) };
const timing = {
  ...base,
  id: "t",
  source: "timing",
  ms: 20,
  provider: "p",
  model: "m",
  input: 12,
  cost: "0",
  body: "private",
};
const post = { ...base, id: "v", source: "post", verdict: "approve" };
const options = { project, period: "24h" };
type Row = Record<string, unknown>;
function reader(records: Row[], findings: Row[] = [], failures: Row[] = []) {
  const calls: unknown[][] = [];
  const query: QueryRowsFn = async (sql, params) => {
    calls.push(params ?? []);
    if (sql.includes("reviewer_findings")) return findings;
    if (sql.includes("reviewer_submission_failures")) return failures;
    return records;
  };
  return { query, calls };
}

describe("Reviewer history", () => {
  test("counts each source only in its own window and bucket", async () => {
    const before = new Date(now - day - 1);
    const outside = new Date(now);
    const query = reader([
      timing,
      { ...post, at: before },
      { ...timing, id: "t2", iteration: 2, at: outside },
      { ...post, id: "v2", iteration: 2 },
      { ...timing, id: "t3", iteration: 3, at: new Date(now - 1) },
      { ...post, id: "v3", iteration: 3 },
    ]).query;
    const result = await readReviewerHistory(options, query, now);
    expect(result.total).toBe(3);
    expect(result.totals).toMatchObject({ posted: 2, executionMs: { samples: 2 } });
    expect(result.buckets[0]).toMatchObject({ posted: 2, inputTokens: { total: 12 } });
    expect(result.buckets[23]).toMatchObject({ posted: 0, inputTokens: { total: 12 } });
  });

  test("rejects a shifted page after a recovered head disappears", async () => {
    const failures: Row[] = [{ ...base, id: "failure", at: new Date(now - 1) }];
    const records = [post];
    const { query } = reader(records, [], failures);
    const first = await readReviewerHistory({ ...options, limit: "1" }, query, now);

    const page = { ...options, until: first.until, offset: "1" };
    records.push({ ...post, id: "later", iteration: 2, at: new Date(now + 1) });
    const next = await readReviewerHistory({ ...page, snapshot: first.snapshot }, query, now + day);
    expect(next.rows.map((row) => row.id)).toEqual([post.id]);
    failures.pop();
    await expect(
      readReviewerHistory({ ...page, snapshot: first.snapshot }, query, now)
    ).rejects.toThrow("History changed");
    await expect(readReviewerHistory(page, query, now)).rejects.toThrow();
  });

  test("limits concurrent requests even after a deadline until the database releases the read", async () => {
    const deadline = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<number>();
    const gate = createHistoryGate(() => ({ elapsed: deadline.promise, clear: () => {} }));
    const current = gate(() => pending.promise);
    expect(await gate(async () => 2)).toBeNull();
    deadline.resolve();
    expect(await current).toBeNull();
    expect(await gate(async () => 3)).toBeNull();
    pending.resolve(1);
    await pending.promise;
  });

  test("an unresolved project never expands to the global history", async () => {
    const app = express();
    const { query, calls } = reader([post]);
    mountReviewerHistoryRoutes(
      app,
      async () => query,
      () => now
    );
    const server = app.listen(0, "127.0.0.1");
    try {
      await new Promise<void>((resolve) => server.once("listening", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("No bound port");
      const url = `http://127.0.0.1:${address.port}/api/reviewer/history`;
      const response = await fetch(`${url}?project=unknown/repo`);
      expect(response.status).toBe(503);
      expect(calls).toHaveLength(0);
      const all = await fetch(`${url}?project=all&until=${new Date(now).toISOString()}`);
      expect(all.status).toBe(200);
      expect(await all.json()).toMatchObject({ total: 1 });
      const stale = await fetch(
        `${url}?offset=1&until=${new Date(now).toISOString()}&snapshot=${"0".repeat(64)}`
      );
      expect(stale.status).toBe(409);
      expect(await stale.json()).toMatchObject({ code: "history_changed" });
    } finally {
      server.close();
    }
  });
  test("scopes the range before paging, counts posts once and keeps unknown prices distinct from zero", async () => {
    const { query, calls } = reader(
      [
        timing,
        post,
        { ...timing, id: "skip", iteration: 0, ms: 1, input: null, cost: null },
        { ...timing, id: "next", sha: "b".repeat(40), ms: 40, cost: null },
        { ...post, id: "elsewhere", repo: "other" },
        { ...post, id: "future", iteration: 3, at: new Date(now) },
        { ...post, id: "old", iteration: 4, at: new Date(now - day - 1) },
      ],
      [{ ...base, count: 3 }]
    );
    const result = await readReviewerHistory({ ...options, limit: "1" }, query, now);
    expect(calls).toHaveLength(3);
    for (const params of calls) expect(params).toContain(project);
    expect(result.total).toBe(3);
    expect(result.rows).toHaveLength(1);
    expect(result.totals).toMatchObject({
      posted: 1,
      approve: 1,
      skipped: 1,
      unknown: 1,
      executionMs: { samples: 2, median: 30, p95: 39 },
      requestToPostMs: null,
      findings: { samples: 1, total: 3 },
      estimatedUsd: { samples: 1, total: 0 },
      inputTokens: { samples: 2, total: 24 },
    });
    expect(result.buckets).toHaveLength(24);
    expect(result.buckets[0]).toMatchObject({ posted: 1, unknown: 1 });
    expect(JSON.stringify(result)).not.toContain("private");
    const page = await readReviewerHistory(
      { ...options, limit: "1", offset: "1", until: result.until, snapshot: result.snapshot },
      query,
      now + day
    );
    expect(page.rows[0]?.id).not.toBe(result.rows[0]?.id);
    expect(page.totals).toEqual(result.totals);
  });

  test("refuses ambiguous timing matches and keeps head failures independent", async () => {
    const { query } = reader(
      [timing, { ...timing, id: "retry" }, post],
      [{ ...base, count: 2 }],
      [{ ...base, id: "failure", last_message: "private" }]
    );
    const result = await readReviewerHistory(options, query, now);
    expect(result.rows.filter((row) => row.join === "ambiguous")).toHaveLength(3);
    expect(result.totals).toMatchObject({
      posted: 1,
      retainedFailures: 1,
      historicalFailures: null,
    });
    expect(JSON.stringify(result)).not.toContain("private");
    const selected = await readReviewerHistory(
      {
        ...options,
        repository: project,
        pr: "1",
        sha,
        provider: "p",
        model: "m",
        outcome: "unknown",
      },
      query,
      now
    );
    expect(selected.total).toBe(2);
    expect(selected.totals?.posted).toBe(0);
    expect(
      (await readReviewerHistory({ ...options, repository: "team/other" }, query, now)).total
    ).toBe(0);
  });

  test("distinguishes query failure from a measured zero", async () => {
    const failed: QueryRowsFn = async (_sql, _params, fail) => {
      fail?.();
      return [];
    };
    expect(await readReviewerHistory(options, failed, now)).toMatchObject({
      status: "unavailable",
      totals: null,
      total: null,
    });
    const partial: QueryRowsFn = async (sql) => {
      if (sql.includes("reviewer_submission_failures")) throw new Error("private");
      return sql.includes("reviewer_findings") ? [] : [{ ...timing, cost: null }];
    };
    const result = await readReviewerHistory(options, partial, now);
    expect(result).toMatchObject({
      status: "partial",
      unavailable: ["failures"],
      totals: { retainedFailures: null, estimatedUsd: { samples: 0, total: null } },
    });
    expect(JSON.stringify(result)).not.toContain("private");
  });

  test("rejects malformed scope and unbounded requests before reading", async () => {
    const { query, calls } = reader([]);
    for (const invalid of [
      { project: [project] },
      { project: "bad" },
      { period: "60d" },
      { limit: "101" },
      { until: "tomorrow" },
    ]) {
      await expect(readReviewerHistory(invalid, query, now)).rejects.toThrow();
    }
    expect(calls).toHaveLength(0);
  });
});

const enhanced = { ...options, passes: "1" };
const firstPass = {
  index: 0,
  parentIndex: null,
  role: "primary",
  mode: "initial",
  scope: "full",
  provider: "alpha",
  model: "one",
  outcome: "returned",
  calls: 3,
  retries: 1,
  supplied: 1,
  total: 1,
  unit: "diff",
  coverage: "partial",
  truncated: true,
};
const secondPass = {
  ...firstPass,
  index: 1,
  parentIndex: 0,
  role: "second",
  mode: "verification",
  provider: "beta",
  model: "two",
  total: null,
  truncated: null,
  coverage: "unknown",
};
const evidenceKey = { owner: base.owner, repo: base.repo, pr: base.pr, sha, iteration: 1 };
const passTable = "reviewer_pass_evidence";
const availabilityProbe = "to_regclass";
const evidenceRow = { ...evidenceKey, passes: [firstPass, secondPass] };
const withBranch = { ...post, branch: "feature/index" };

function archive(rows: Row[], records: Row[] = [withBranch, timing], available = true) {
  const batches: unknown[] = [];
  const query: QueryRowsFn = async (sql, params, fail) => {
    if (sql.includes(availabilityProbe)) return [{ available }];
    if (sql.includes(passTable)) {
      batches.push(JSON.parse(String(params?.[0])));
      return rows;
    }
    return reader(records).query(sql, params, fail);
  };
  return { query, batches };
}

describe("Reviewer history enrichment", () => {
  test("joins once per authorized review and requires every observed field on one pass", async () => {
    const other = { ...post, owner: "outsider", id: "other" };
    const source = archive([evidenceRow], [withBranch, timing, other]);
    const found = await readReviewerHistory(
      {
        ...enhanced,
        branch: "INDEX",
        lens: "verification",
        observedProvider: "beta",
        observedModel: "two",
      },
      source.query,
      now
    );
    expect(source.batches).toEqual([[evidenceKey]]);
    expect(found.total).toBe(1);
    expect(found.rows).toMatchObject([
      {
        id: post.id,
        branch: withBranch.branch,
        provider: timing.provider,
        model: timing.model,
        passes: [firstPass, secondPass],
      },
    ]);
    expect(found.enrichment).toMatchObject({ passes: "available", titles: false });
    for (const selection of [
      { lens: "initial", observedModel: "two" },
      { observedProvider: "alpha", observedModel: "two" },
      { observedModel: timing.model },
      { model: "two" },
      { branch: "different" },
    ]) {
      const missing = await readReviewerHistory({ ...enhanced, ...selection }, source.query, now);
      expect(missing.total).toBe(0);
    }
  });

  test("separates cycles, skips, null replays and ambiguous targets before filtering or paging", async () => {
    const next = { ...withBranch, iteration: 2, id: "next" };
    const repeating = { ...timing, id: "later", at: new Date(now + day), model: "later" };
    const nextTiming = { ...timing, id: "charge", iteration: 2 };
    const { query, batches } = archive(
      [{ ...evidenceRow, iteration: null }, evidenceRow, { ...evidenceRow, iteration: 2 }],
      [withBranch, timing, repeating, next, nextTiming, { ...timing, iteration: 0, id: "skip" }]
    );
    const result = await readReviewerHistory(enhanced, query, now);
    expect(batches).toEqual([[{ ...evidenceKey, iteration: 2 }]]);
    expect(result.rows.filter((row) => row.passes)).toMatchObject([{ id: "next" }]);
    const replayed = archive([{ ...evidenceRow, iteration: null }]);
    const unbound = await readReviewerHistory(enhanced, replayed.query, now);
    expect(unbound.rows[0]?.passes).toBeNull();
  });

  test("does not promote a single valid sibling or label an incomplete read as no matches", async () => {
    const broken = { ...evidenceRow, passes: [{ ...firstPass, calls: -1 }] };
    for (const bad of [
      [evidenceRow, broken],
      [broken, evidenceRow],
    ]) {
      const source = archive(bad);
      const baseResult = await readReviewerHistory(enhanced, source.query, now);
      expect(baseResult.total).toBe(1);
      expect(baseResult.rows[0]?.passes).toBeNull();
      expect(baseResult.unavailable).toContain("passes");
      const filtered = await readReviewerHistory(
        { ...enhanced, lens: "initial" },
        source.query,
        now
      );
      expect(filtered.total).toBeNull();
    }
  });

  test("older schema, database outage, overflow and a successful empty read are distinct", async () => {
    const older = archive([], undefined, false);
    const empty = archive([]);
    const fail: QueryRowsFn = async (sql, params, onFailure) => {
      if (!sql.includes(passTable)) return empty.query(sql, params, onFailure);
      if (sql.includes(availabilityProbe)) return [{ available: true }];
      onFailure?.();
      return [];
    };
    for (const [query, status] of [
      [older.query, "missing"],
      [fail, "error"],
      [archive(Array(10001).fill(evidenceRow)).query, "overflow"],
      [empty.query, "available"],
    ] as const) {
      const result = await readReviewerHistory(enhanced, query, now);
      expect(result.enrichment?.passes).toBe(status);
      expect(result.total).toBe(1);
      expect(result.rows[0]?.passes).toBeNull();
      const filtered = await readReviewerHistory({ ...enhanced, observedModel: "one" }, query, now);
      expect(filtered.total).toBe(status === "available" ? 0 : null);
    }
    expect(older.batches).toEqual([]);
  });

  test.each(["probe", "lookup"])(
    "a stalled pass %s returns base history and retains the slot until SQL settles",
    async (stage) => {
      const timeout = Promise.withResolvers<void>();
      const pending = Promise.withResolvers<Row[]>();
      const entered = Promise.withResolvers<void>();
      let starts = 0;
      const gate = createHistoryGate(() => ({
        elapsed: ++starts === 1 ? timeout.promise : Promise.withResolvers<void>().promise,
        clear: () => {},
      }));
      const normal = archive([evidenceRow]);
      const query: QueryRowsFn = async (sql, params, onFailure) => {
        if (sql.includes(passTable) && sql.includes(availabilityProbe) === (stage === "probe")) {
          entered.resolve();
          return pending.promise;
        }
        return normal.query(sql, params, onFailure);
      };
      const current = gate((optional) => readReviewerHistory(enhanced, query, now, optional));
      await entered.promise;
      timeout.resolve();
      const result = await current;
      expect(result).toMatchObject({
        status: "partial",
        total: 1,
        rows: [{ id: post.id, passes: null }],
      });
      expect(result?.unavailable).toContain("passes");
      expect(await gate(async () => 2)).toBeNull();
      pending.resolve(stage === "probe" ? [{ available: true }] : [evidenceRow]);
      // Finish the promise-only query chain before the next event-loop turn.
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(await gate(async () => 3)).toBe(3);
      expect(result?.rows[0]?.passes).toBeNull();
      expect(normal.batches).toHaveLength(0);
    }
  );

  test("an empty or mixed observed search reports otherwise eligible unknown records", async () => {
    const filter = { ...enhanced, observedModel: "one" };
    const empty = await readReviewerHistory(filter, archive([]).query, now);
    expect(empty).toMatchObject({ status: "partial", total: 0, enrichment: { unclassified: 1 } });
    const records = [
      withBranch,
      timing,
      { ...withBranch, id: "next", iteration: 2, branch: "other" },
      { ...timing, id: "later", iteration: 2 },
    ];
    const mixed = archive([evidenceRow], records);
    const found = await readReviewerHistory(filter, mixed.query, now);
    expect(found).toMatchObject({ status: "partial", total: 1, enrichment: { unclassified: 1 } });
    expect(found.rows.map((row) => row.id)).toEqual([post.id]);
    const scoped = await readReviewerHistory({ ...filter, branch: "index" }, mixed.query, now);
    expect(scoped).toMatchObject({ status: "available", total: 1 });
  });

  test("unknown matches outside a selected hour make the period totals partial only", async () => {
    const at = new Date(now - day + 3_600_000);
    const fullDay = archive(
      [evidenceRow],
      [
        withBranch,
        timing,
        { ...withBranch, id: "later-post", iteration: 2, at },
        { ...timing, id: "later-timing", iteration: 2, at },
      ]
    );
    const filter = { ...enhanced, observedModel: "one", postedFrom: base.at.toISOString() };
    const result = await readReviewerHistory(filter, fullDay.query, now);
    expect(result).toMatchObject({
      status: "partial",
      total: 1,
      rows: [{ id: post.id }],
      enrichment: { passes: "available", periodUnclassified: 1 },
    });
    expect(result.enrichment).not.toHaveProperty("unclassified");
    expect(result.unavailable).toContain("observed identity");
    const selected = await readReviewerHistory(
      { ...filter, postedFrom: at.toISOString() },
      fullDay.query,
      now
    );
    expect(selected).toMatchObject({
      status: "partial",
      total: 0,
      enrichment: { unclassified: 1, periodUnclassified: 1 },
      totals: result.totals,
      buckets: result.buckets,
    });
  });

  test("a missing selected label is unknown unless another known label rules the pass out", async () => {
    const query = archive([{ ...evidenceRow, passes: [{ ...firstPass, model: null }] }]).query;
    const filter = { ...enhanced, observedModel: "two" };
    expect(await readReviewerHistory(filter, query, now)).toMatchObject({
      status: "partial",
      total: 0,
      enrichment: { unclassified: 1 },
    });
    expect(
      await readReviewerHistory({ ...filter, observedProvider: "beta" }, query, now)
    ).toMatchObject({ status: "available", total: 0 });
  });

  test("a selected posting bar includes its lower edge only and never a timing-only row", async () => {
    const end = Date.parse("2026-03-09T00:00:00Z");
    const lower = end - day;
    const at = new Date(lower);
    const another = { ...post, at: new Date(lower + 3600000), iteration: 2, id: "right" };
    const source = archive([], [{ ...post, at }, another, { ...timing, at, iteration: 3 }]);
    const result = await readReviewerHistory(
      { ...enhanced, postedFrom: at.toISOString() },
      source.query,
      end
    );
    expect(result.rows.map((row) => row.id)).toEqual([post.id]);
    expect(result.buckets[0]?.from).toBe(at.toISOString());
  });

  test("a skipped pass cannot satisfy an observed model or provider filter", async () => {
    const empty = archive([
      {
        ...evidenceRow,
        passes: [
          {
            ...firstPass,
            calls: 0,
            retries: 0,
            coverage: "skipped",
            outcome: "skipped",
            supplied: 0,
          },
        ],
      },
    ]);
    for (const active of [{ observedModel: "one" }, { observedProvider: "alpha" }]) {
      const result = await readReviewerHistory({ ...enhanced, ...active }, empty.query, now);
      expect(result.total).toBe(0);
    }
  });

  test("invalid intervals fail before reading and valid bar selection leaves counts intact", async () => {
    const source = reader([post, { ...post, at: new Date(now - 1), id: "later", iteration: 2 }]);
    for (const time of [now, now - day - 1, now - day + 1]) {
      await expect(
        readReviewerHistory(
          { ...options, postedFrom: new Date(time).toISOString() },
          source.query,
          now
        )
      ).rejects.toThrow("Invalid posting interval");
    }
    expect(source.calls).toEqual([]);
    const result = await readReviewerHistory(
      { ...options, postedFrom: new Date(now - day).toISOString() },
      source.query,
      now
    );
    expect(result.total).toBe(1);
    expect(result.totals?.posted).toBe(2);
  });

  test("another spelling of a repository cannot donate a pass to an exact history join", async () => {
    const variant = { ...evidenceRow, owner: "Team" };
    for (const rows of [[variant], [evidenceRow, variant], [variant, evidenceRow]]) {
      const result = await readReviewerHistory(enhanced, archive(rows).query, now);
      expect(result.rows[0]?.passes).toBeNull();
      expect(result.enrichment?.passes).toBe("invalid");
      expect(result.total).toBe(1);
    }
  });

  test("case collisions leave both history records unassigned, even after a model filter", async () => {
    const source = archive(
      [evidenceRow],
      [
        post,
        timing,
        { ...post, owner: "Team", id: "copy-p" },
        { ...timing, owner: "Team", id: "copy-t", model: "other" },
      ]
    );
    const result = await readReviewerHistory(
      { ...enhanced, project: "all", model: timing.model },
      source.query,
      now
    );
    expect(result.rows).toMatchObject([{ id: post.id, passes: null }]);
    expect(result.enrichment?.passes).toBe("invalid");
    expect(source.batches).toHaveLength(0);
  });

  test("the selected bar must be from the snapshot displayed in the overview", async () => {
    const initial = await readReviewerHistory(enhanced, archive([evidenceRow]).query, now);
    const bar = {
      ...enhanced,
      postedFrom: initial.from,
      until: initial.until,
      overview: initial.snapshot,
    };
    const found = await readReviewerHistory(bar, archive([evidenceRow]).query, now);
    expect(found.total).toBe(1);
    expect(found.snapshot).not.toBe(initial.snapshot);
    await expect(readReviewerHistory(bar, archive([]).query, now)).rejects.toThrow(
      "History changed"
    );
    await expect(
      readReviewerHistory(
        {
          ...bar,
          snapshot: found.snapshot,
          offset: "1",
          postedFrom: new Date(now - 3600000).toISOString(),
        },
        archive([evidenceRow]).query,
        now
      )
    ).rejects.toThrow("History changed");
  });

  test("pass lookup rejects repeated indices and impossible quantities, preserving timing", async () => {
    for (const passes of [[firstPass, firstPass], [{ ...firstPass, supplied: 2 }]]) {
      const result = await readReviewerHistory(
        enhanced,
        archive([{ ...evidenceRow, passes }]).query,
        now
      );
      expect(result.rows[0]).toMatchObject({ model: timing.model, passes: null });
      expect(result.enrichment?.passes).toBe("invalid");
    }
  });

  test("rejects changed evidence or a different selection on a subsequent page", async () => {
    const initial = await readReviewerHistory(enhanced, archive([evidenceRow]).query, now);
    const paging = { ...enhanced, until: initial.until, snapshot: initial.snapshot, offset: "1" };
    await expect(readReviewerHistory(paging, archive([]).query, now)).rejects.toThrow(
      "History changed"
    );
    await expect(
      readReviewerHistory({ ...paging, branch: "index" }, archive([evidenceRow]).query, now)
    ).rejects.toThrow("History changed");
  });
});
