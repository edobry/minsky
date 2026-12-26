import { expect, test } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { enqueueHistory, readHistory, normalizeFilters } from "./reviewer-history-query";

test("serialize across navigation and skip work superseded while another query owns the gate", async () => {
  const client = new QueryClient();
  const current = new AbortController();
  const obsolete = new AbortController();
  const calls: string[] = [];
  const started = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<void>();
  const active = enqueueHistory(client, current.signal, () => {
    calls.push("first");
    started.resolve();
    return finished.promise;
  });
  await started.promise;
  current.abort();
  const pending = enqueueHistory(client, obsolete.signal, async () => {
    calls.push("obsolete");
  });
  obsolete.abort();
  const latest = enqueueHistory(client, new AbortController().signal, async () => {
    calls.push("latest");
  });

  expect(calls).toEqual(["first"]);
  finished.resolve();
  await active;
  await expect(pending).rejects.toThrow();
  await latest;
  expect(calls).toEqual(["first", "latest"]);
});

test("a failed read frees the next request", async () => {
  const client = new QueryClient();
  const { signal } = new AbortController();
  const first = enqueueHistory(client, signal, async () => {
    throw new Error("offline");
  });
  const next = enqueueHistory(client, signal, async () => "available");

  await expect(first).rejects.toThrow("offline");
  expect(await next).toBe("available");
});

test("trim and omit empty filters while preserving case-sensitive models and a full SHA", () => {
  expect(
    normalizeFilters({
      repository: "org/project ",
      sha: "A".repeat(40),
      model: "Model 1",
      provider: " ",
      pr: "12",
      outcome: "request_changes",
    })
  ).toEqual({
    repository: "org/project",
    sha: "a".repeat(40),
    model: "Model 1",
    pr: "12",
    outcome: "request_changes",
  });
});

const until = "2026-12-01T00:00:00.000Z";
const snapshot = "c".repeat(64);
const params = { period: "7d", project: "org/project", until, snapshot, offset: 8 };

test("reject another project's records even if the response claims a valid snapshot", async () => {
  const request = async () =>
    Response.json({
      status: "available",
      until,
      snapshot,
      rows: [{ repository: "org/other" }],
      totals: {},
      buckets: [],
      unavailable: [],
      total: 9,
    });

  await expect(readHistory(request, params)).rejects.toThrow(/project/);
});

test("reject a changed token or upper bound instead of rendering a different page", async () => {
  for (const changed of [{ snapshot: "b".repeat(64) }, { until: "2026-12-01T00:01:00.000Z" }]) {
    const request = async () =>
      Response.json({
        status: "available",
        until,
        snapshot,
        rows: [],
        totals: {},
        buckets: [],
        unavailable: [],
        total: 9,
        ...changed,
      });
    await expect(readHistory(request, params)).rejects.toThrow(/History changed/);
  }
});

test("a backend missing the aggregate contract fails before exposing unusable chart data", async () => {
  const response = async () =>
    Response.json({
      status: "available",
      until,
      snapshot,
      rows: [],
      totals: {},
      buckets: [],
      unavailable: [],
      total: 0,
    });
  await expect(readHistory(response, params)).rejects.toThrow(/does not support/);
});
