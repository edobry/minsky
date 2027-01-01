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
  const timestamps = screen.getAllByText("2026-11-24 00:00:00.000 UTC");
  expect(timestamps).toHaveLength(2);
  for (const timestamp of timestamps) expect(timestamp.getAttribute("datetime")).toBe(from);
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

test("the latest visible record opens its exact evidence without promoting timing to a verdict", async () => {
  const rows = historyRows([timing, { ...post, at: until }], [], [], from, until);
  const calls: string[] = [];
  show(async (path) => {
    calls.push(path);
    return Response.json(payload(rows));
  });
  const recent = await screen.findByRole("button", {
    name: /Latest record.*org\/first#7.*Timing only/,
  });
  expect(recent.textContent).not.toContain("Approved");
  fireEvent.click(recent);
  const panel = screen.getByRole("region", { name: "Record for org/first#7" });
  expect(panel.textContent).toContain("Record IDt7");
  expect(document.activeElement).toBe(panel);
  expect(calls).toHaveLength(1);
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
  expect(record.textContent).toContain("Estimated USD at API list prices$0.00");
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
  // The UI now opts into optional pass evidence on every page, including refreshes.
  const applied = {
    passes: "1",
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
    { project: "all", period: "7d", limit: PAGE_SIZE, passes: "1" },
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
  // The UI now opts into optional pass evidence on every page, including refreshes.
  const initial = { project: "all", period: "7d", limit: PAGE_SIZE, passes: "1" };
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

const measured = { passes: "available", titles: false } as const;
const one = {
  index: 0,
  role: "primary",
  parentIndex: null,
  mode: "initial",
  scope: "full",
  provider: "Brand",
  model: "A",
  outcome: "returned",
  calls: 2,
  retries: 1,
  coverage: "partial",
  supplied: 1,
  total: 1,
  unit: "diff",
  truncated: true,
} as const;
const two = {
  ...one,
  index: 1,
  parentIndex: 0,
  role: "second",
  mode: "verification",
  scope: "incremental",
  provider: "Second",
  model: "B",
  retries: undefined,
  unit: "chunks",
  supplied: 2,
  total: 5,
  truncated: false,
} as const;
const enriched = {
  ...payload([{ ...records[0]!, branch: "feature/one", passes: [one, two] }]),
  enrichment: measured,
};

test("restarts the selected bar with a fresh overview of the same window after a page changed", async () => {
  const calls: ApiFetchParams[] = [];
  const nextOverview = "d".repeat(64);
  let restart = false;
  show(async (_path, params) => {
    calls.push(params);
    if (params.offset) {
      restart = true;
      return Response.json({ code: "history_changed" }, { status: 409 });
    }
    if (!params.postedFrom)
      return Response.json({ ...enriched, snapshot: restart ? nextOverview : snapshot });
    return Response.json({
      ...enriched,
      ...payload(restart ? other : records, restart ? 1 : PAGE_SIZE + 1, filteredToken),
    });
  });
  fireEvent.click(await screen.findByRole("button", { name: /UTC.*1 posted/ }));
  fireEvent.click(await screen.findByRole("button", next));
  await screen.findByText(/History changed.*first page/);
  fireEvent.click(screen.getByRole("button", { name: "Restart history" }));
  await waitFor(() => expect(calls[3]).toMatchObject({ until }));
  await screen.findByRole("button", otherButton);
  expect(calls[4]).toMatchObject({ until, postedFrom: from, overview: nextOverview });
  expect(calls[4]).not.toHaveProperty("offset");
  expect(screen.getByRole("button", { name: "Clear interval" })).toBeDefined();
});

test("a supplied diff with known truncation is partial even with an unknown coverage label", async () => {
  const result = payload([{ ...records[0]!, passes: [{ ...one, coverage: "unknown" }] }]);
  show(async () => Response.json({ ...result, enrichment: measured }));
  fireEvent.click(await screen.findByRole("button", firstButton));
  const record = screen.getByRole("region", { name: "Record for org/first#7" });
  expect(record.textContent).toContain("1 of 1 diff · partial delivery · truncated");
});

test("an unknown model outside the selected interval does not hide a confirmed empty list", async () => {
  show(async (_path, params) =>
    Response.json(
      params.observedModel && params.postedFrom
        ? {
            ...payload([], 0, filteredToken),
            status: "partial",
            unavailable: ["observed identity"],
            enrichment: { ...measured, periodUnclassified: 1 },
          }
        : enriched
    )
  );
  fireEvent.click(await screen.findByRole("button", { name: /UTC.*1 posted/ }));
  fireEvent.change(await screen.findByLabelText("Observed model"), { target: { value: "B" } });
  fireEvent.click(screen.getByRole("button", search));
  await screen.findByText(/No matching records/);
  expect(
    screen.getByText(/Outside this selection, 1 record lacks enough pass evidence/)
  ).toBeDefined();
  expect(screen.queryByText(/Only available sources were searched/)).toBeNull();
});

test("no confirmed model match distinguishes missing evidence from zero matches", async () => {
  show(async (_path, params) =>
    Response.json(
      params.observedModel
        ? {
            ...payload([], 0, filteredToken),
            status: "partial",
            unavailable: ["observed identity"],
            enrichment: { ...measured, unclassified: 1 },
          }
        : enriched
    )
  );
  fireEvent.change(await screen.findByLabelText("Observed model"), { target: { value: "B" } });
  fireEvent.click(screen.getByRole("button", search));
  await screen.findByText(/1 record lacks enough pass evidence/);
  expect(screen.queryByText(/No matching records/)).toBeNull();
});

test("separates timing labels and branch from observed passes and reports omitted units", async () => {
  show(async () => Response.json(enriched));
  fireEvent.click(await screen.findByRole("button", firstButton));
  const record = screen.getByRole("region", { name: "Record for org/first#7" });
  expect(record.textContent).toContain("feature/one");
  expect(record.textContent).toContain("Timing providerSample");
  expect(record.textContent).toContain("Timing modelOne");
  expect(record.textContent).toContain("primary · initial · Brand / A");
  expect(record.textContent).toContain("second · verification · Second / B");
  expect(record.textContent).toContain("1 of 1 diff · partial delivery · truncated");
  expect(record.textContent).toContain("2 of 5 chunks · 3 omitted");
  expect(record.textContent).toContain("2 calls · 1 retry");
  expect(record.textContent).toContain("unknown retries");
  expect(record.textContent).not.toContain("0 omitted");
  expect(screen.getByText("1 posted verdict")).toBeDefined();
});

test("unknown coverage has no invented denominator or model when no call was made", async () => {
  const skipped = {
    ...one,
    total: null,
    supplied: 0,
    truncated: null,
    calls: 0,
    retries: 0,
    outcome: "skipped",
    coverage: "skipped",
  };
  show(async () =>
    Response.json({ ...enriched, rows: [{ ...enriched.rows[0], passes: [skipped] }] })
  );
  fireEvent.click(await screen.findByRole("button", firstButton));
  const record = screen.getByRole("region", { name: "Record for org/first#7" });
  expect(record.textContent).toContain("No model call recorded");
  expect(record.textContent).toContain("0 of unknown diff");
  expect(record.textContent).not.toMatch(/Brand|omitted/);
});

test("chart selection uses the UTC boundary without discarding filters, drafts or the overview", async () => {
  const requests: ApiFetchParams[] = [];
  show(async (_path, params) => {
    requests.push(params);
    return Response.json({ ...enriched, snapshot: params.postedFrom ? filteredToken : snapshot });
  });
  const bar = await screen.findByRole("button", { name: /UTC.*1 posted/ });
  const branch = screen.getByLabelText("Branch");
  fireEvent.change(branch, { target: { value: "one" } });
  fireEvent.change(screen.getByLabelText("Observed provider"), { target: { value: " Brand " } });
  fireEvent.change(screen.getByLabelText("Observed model"), { target: { value: "A" } });
  fireEvent.click(screen.getByRole("button", search));
  await screen.findByRole("button", firstButton);
  fireEvent.change(branch, { target: { value: "two" } });
  fireEvent.click(bar);
  await waitFor(() =>
    expect(requests.at(-1)).toMatchObject({
      postedFrom: from,
      until,
      branch: "one",
      observedProvider: "Brand",
      observedModel: "A",
      passes: "1",
    })
  );
  expect(bar.getAttribute("aria-pressed")).toBe("true");
  expect(screen.getByText(/Search to apply edits/)).toBeDefined();
  expect(screen.getByLabelText("Branch").getAttribute("value")).toBe("two");
  expect(screen.getByText("1 posted verdict")).toBeDefined();
  fireEvent.click(screen.getByRole("button", { name: "Clear interval" }));
  expect(bar.getAttribute("aria-pressed")).toBe("false");
  expect(screen.getByText(/Applied.*Branch one/)).toBeDefined();
});

test("switching period clears a bar and closes the old detail", async () => {
  const calls: ApiFetchParams[] = [];
  show(async (_path, params) => {
    calls.push(params);
    return Response.json(enriched);
  });
  fireEvent.click(await screen.findByRole("button", { name: /UTC.*1 posted/ }));
  await waitFor(() => expect(calls.at(-1)?.postedFrom).toBe(from));
  expect(calls.at(-1)?.overview).toBe(snapshot);
  fireEvent.click(await screen.findByRole("button", firstButton));
  fireEvent.click(screen.getByRole("button", { name: "30d" }));
  await waitFor(() => expect(calls.at(-1)?.period).toBe("30d"));
  expect(calls.at(-1)?.postedFrom).toBeUndefined();
  expect(screen.queryByRole("button", { name: "Clear interval" })).toBeNull();
  expect(screen.queryByText(sha)).toBeNull();
});

test("list rows expose observed provider and lens separately from timing", async () => {
  show(async () => Response.json(enriched));
  const row = await screen.findByRole("button", firstButton);
  expect(row.textContent).toContain("Brand / A");
  expect(row.textContent).toContain("initial");
  expect(row.textContent).toContain("+1 pass");
  fireEvent.click(row);
  expect(screen.getByRole("region", { name: "Record for org/first#7" }).textContent).toContain(
    "Timing modelOne"
  );
});

test("loss of pass evidence while filtering never reads as zero results", async () => {
  show(async (_path, params) =>
    Response.json(
      params.observedModel
        ? {
            status: "unavailable",
            total: null,
            enrichment: { ...measured, passes: "error" },
          }
        : enriched
    )
  );
  fireEvent.change(await screen.findByLabelText("Observed model"), { target: { value: "A" } });
  fireEvent.click(screen.getByRole("button", search));
  await screen.findByText(/Clear observed filters/);
  expect(screen.queryByText(/No matching records/)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
  await screen.findByRole("button", firstButton);
});

test("an older server offers the existing filters and explains the missing evidence", async () => {
  show(async () => Response.json(payload()));
  fireEvent.click(await screen.findByRole("button", firstButton));
  expect(screen.queryByLabelText("Observed provider")).toBeNull();
  expect(screen.queryByLabelText("Branch")).toBeNull();
  expect(screen.getByLabelText("Timing provider")).toBeDefined();
  expect(screen.getByText(/Provider, model, lens and coverage unknown/)).toBeDefined();
  expect(screen.getByText(/History backend lacks/)).toBeDefined();
});

test("an old backend cannot silently discard an active branch filter", async () => {
  show(async (_path, params) => Response.json(params.branch ? payload() : enriched));
  fireEvent.change(await screen.findByLabelText("Branch"), { target: { value: "other" } });
  fireEvent.click(screen.getByRole("button", search));
  await screen.findByText(/does not support these filters/);
  expect(screen.queryByRole("button", otherButton)).toBeNull();
});

test("keep model and lens filters distinct from timing labels and show applied filters when collapsed", async () => {
  const calls: Array<Parameters<HistoryRequest>[1]> = [];
  show(async (_path, params) => {
    calls.push(params);
    return Response.json(enriched);
  });
  const more = await screen.findByRole("button", { name: "Model filters" });
  expect(more.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(more);
  expect(more.getAttribute("aria-expanded")).toBe("true");
  fireEvent.change(screen.getByRole("textbox", { name: "Observed model" }), {
    target: { value: "A" },
  });
  fireEvent.change(screen.getByRole("textbox", { name: "Timing model" }), {
    target: { value: "One" },
  });
  fireEvent.click(screen.getByRole("button", search));
  await waitFor(() => expect(calls.at(-1)?.observedModel).toBe("A"));
  expect(calls.at(-1)?.model).toBe("One");
  fireEvent.click(more);
  expect(screen.getByText(/Applied.*Observed model A.*Timing model One/)).toBeDefined();
  expect(screen.getAllByText(/Finding outcomes aren’t recorded here yet/)).toHaveLength(1);
  expect(screen.queryByText(/quality score|false positive rate|fix rate/i)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
  expect(screen.queryByText(/Applied.*Observed model/)).toBeNull();
});
