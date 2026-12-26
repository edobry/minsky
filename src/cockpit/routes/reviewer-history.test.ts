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
