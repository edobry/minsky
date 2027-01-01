import { afterEach, expect, test } from "bun:test";
import { cleanup, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import type { RouteTiming } from "@minsky/shared/work-outlook";
import { checkPaceRead } from "../lib/conductor-plan";
import { fixtures } from "../lib/conductor-plan.states.fixtures";
import { hour, incompleteFleet } from "../lib/conductor-fleet.fixtures";
import { FIVE_HOURS, WEEK } from "../lib/conductor-allowance";
import { ConductorOutlook } from "./ConductorOutlook";

afterEach(cleanup);
const now = fixtures.behind.now;
const after = (hours: number) => now + hours * hour;
const weekly = after(48);
const week = {
  left: 15,
  observedAt: now,
  resetAt: weekly,
  expiresAt: now + 90000,
  label: "Weekly",
  durationMinutes: WEEK,
  run: null,
  review: null,
};
const short = { ...week, left: 12, durationMinutes: FIVE_HOURS, resetAt: after(4) };

function sample(
  { durationMinutes, resetAt }: typeof week,
  hours: number | null
): RouteTiming["windows"][number] {
  return {
    durationMinutes,
    observedAt: now,
    resetAt,
    kind: hours === null ? "on-pace" : "runs-out",
    runsOutAt: hours === null ? null : after(hours),
  };
}
type Options = {
  worker?: boolean;
  matched?: boolean;
  recheck?: boolean;
  shortLimit?: "first" | "missing" | "recheck";
  codex?: number;
  codexRenewal?: boolean;
  partial?: boolean;
  delayed?: boolean;
  ambiguous?: boolean;
  held?: boolean;
};
function page({
  worker,
  matched = true,
  recheck,
  shortLimit,
  codex = 8,
  codexRenewal,
  partial,
  delayed,
  ambiguous,
  held,
}: Options = {}) {
  const read = fixtures.behind.read;
  const absent = { known: false, reason: "not-in-plan" };
  const known = (value: number) => ({ known: true, value });
  const { forecast } = read;
  const stop = { state: "at", earliest: after(2), latest: after(ambiguous ? 3 : 2), open: false };
  const pace = { known: true, perHour: 5, readings: 3, from: now - hour, to: now, windowMs: hour };
  const plan = checkPaceRead({
    ...read,
    assembledAt: now,
    events: [],
    series: [],
    plan: {
      ...read.plan,
      chosenAt: now - 2 * hour,
      recordedAt: now - 2 * hour,
      validUntil: known(weekly),
      dailySharePoints: absent,
      pacePerHourNow: absent,
      stopLinePercent: worker ? known(95) : absent,
      reservePoints: worker ? known(5) : absent,
      targets: [],
    },
    course: { state: "none", reason: "plan-states-no-course" },
    today: { state: "unknown", reason: "no-day" },
    levels: read.levels.map((l) => {
      if (l.level === "five-hour" && !shortLimit)
        return { level: l.level, state: "unknown", reason: "no-reading" };
      const row =
        l.level === "five-hour" ? short : { ...week, resetAt: recheck ? after(6) : weekly };
      return {
        ...l,
        state: "read",
        usedPercent: 100 - row.left,
        readAt: now,
        ageMs: 0,
        renewsAt: row.resetAt,
      };
    }),
    forecast: {
      ...forecast,
      inputs: {
        ...forecast.inputs,
        usedPercent: known(85),
        readAt: known(matched ? now : now - 1),
        renewsAt: known(weekly),
        stopLinePercent: known(95),
        paces: [pace],
      },
      measured: {
        ...forecast.measured,
        withoutReset: { ...forecast.measured.withoutReset, newWorkStops: stop },
      },
    },
    verdict: held
      ? { value: "paused-by-five-hour-window", usedPercent: 85, until: after(4) }
      : { value: "no-pace-target", usedPercent: 85 },
    fleetPace: partial ? incompleteFleet("unconverted", now) : undefined,
  });
  const codexWeek = { ...week, left: 80, resetAt: codexRenewal ? after(codex) : weekly };
  const balance = recheck ? { ...week, resetAt: after(6) } : week;
  const windows = [sample(balance, recheck ? null : worker ? 3 : 2)];
  if (shortLimit && shortLimit !== "missing")
    windows.push(sample(short, shortLimit === "first" ? 1 : null));
  return (
    <MemoryRouter>
      <ConductorOutlook
        executive
        now={delayed ? now + 300000 : now}
        pools={[
          { name: "Claude", rows: shortLimit ? [balance, short] : [balance] },
          { name: "Codex", rows: [codexWeek] },
          { name: "Grok Build", rows: [] },
        ]}
        plan={plan}
        timings={{
          claude: { route: "claude", assessedAt: now, windows },
          codex: {
            route: "codex",
            assessedAt: now,
            windows: [sample(codexWeek, codexRenewal ? null : codex)],
          },
        }}
      />
    </MemoryRouter>
  );
}

const title = () => screen.getByRole("heading", { level: 1 }).textContent;
const row = (name: string) => within(screen.getByRole("row", { name }));

test("reports the first limit of simultaneous use and what remains at the other rate", () => {
  render(page());
  expect(title()).toBe("2h together");
  expect(screen.getByText("2/3 timed")).toBeDefined();
  expect(screen.getByText("Claude · weekly limit")).toBeDefined();
  expect(screen.getByText("Codex +6h")).toBeDefined();
  expect(screen.getByText("At current rates")).toBeDefined();
  expect(row("Codex").getByRole("img", { name: /Limit in 8h/ })).toBeDefined();
});

test("a renewal prompts a new check without predicting depletion or a refill", () => {
  render(page({ recheck: true }));
  // Preserve the simultaneous duration in the headline. The recheck needs
  // to be visible beside its date and on the individual line as well.
  expect(title()).toBe("6h together");
  expect(screen.getByText("Recheck")).toBeDefined();
  expect(row("Claude").getByRole("img", { name: /^Recheck in 6h/ })).toBeDefined();
  expect(screen.getByText("Claude · weekly renewal")).toBeDefined();
  expect(screen.queryByText(/Claude · weekly limit/)).toBeNull();
});

test("keeps other coverage after a check and names a later provider's own renewal", () => {
  const { rerender } = render(page({ recheck: true }));
  expect(title()).toBe("6h together");
  expect(screen.getByText("Codex +2h")).toBeDefined();
  expect(screen.getByText("at its own pace")).toBeDefined();
  rerender(page({ codexRenewal: true }));
  expect(title()).toBe("2h together");
  expect(screen.getByText("Codex +6h until renewal")).toBeDefined();
  expect(row("Codex").getByRole("img", { name: /Recheck in 8h/ })).toBeDefined();
});

test("a matching worker stop replaces the time to spend the reserve, even with no route price", () => {
  const { rerender } = render(page({ worker: true, partial: true }));
  expect(title()).toBe("2h together");
  expect(screen.getByText("Claude · worker limit")).toBeDefined();
  expect(screen.getByText("Codex +6h")).toBeDefined();
  expect(row("Claude").getByRole("img", { name: /Worker limit in 2h/ })).toBeDefined();
  expect(screen.getByRole("figure", { name: "Pace across Minsky" }).textContent).toContain(
    "Codex alone"
  );
  const report = screen.getByRole("figure", { name: "Pace across Minsky" });
  expect(report.textContent).not.toContain("Combined duration unknown");
  expect(report.querySelector("svg")).toBeNull();
  expect(report.textContent).toContain("Pace set");
  expect(report.textContent).toContain("6 jobs/h");
  rerender(page({ worker: true, matched: false }));
  expect(title()).toBe("8h on Codex");
  expect(row("Claude").queryByRole("img", { name: /limit in/i })).toBeNull();
});

test("an earlier short limit binds and a missing one never silently adds time", () => {
  const { rerender } = render(page({ worker: true, shortLimit: "first" }));
  expect(title()).toBe("1h together");
  expect(screen.getByText("Claude · 5h limit")).toBeDefined();
  rerender(page({ worker: true, shortLimit: "missing" }));
  expect(title()).toBe("8h on Codex");
  rerender(page({ worker: true, shortLimit: "recheck" }));
  expect(title()).toBe("2h together");
  rerender(page({ worker: true, shortLimit: "recheck", held: true }));
  expect(title()).toBe("8h on Codex");
});

test("an uncertain worker limit is marked as an earliest time, without an exact extension", () => {
  const { rerender } = render(page({ worker: true, ambiguous: true }));
  expect(title()).toBe("At least 2h together");
  expect(screen.getByText("Claude · worker limit")).toBeDefined();
  expect(screen.queryByText("Codex +6h")).toBeNull();
  rerender(page({ worker: true, delayed: true }));
  expect(screen.queryByText(/together|8h on Codex|worker limit$/)).toBeNull();
  expect(row("Claude").getByRole("meter", { name: "Week left" })).toBeDefined();
});
