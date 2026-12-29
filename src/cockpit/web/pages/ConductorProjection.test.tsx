import { afterEach, expect, test } from "bun:test";
import { cleanup, render, screen, within } from "@testing-library/react";
import { ConductorOutlook } from "./ConductorOutlook";
import { resetSchema } from "../lib/conductor-reset";
import { resetExample } from "../lib/conductor-reset.fixtures";
import { fixtures } from "../lib/conductor-plan.states.fixtures";
import type { RouteTiming } from "@minsky/shared/work-outlook";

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
function page(input: unknown, otherHours = 6, windows = [week], out = 4, clock = now) {
  const t = (route: RouteTiming["route"], h: number, rows: (typeof week)[]): RouteTiming => ({
    route,
    assessedAt: now,
    windows: rows.map((w) => ({
      ...w,
      kind: w.durationMinutes === 300 ? "on-pace" : "runs-out",
      runsOutAt: w.durationMinutes === 300 ? null : at(h),
    })),
  });
  return (
    <ConductorOutlook
      now={clock}
      plan={{ state: "read", read: fixtures.behind.read }}
      pools={[
        { name: "Claude", rows: [row(week)] },
        { name: "Codex", rows: windows.map(row) },
      ]}
      timings={{ claude: t("claude", otherHours, [week]), codex: t("codex", out, windows) }}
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
  expect(comparison()?.textContent).toContain("1h gap on Codex");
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
