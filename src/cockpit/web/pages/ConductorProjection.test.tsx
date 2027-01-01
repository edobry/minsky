import type { ReactElement } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, test } from "bun:test";
import { cleanup, render as renderBare, screen, within } from "@testing-library/react";
import { ConductorOutlook } from "./ConductorOutlook";
import { fetchCodexReading } from "../lib/conductor-claude";
import { parseAssessment } from "../lib/conductor";
import { resetSchema } from "../lib/conductor-reset";
import { resetExample } from "../lib/conductor-reset.fixtures";
import { fixtures } from "../lib/conductor-plan.states.fixtures";
import type { RouteTiming } from "@minsky/shared/work-outlook";

// The provider name links to the detail view, so every render needs a router.
const render = (ui: ReactElement) => renderBare(ui, { wrapper: MemoryRouter });
afterEach(cleanup);
const hour = 3600000;
const now = fixtures.behind.now;
const at = (hours: number) => now + hours * hour;
const week = { durationMinutes: 10080, observedAt: now, resetAt: at(48), usedPercent: 60 };
const short = { durationMinutes: 300, observedAt: now, resetAt: at(4), usedPercent: 10 };
const basis = {
  ...week,
  observedAt: now - 2000,
  measuredFrom: now - hour,
  expiresAt: now + 45000,
  lowPointsPerHour: 9,
  highPointsPerHour: 11,
};
const deadline = at(2);
const before = { startAt: now, endAt: deadline, endCause: "assumed-reset", durationMinutes: 10080 };
const after = { startAt: deadline, endAt: at(12), endCause: "runs-out", durationMinutes: 10080 };
const scenario = {
  assumption: "one-full-codex-week",
  deadline,
  bound: "by",
  expiresAt: now + 45000,
  windows: [week],
  before,
  after,
};
const notice = {
  ...resetExample(now),
  bound: "by",
  recentPointsPerHour: 10,
  targetPointsPerHour: 20,
  paceBasis: basis,
  conditionalCoverage: scenario,
};
const chart = () => within(screen.getByRole("figure", { name: "Capacity across providers" }));
const comparison = () => chart().queryByRole("region", { name: "If Codex resets" });
const row = (w: typeof week) => ({
  ...w,
  label: "Weekly",
  left: 100 - w.usedPercent,
  expiresAt: now + 90000,
  run: null,
  review: null,
});
const timing = (route: RouteTiming["route"], h: number, rows: (typeof week)[]): RouteTiming => ({
  route,
  assessedAt: now,
  windows: rows.map((w) => ({
    ...w,
    kind: w.durationMinutes === 300 ? "on-pace" : "runs-out",
    runsOutAt: w.durationMinutes === 300 ? null : at(h),
  })),
});

function page(
  input: unknown,
  otherHours = 6,
  windows = [week],
  out = 4,
  clock = now,
  executive = false
) {
  return (
    <ConductorOutlook
      now={clock}
      executive={executive}
      plan={{ state: "read", read: fixtures.behind.read }}
      pools={[
        { name: "Claude", rows: [row(week)] },
        { name: "Codex", rows: windows.map(row) },
      ]}
      timings={{
        claude: timing("claude", otherHours, [week]),
        codex: timing("codex", out, windows),
      }}
      resetOutlook={resetSchema.parse(input)}
    />
  );
}
test("keeps the ordinary duration and shows the shared gain only up to the next constraint", () => {
  const { rerender } = render(page(notice));
  expect(chart().getByText("4h together")).toBeDefined();
  expect(comparison()?.textContent).toContain("6h together");
  expect(comparison()?.textContent).toContain("Codex for 12h");
  expect(comparison()?.textContent).toContain("one full week");
  expect(comparison()?.textContent).toContain("9–11");
  expect(
    chart().getByRole("row", { name: "Codex" }).querySelector("[data-conditional]")
  ).toBeTruthy();
  rerender(page(notice, 1));
  expect(comparison()?.textContent).toContain("1h together");
  expect(comparison()?.textContent).toContain("Claude still runs out first");
  rerender(page(notice, 6, [week], 4, now + 45001));
  expect(comparison()).toBeNull();
  expect(chart().getByText(/Announced reset by/)).toBeDefined();
});
test("an earlier exhaustion leaves an interruption rather than a single uninterrupted total", () => {
  const gap = {
    ...scenario,
    before: { ...before, endAt: at(1), endCause: "runs-out" },
    after: { ...after, endAt: at(4.5) },
  };
  render(
    page(
      {
        ...notice,
        recentPointsPerHour: 40,
        paceBasis: { ...basis, lowPointsPerHour: 39, highPointsPerHour: 41 },
        conditionalCoverage: gap,
      },
      6,
      [week],
      1
    )
  );
  expect(comparison()?.textContent).toContain("Possible 1h gap on Codex");
  expect(comparison()?.textContent).toContain("2h 30m after");
  expect(comparison()?.textContent).not.toContain("4h 30m together");
});
test("only the independently protected shorter period is shown after a weekly refill", () => {
  const capped = {
    ...scenario,
    windows: [short, week],
    after: { ...after, durationMinutes: 300, endAt: at(4), endCause: "reassess" },
  };
  const { rerender } = render(
    page({ ...notice, conditionalCoverage: capped }, 6, [week, short], 4.5)
  );
  expect(comparison()?.textContent).toContain("5h renewal");
  expect(comparison()?.textContent).toContain("4h together");
  rerender(page({ ...notice, conditionalCoverage: { ...capped, after } }, 6, [week, short], 4.5));
  expect(comparison()).toBeNull();
  rerender(page(notice, 6, [week, short], 4.5));
  expect(comparison()).toBeNull();
});
test("unsupported or superseded coverage never removes an ordinary balance", () => {
  const { rerender } = render(page(notice));
  expect(comparison()).toBeTruthy();
  for (const patch of [
    { status: "uncertain" },
    { status: "cancelled" },
    { status: "expired" },
    { status: "confirmed" },
    { confirmation: "observed" },
    { sourceUrl: "https://example.org" },
    { bound: undefined },
    { paceBasis: undefined },
    { recentPointsPerHour: 0 },
    { paceBasis: { ...basis, observedAt: now + 10 } },
    { paceBasis: { ...basis, lowPointsPerHour: 11 } },
    { paceBasis: { ...basis, usedPercent: 45 } },
    ...[
      { bound: "at" },
      { before: null, after: null },
      { before: { ...before, endAt: at(1) } },
      { windows: [week, week] },
      { windows: [{ ...week, observedAt: now - 1 }] },
      { windows: [{ ...week, usedPercent: 61 }] },
      { after: { ...after, startAt: now } },
      { after: { ...after, endAt: at(172) } },
      { deadline: at(3) },
      { after: "no" },
    ].map((detail) => ({ conditionalCoverage: { ...scenario, ...detail } })),
  ]) {
    rerender(page({ ...notice, ...patch }));
    expect(comparison()).toBeNull();
    expect(
      chart().getByRole("meter", { name: "Codex · Weekly" }).getAttribute("aria-valuenow")
    ).toBe("40");
  }
});

// Check both sides of a minute label. A 1 ms gap must never look a minute long.
test.each([-1, 0])("a 1 ms gap starting %i ms from the minute is conditional", (offset) => {
  const limit = deadline + offset;
  const end = limit + 1;
  const split = {
    ...notice,
    deadline: end,
    conditionalCoverage: {
      ...scenario,
      deadline: end,
      before: { ...before, endAt: limit, endCause: "runs-out" },
      after: { ...after, startAt: end },
    },
  };
  const { rerender } = render(page(split, 1, [week], (limit - now) / hour));
  const summary = comparison()?.textContent;
  expect(summary).toContain("Possible <1 min gap on Codex");
  expect(summary).toContain("could reset earlier");
  const gap = Array.from(comparison()?.querySelectorAll("details p") ?? []).find((p) =>
    p.textContent?.includes("No measured coverage")
  );
  expect(gap?.textContent).toContain("<1 min");
  expect(gap?.textContent).not.toContain(" – ");
  for (const duration of [2, 2 + 1 / hour]) {
    rerender(page(notice, 1, [week], duration));
    expect(comparison()?.textContent).not.toContain("gap on Codex");
    expect(comparison()?.textContent).toContain("Assumes one full week");
  }
});

test("a newer matching passive sample may follow the saved reset decision", () => {
  const asOf = now - 1;
  const coverage = { ...scenario, before: { ...before, startAt: asOf } };
  const saved = { ...notice, asOf, conditionalCoverage: coverage };
  const { rerender } = render(page(saved));
  expect(comparison()?.textContent).toContain("Codex for 12h");
  const future = { ...week, observedAt: now + 1 };
  const newer = { ...coverage, windows: [future] };
  rerender(page({ ...saved, conditionalCoverage: newer }, 6, [future]));
  expect(comparison()).toBeNull();
});

test("a direct reset measurement does not imply a saved series of rates", () => {
  const { rerender } = render(page(notice));
  expect(comparison()?.textContent).toContain("Measured 10 points");
  expect(comparison()?.textContent).toContain("9–11");
  const showHistory = (target: boolean) => (
    <ConductorOutlook
      now={now}
      paceHistory={{
        from: now - hour,
        asOf: now,
        truncated: false,
        targets: target ? [{ at: now - hour, until: at(1), pointsPerHour: 5 }] : [],
      }}
      pools={[{ name: "Codex", rows: [row(week)] }]}
      timings={{ codex: timing("codex", 4, [week]) }}
      resetOutlook={resetSchema.parse(notice)}
    />
  );
  rerender(showHistory(false));
  const history = screen.getByRole("region", { name: "Pace and decisions" });
  expect(history.textContent).toContain("No pace history in this range");
  expect(history.querySelector("[data-rate]")).toBeNull();
  rerender(showHistory(true));
  const plot = history.querySelector("[data-target]")?.closest("svg")?.parentElement;
  expect(plot?.nextElementSibling?.querySelector('button[aria-label^="Explore "]')).toBeTruthy();
  expect(history.textContent).toContain("No pace history in this range");
  expect(history.querySelector("[data-rate]")).toBeNull();
  expect(comparison()?.textContent).toContain("Measured 10 points");
});

test("expiry removes only the conditional extension and leaves the scale steady", () => {
  const view = (clock: number) => page(notice, 6, [week], 4, clock, true);
  const { rerender } = render(view(now));
  const codex = () => screen.getByRole("row", { name: "Codex" });
  const bar = () => codex().querySelector<HTMLElement>("[data-through]");
  const width = () => parseFloat(bar()?.style.width ?? "");
  const start = width();
  expect(start).toBeGreaterThan(0);
  // The line always covers seven days, so four hours stay a small part of it.
  expect(start).toBeCloseTo(100 * (4 / 168), 1);
  const conditional = () => within(codex()).queryByRole("img", { name: /^If reset, until/ });
  expect(conditional()).not.toBeNull();
  rerender(view(basis.expiresAt));
  expect(conditional()).toBeNull();
  expect(codex().textContent).toContain("40%");
  expect(bar()?.getAttribute("data-through")).toBe(String(at(4)));
  expect(width()).toBeLessThanOrEqual(start);
  expect(width()).toBeGreaterThan(start - 1);
  rerender(view(now + 91_000));
  expect(bar()).toBeNull();
});

const recheckBefore = {
  startAt: now,
  endAt: short.resetAt,
  endCause: "reassess",
  durationMinutes: 300,
};
const earlierLimit = {
  ...scenario,
  deadline: at(6),
  windows: [short, week],
  before: recheckBefore,
  after: null,
  unavailableReason: "short-limit",
};
const dueLater = { ...notice, deadline: at(6), conditionalCoverage: earlierLimit };
const recheckText = "Recheck the 5h limit";

test("the private reading retains a shorter reassessment without promising the time after it", async () => {
  const windows = [week, short];
  const body = {
    status: "ok",
    reading: {
      kind: "assessment",
      provider: "openai",
      assessedAt: now,
      collection: { status: "collected" },
      observations: windows.map((w) => ({
        ...w,
        allowance: { limitId: "codex", scope: "none", durationMinutes: w.durationMinutes },
        headroomPercent: 100 - w.usedPercent,
        expiresAt: now + 90000,
        freshness: "fresh",
        availability: "answered",
        applicability: "applies",
        reported: true,
        demandPercentPoints: null,
        gaps: ["missing-demand"],
      })),
    },
    outlook: {
      route: "codex",
      assessedAt: now,
      windows: [
        { ...week, kind: "runs-out", runsOutAt: at(5) },
        { ...short, kind: "on-pace", runsOutAt: null },
      ],
    },
    resetOutlook: dueLater,
  };
  // Finish the reader's actual request timer without changing AbortSignal for other tests.
  let timer: Promise<void> | undefined;
  const reply = async (_url: unknown, init?: RequestInit) => {
    const signal = init?.signal;
    if (signal && !signal.aborted) {
      timer = new Promise<void>((done) =>
        signal.addEventListener("abort", () => done(), { once: true })
      );
    }
    return Response.json(body);
  };
  const read = await fetchCodexReading(reply as typeof fetch, undefined, 1);
  await timer;
  if (read.status !== "ok") throw new Error("Expected a Codex reading");
  expect(read.resetOutlook?.conditionalCoverage).toMatchObject({
    unavailableReason: "short-limit",
  });
  const snapshot = parseAssessment(read.text, now);
  const view = (executive: boolean, clock = now) => (
    <ConductorOutlook
      now={clock}
      executive={executive}
      pools={[{ name: snapshot.source, rows: snapshot.rows }]}
      timings={{ codex: read.outlook }}
      resetOutlook={read.resetOutlook}
    />
  );
  const { rerender } = render(view(true));
  for (const executive of [true, false]) {
    rerender(view(executive));
    const codex = screen.getByRole("row", { name: "Codex" });
    if (executive) {
      // The first screen draws the recheck on the week line and promises nothing after it.
      const recheck = within(codex).getByRole("img", { name: /^Recheck in/ });
      expect(recheck.getAttribute("data-through")).toBe(String(short.resetAt));
      expect(within(codex).queryByRole("img", { name: /^If reset/ })).toBeNull();
      expect(codex.textContent).toContain("40%");
      expect(codex.querySelectorAll(`a[href="${notice.sourceUrl}"]`)).toHaveLength(1);
      continue;
    }
    expect(codex.textContent).toContain(recheckText);
    expect(codex.textContent?.match(/Recheck/g)).toHaveLength(1);
    expect(codex.querySelector("time[data-recheck]")?.getAttribute("datetime")).toBe(
      new Date(short.resetAt).toISOString()
    );
    expect(codex.textContent).toContain("Coverage through the reset deadline is unknown");
    expect(codex.textContent).not.toMatch(/May run out|Should last through|If reset/);
    expect(codex.querySelectorAll('a[href="' + notice.sourceUrl + '"]')).toHaveLength(1);
    expect(codex.querySelector("[data-conditional]")).toBeNull();
    expect(screen.queryByRole("region", { name: "If Codex resets" })).toBeNull();
    rerender(view(executive, basis.expiresAt));
    expect(codex.textContent).not.toContain(recheckText);
    expect(codex.textContent).toContain("40%");
  }
});

test("a five-hour comparison needs the matching current lane, span and reason", () => {
  const show = (patch: object, rows = [week, short], out = 5) =>
    page({ ...dueLater, conditionalCoverage: { ...earlierLimit, ...patch } }, 6, rows, out);
  const { rerender } = render(show({}));
  const codex = () => chart().getByRole("row", { name: "Codex" });
  expect(codex().textContent).toContain(recheckText);
  for (const patch of [
    { unavailableReason: undefined },
    { unavailableReason: "unknown-pace" },
    { unavailableReason: "unrecognized" },
    { before: null },
    { before: { ...recheckBefore, endAt: at(4) - 1 } },
    { before: { ...recheckBefore, startAt: now + 1 } },
    { before: { ...recheckBefore, durationMinutes: 10080 } },
    { before: { ...recheckBefore, endCause: "runs-out" } },
    { windows: [week, { ...short, observedAt: now - 1 }] },
    { expiresAt: now },
  ]) {
    rerender(show(patch));
    expect(codex().textContent).not.toContain(recheckText);
    expect(codex().textContent).toContain("40%");
  }
  rerender(show({}, [week, short], 3));
  expect(codex().textContent).not.toContain(recheckText);
  rerender(
    page({ ...notice, conditionalCoverage: { ...scenario, unavailableReason: "short-limit" } })
  );
  expect(comparison()).toBeNull();
});
