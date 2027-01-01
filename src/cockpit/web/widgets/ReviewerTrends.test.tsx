import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { historyRows, summarize } from "../../reviewer-history/rows";
import type { HistoryData } from "./reviewer-history-query";
import { estimate, ReviewerTrends } from "./ReviewerTrends";

afterEach(cleanup);

const from = "2026-12-01T00:00:00.000Z";
const middle = "2026-12-01T01:00:00.000Z";
const until = "2026-12-01T02:00:00.000Z";
const key = { owner: "one", repo: "service", pr: 7, sha: "f".repeat(40), iteration: 1 };
const first = { ...key, at: from, source: "post", verdict: "approve", id: "p1" };
const timing = {
  ...key,
  at: middle,
  source: "timing",
  id: "t1",
  ms: 2000,
  input: 5300,
  output: 42,
  cached: 70,
  reasoning: 0,
  cost: 0,
  provider: "sample",
  model: "first",
};
const outside = { ...first, id: "p2", iteration: 2, at: until };
const records = historyRows(
  [first, timing, outside, { ...timing, id: "t2", iteration: 2, ms: 4000, cost: null }],
  [{ ...key, count: 0 }],
  [],
  from,
  until
);

function history(rows = records, unavailable: string[] = []): HistoryData {
  const available = !unavailable.includes("failures");
  const totals = summarize(
    rows,
    available,
    rows.filter((r) => r.timingAt)
  );
  return {
    status: unavailable.length ? "partial" : "available",
    snapshot: "a".repeat(64),
    from,
    until,
    total: rows.length,
    rows: [],
    totals,
    unavailable,
    buckets: [from, middle].map((start) => ({
      from: start,
      ...summarize(
        rows.filter((r) => r.at === start),
        available,
        rows.filter((r) => r.timingAt === start)
      ),
    })),
  };
}

test("whole-window samples include timing-only evidence without counting an extra post", () => {
  render(<ReviewerTrends data={history()} period="24h" />);
  const text = document.body.textContent;

  expect(text).toContain("1 posted verdict");
  expect(text).toContain("Median execution3s");
  expect(text).toContain("P95 execution3.9s");
  expect(text).toContain("2 execution samples");
  expect(text).toContain("Findings0");
  expect(text).toContain("Estimated USD$0.00");
  // Was "1 priced timing record": the count now says what share of the records it covers.
  expect(text).toContain("1 of 2 records with token counts");
  expect(text).toContain("API list prices, not a bill");
  expect(text).toContain("sample / first2");
  expect(text).toContain("Input10,600");
  expect(text).toContain("Output84");
  expect(text).toContain("Cached140");
  expect(text).toContain("Reasoning0");
});

test("intervals show the mix of posted verdicts and keep exact counts accessible", () => {
  const rows = historyRows(
    [
      first,
      { ...first, id: "p2", pr: 8, verdict: "request_changes" },
      { ...first, id: "p3", pr: 9, verdict: "comment" },
      { ...first, id: "p4", pr: 10, verdict: "approve" },
    ],
    [],
    [],
    from,
    until
  );
  render(<ReviewerTrends data={history(rows)} period="24h" />);
  const bar = screen.getByRole("button", {
    name: /4 posted · 2 approved · 1 changes requested · 1 commented/,
  });
  for (const label of ["Approved · 2", "Changes requested · 1", "Commented · 1"]) {
    expect(bar.contains(screen.getByTitle(label))).toBe(true);
  }
  expect(screen.getAllByRole("button", { name: /UTC · .* posted/ })).toHaveLength(2);
});

test("inspect an hourly UTC interval and both endpoints by keyboard", () => {
  render(<ReviewerTrends data={history()} period="24h" />);
  const last = screen.getByRole("button", { name: /01:00.*02:00 UTC.*0 posted/ });
  last.focus();
  fireEvent.keyDown(last, { key: "ArrowLeft" });
  const earlier = screen.getByRole("button", { name: /00:00.*01:00 UTC.*1 posted/ });

  expect(document.activeElement).toBe(earlier);
  expect(screen.getByText(/00:00.*01:00 UTC.*1 posted/)).toBeDefined();
  expect(screen.getByText("1 approved · 0 changes requested · 0 commented")).toBeDefined();
  fireEvent.keyDown(earlier, { key: "End" });
  expect(document.activeElement).toBe(last);
});

test("changing to a shorter period with the same end keeps its intervals keyboard-accessible", () => {
  const data = history([]);
  const windowFor = (days: number) => {
    const start = Date.parse(until) - days * 86_400_000;
    const buckets = Array.from({ length: days }, (_, index) => ({
      ...data.totals,
      from: new Date(start + index * 86_400_000).toISOString(),
    }));
    return { ...data, from: new Date(start).toISOString(), buckets };
  };
  const view = render(<ReviewerTrends data={windowFor(30)} period="30d" />);

  view.rerender(<ReviewerTrends data={windowFor(7)} period="7d" />);
  const last = screen.getByRole("button", { name: /2026-11-30.*2026-12-01.*0 posted/ });
  expect(last.tabIndex).toBe(0);
  expect(screen.getByText(/2026-11-30.*2026-12-01.*0 posted/)).toBeDefined();
});

test("an empty chart offers keyboard inspection without asking the reader to click missing bars", () => {
  const selected: (string | undefined)[] = [];
  render(
    <ReviewerTrends data={history([])} period="24h" selectInterval={(at) => selected.push(at)} />
  );
  expect(screen.queryByText(/Select a bar/)).toBeNull();
  const last = screen.getByRole("button", { name: /01:00.*02:00 UTC.*0 posted/ });
  last.focus();
  fireEvent.keyDown(last, { key: "Home" });
  expect(document.activeElement).toBe(
    screen.getByRole("button", { name: /00:00.*01:00 UTC.*0 posted/ })
  );
  expect(selected).toEqual([]);
});

test("an empty partial window reports missing sources and prices separately from zero", () => {
  render(<ReviewerTrends data={history([], ["findings", "failures"])} period="7d" />);
  const text = document.body.textContent;

  expect(text).toContain("0 posted verdicts");
  expect(text).toContain("FindingsUnavailable");
  expect(text).toContain("Retained latest failuresUnavailable");
  expect(text).toContain("Estimated USDUnknown");
  expect(text).toContain("0 of 0 records with token counts");
  expect(text).toContain("24-hour intervals");
  expect(text).not.toContain("$0.00");
});

test("an estimate of a dollar or more is shown in cents and a smaller one in full", () => {
  expect(estimate(459.427961)).toBe("$459.43");
  expect(estimate(1)).toBe("$1.00");
  expect(estimate(0.123456)).toBe("$0.123456");
  expect(estimate(0)).toBe("$0.00");
  expect(estimate(null)).toBe("Unknown");
});

test("plan-funded reviews show a list-price total and how many records it covers", () => {
  const tokens = { ...timing, cost: null, input: 1_000_000, cached: 600_000, output: 100_000 };
  const rows = (model: string) =>
    historyRows(
      [
        { ...tokens, model },
        { ...tokens, id: "t2", iteration: 2 },
      ],
      [],
      [],
      from,
      until
    );
  const view = render(<ReviewerTrends data={history(rows("gpt-6.2-sol"))} period="24h" />);
  expect(document.body.textContent).toContain("Estimated USD$1.86");
  expect(document.body.textContent).toContain("1 of 2 records with token counts");

  view.rerender(<ReviewerTrends data={history(rows("unlisted"))} period="24h" />);
  expect(document.body.textContent).toContain("Estimated USDUnknown");
  expect(document.body.textContent).toContain("0 of 2 records with token counts");
});
