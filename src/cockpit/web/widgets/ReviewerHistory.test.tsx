import { afterEach, beforeEach, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { historyRows, summarize } from "../../reviewer-history/rows";
import type { ApiFetchParams } from "../lib/api-client";
import { startFakeClock, stopFakeClock } from "../test-utils/fake-clock";
import { ReviewerHistory } from "./ReviewerHistory";
import { PAGE_SIZE, type HistoryData, type HistoryRequest } from "./reviewer-history-query";

beforeEach(startFakeClock);
afterEach(() => {
  cleanup();
  stopFakeClock();
});

const from = "2026-11-24T00:00:00.000Z";
const until = "2026-12-01T00:00:00.000Z";
const snapshot = "c".repeat(64);
const filteredToken = "f".repeat(64);
const sha = "d".repeat(40);
const post = {
  id: "p7",
  owner: "org",
  repo: "first",
  pr: 7,
  sha,
  iteration: 2,
  source: "post",
  verdict: "approve",
  at: from,
};
const timing = {
  ...post,
  id: "t7",
  source: "timing",
  ms: 800,
  provider: "Sample",
  model: "One",
  cost: 0,
  input: 0,
};
const records = historyRows(
  [post, timing, { ...post, repo: "other", id: "p8" }],
  [],
  [],
  from,
  until
);
const other = records.filter((r) => r.repository === "org/other");
const firstButton = { name: /Inspect org\/first#7/ };
const otherButton = { name: /Inspect org\/other#7/ };
const refresh = { name: "Refresh history" };
const next = { name: "Next page" };
const search = { name: "Search" };

function payload(rows = records, total = rows.length, token = snapshot): HistoryData {
  const totals = summarize(
    rows,
    true,
    rows.filter((row) => row.timingAt)
  );
  return {
    from,
    until,
    rows,
    total,
    totals,
    snapshot: token,
    status: "available",
    unavailable: [],
    buckets: [{ from, ...totals }],
  };
}

function show(request: HistoryRequest, initial: string | null = null) {
  const client = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
  const content = (project: string | null) => (
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <ReviewerHistory project={project} request={request} />
      </MemoryRouter>
    </QueryClientProvider>
  );
  const view = render(content(initial));
  return (project: string | null) => view.rerender(content(project));
}

test("inspect the precise source, join, full SHA and timing and restore keyboard focus", async () => {
  show(async () => Response.json(payload()));
  const toggle = await screen.findByRole("button", firstButton);
  toggle.focus();
  fireEvent.click(toggle);
  expect(screen.getByText(sha)).toBeDefined();
  expect(screen.getByText("p7")).toBeDefined();
  expect(screen.getByText("Matched")).toBeDefined();
  const close = screen.getByRole("button", { name: "Close record" });
  close.focus();
  fireEvent.keyDown(close, { key: "Escape" });
  expect(document.activeElement).toBe(toggle);
  expect(screen.queryByText(sha)).toBeNull();

  fireEvent.click(screen.getByRole("button", otherButton));
  const link = screen.getByRole("link", { name: "Open org/other#7" });
  expect(link.getAttribute("href")).toBe("/changeset/org%2Fother%237");
  expect(screen.getByText("Unmatched")).toBeDefined();
  expect(screen.getByText("p8")).toBeDefined();
});

test("timing-only evidence names the matched post as outside the period", async () => {
  const rows = historyRows([timing, { ...post, at: until }], [], [], from, until);
  show(async () => Response.json(payload(rows)));
  const toggle = await screen.findByRole("button", firstButton);
  expect(toggle.textContent).toContain("Timing only");
  expect(toggle.getAttribute("aria-label")).toBe(
    `Inspect org/first#7, timing t7, ${from}, Timing only`
  );
  expect(screen.getByText("0 posted verdicts")).toBeDefined();

  fireEvent.click(toggle);
  const record = screen.getByRole("region", { name: "Record for org/first#7" });
  expect(record.textContent).toContain("OutcomeTiming only");
  expect(record.textContent).toContain("Verdict from post outside this periodApproved");
  expect(record.textContent).toContain("JoinMatched");
});

test("repository validation stops a malformed search and allows an owner and repo", async () => {
  const requests: ApiFetchParams[] = [];
  show(async (_path, params) => {
    requests.push(params);
    return Response.json(payload(params.repository ? other : records));
  });
  const input = await screen.findByLabelText("Repository");
  const submit = screen.getByRole("button", search);

  fireEvent.change(input, { target: { value: "org//other" } });
  if (!(input instanceof HTMLInputElement)) throw new Error("Expected repository input");
  expect(input.validity.patternMismatch).toBe(true);
  fireEvent.click(submit);
  expect(requests).toHaveLength(1);

  fireEvent.change(input, { target: { value: "org/other" } });
  expect(input.validity.valid).toBe(true);
  fireEvent.click(submit);
  await screen.findByText(/Applied · Repository org\/other/);
  await waitFor(() => expect(requests.at(-1)?.repository).toBe("org/other"));
  expect(requests).toHaveLength(2);
});

test("server filtering and pagination keep period totals and use the filtered snapshot", async () => {
  const requests: ApiFetchParams[] = [];
  show(async (path, params) => {
    expect(path).toBe("/api/reviewer/history");
    requests.push(params);
    if (!params.repository) return Response.json(payload());
    if (params.offset) return Response.json(payload(other, PAGE_SIZE + 1, filteredToken));
    const page = Array.from({ length: PAGE_SIZE }, (_, i) => ({ ...other[0], id: String(i) }));
    return Response.json({ ...payload(other, PAGE_SIZE + 1, filteredToken), rows: page });
  });
  fireEvent.click(await screen.findByRole("button", firstButton));
  for (const [label, value] of [
    ["Repository", "org/other"],
    ["PR", "7"],
    ["Full SHA", sha.toUpperCase()],
    ["Timing provider", "Sample"],
    ["Timing model", "One"],
  ] as const) {
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
  }
  fireEvent.click(screen.getByRole("button", search));
  fireEvent.click(await screen.findByRole("button", next));
  await screen.findByRole("button", otherButton);
  const applied = {
    project: "all",
    period: "7d",
    limit: PAGE_SIZE,
    repository: "org/other",
    pr: "7",
    sha,
    provider: "Sample",
    model: "One",
    until,
  };
  expect(requests).toEqual([
    { project: "all", period: "7d", limit: PAGE_SIZE },
    applied,
    { ...applied, snapshot: filteredToken, offset: PAGE_SIZE },
  ]);
  expect(screen.queryByText("p7")).toBeNull();
  expect(screen.getByText("2 posted verdicts")).toBeDefined();
  fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
  await screen.findByRole("button", firstButton);
  expect(requests).toHaveLength(3);
  expect(screen.queryByRole("button", next)).toBeNull();
});

test("changing project cancels queued scopes and never shows an old result", async () => {
  const pending = Promise.withResolvers<Response>();
  const calls: ApiFetchParams[] = [];
  const select = show(async (_path, params) => {
    calls.push(params);
    return params.project === "all" ? pending.promise : Response.json(payload(other));
  });
  await waitFor(() => expect(calls).toHaveLength(1));
  select("org/first");
  select("org/other");
  expect(calls).toHaveLength(1);
  pending.resolve(Response.json(payload()));
  await screen.findByRole("button", otherButton);
  expect(screen.queryByRole("button", firstButton)).toBeNull();
  expect(calls.map((r) => r.project)).toEqual(["all", "org/other"]);
});

test("409 explains the changed history and refresh discards the old page and detail", async () => {
  const calls: ApiFetchParams[] = [];
  show(async (_path, params) => {
    calls.push(params);
    if (params.offset) return Response.json({ code: "history_changed" }, { status: 409 });
    return Response.json(calls.length === 1 ? payload(records, PAGE_SIZE + 1) : payload(other));
  });
  fireEvent.click(await screen.findByRole("button", firstButton));
  fireEvent.click(screen.getByRole("button", next));
  await screen.findByText(/History changed.*first page/);
  expect(screen.queryByRole("button", firstButton)).toBeNull();
  expect(screen.queryByText(sha)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Restart history" }));
  expect(document.activeElement).toBe(screen.getByRole("heading", { name: "History" }));
  await waitFor(() => expect(screen.queryByRole("button", next)).toBeNull());
  await screen.findByRole("button", otherButton);
  expect(calls[1]).toMatchObject({ until, snapshot, offset: PAGE_SIZE });
  const initial = { project: "all", period: "7d", limit: PAGE_SIZE };
  expect(calls).toEqual([initial, { ...initial, until, snapshot, offset: PAGE_SIZE }, initial]);
  expect(screen.queryByText(/History changed/)).toBeNull();
});

test("restart a filtered search with a new snapshot even if the clock has not advanced", async () => {
  let changed = false;
  const tokens: string[] = [];
  show(async (_path, params) => {
    if (params.offset) {
      changed = true;
      return Response.json({ code: "history_changed" }, { status: 409 });
    }
    if (!params.pr)
      return Response.json(payload(records, records.length, changed ? "a".repeat(64) : snapshot));
    const token = changed ? "b".repeat(64) : filteredToken;
    tokens.push(token);
    return Response.json(
      changed ? payload(other, 1, token) : payload(records, PAGE_SIZE + 1, token)
    );
  });
  fireEvent.change(await screen.findByLabelText("PR"), { target: { value: "7" } });
  fireEvent.click(screen.getByRole("button", search));
  fireEvent.click(await screen.findByRole("button", next));
  fireEvent.click(await screen.findByRole("button", { name: "Restart history" }));
  await waitFor(() => expect(tokens).toEqual([filteredToken, "b".repeat(64)]));
  expect(screen.queryByRole("button", firstButton)).toBeNull();
  await screen.findByRole("button", otherButton);
});

test("retry an old backend from the history section without leaving it", async () => {
  let available = false;
  show(async () =>
    available ? Response.json(payload(records.slice(0, 1))) : new Response(null, { status: 404 })
  );
  const retry = await screen.findByRole("button", { name: "Retry history" });
  available = true;
  fireEvent.click(retry);
  await screen.findByRole("button", firstButton);
  expect(screen.getByText("1 record")).toBeDefined();
  expect(document.activeElement).toBe(screen.getByRole("heading", { name: "History" }));
});

test("edits leave applied filters visible across a period change", async () => {
  const requests: ApiFetchParams[] = [];
  show(async (_path, params) => {
    requests.push(params);
    return Response.json(payload());
  });
  const field = await screen.findByLabelText("PR");
  fireEvent.change(field, { target: { value: "7" } });
  expect(screen.getByText(/Search to apply edits/)).toBeDefined();
  fireEvent.click(screen.getByRole("button", search));
  await screen.findByText(/Applied.*PR 7/);
  expect(screen.queryByText(/Search to apply edits/)).toBeNull();
  fireEvent.change(field, { target: { value: "8" } });
  fireEvent.click(screen.getByRole("button", { name: "24h" }));
  await waitFor(() => expect(requests.at(-1)).toMatchObject({ period: "24h", pr: "7" }));
  expect(screen.getByText(/Applied.*PR 7/)).toBeDefined();
  expect(screen.getByText(/Search to apply edits/)).toBeDefined();
  expect(screen.queryByText(/Applied.*PR 8/)).toBeNull();
});

test("successful empty and partial results stay distinct from a stale snapshot on refresh failure", async () => {
  let response = () =>
    Response.json({ ...payload([]), status: "partial", unavailable: ["failures"] });
  show(async () => response());
  await screen.findByText(/No records in this period/);
  expect(screen.getByText(/Partial history.*failures/)).toBeDefined();

  response = () => Response.json({ error: "Reviewer history busy or timed out" }, { status: 503 });
  fireEvent.click(screen.getByRole("button", refresh));
  await screen.findByText(/Showing stale history/);
  expect(screen.getByText(/0 posted verdicts/)).toBeDefined();
});

test.each([
  [() => new Response("<html>old app</html>"), /does not support/],
  [() => new Response(null, { status: 404 }), /does not support/],
  [() => Response.json({ error: "Reviewer history busy or timed out" }, { status: 503 }), /busy/],
  [() => Response.json({ status: "unavailable", total: null }), /is unavailable/],
] as const)("history failure never becomes zero records (%#)", async (response, message) => {
  show(async () => response());
  await screen.findByText(message);
  expect(screen.queryByText(/0 posted verdicts|No records in this period/)).toBeNull();
});
