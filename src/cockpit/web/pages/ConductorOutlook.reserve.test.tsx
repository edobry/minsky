import { afterEach, expect, test } from "bun:test";
import { render, screen, within, cleanup, fireEvent } from "@testing-library/react";
import { ConductorOutlook, type Pool } from "./ConductorOutlook";
import { checkPaceRead } from "../lib/conductor-plan";
import { fixtures } from "../lib/conductor-plan.states.fixtures";
import type { RouteTiming } from "@minsky/shared/work-outlook";

afterEach(cleanup);
const hour = 3600000;
const now = fixtures.behind.now;
const weekly = 10080;
const renewal = now + 48 * hour;
const row = {
  durationMinutes: weekly,
  left: 80,
  observedAt: now,
  resetAt: renewal,
  expiresAt: now + 90000,
  label: "Weekly",
  run: null,
  review: null,
};

const timing = (route: RouteTiming["route"], hours: number): RouteTiming => ({
  route,
  assessedAt: now,
  windows: [
    {
      durationMinutes: weekly,
      observedAt: now,
      kind: "runs-out",
      runsOutAt: now + hours * hour,
      resetAt: renewal,
    },
  ],
});
const chart = () => within(screen.getByRole("figure", { name: "Capacity across providers" }));
// Measured time leads. The accessible room count still covers every eligible
// allowance, including those without a timing estimate.
const firstLine = () => screen.getByRole("heading", { level: 1 }).textContent;
const overview = () => within(screen.getByRole("region", { name: "Work outlook" }));

// The timeline and remaining limits now share the same semantic row per allowance.
const displayed = () =>
  chart()
    .getAllByRole("row")
    .filter((r) => r.querySelector("td"));

// Missing hourly targets, expired readings and actual pauses are different evidence.
const openClaude = { name: "Claude", rows: [{ ...row, scope: "all", left: 100 }] };
function withoutTarget(reserved: boolean, usedPercent = 0) {
  const absent = { known: false, reason: "not-in-plan" };
  const read = fixtures.behind.read;
  return checkPaceRead({
    ...read,
    plan: {
      ...read.plan,
      validUntil: { known: true, value: renewal },
      dailySharePoints: absent,
      pacePerHourNow: absent,
      stopLinePercent: reserved ? { known: true, value: 95 } : absent,
      reservePoints: reserved ? { known: true, value: 5 } : absent,
      targets: [],
    },
    roster: reserved ? { state: "none", reason: "not-in-plan" } : read.roster,
    course: { state: "none", reason: "plan-states-no-course" },
    today: { state: "unknown", reason: "no-day" },
    levels: read.levels.map((level) =>
      level.level === "five-hour"
        ? { level: level.level, state: "unknown", reason: "no-reading" }
        : { ...level, usedPercent, renewsAt: renewal }
    ),
    verdict: { value: "no-pace-target", usedPercent },
  });
}

test("a reserve with no target keeps untimed Claude beside a measured Codex week", () => {
  const active = withoutTarget(true);
  expect(active).toMatchObject({ state: "read", read: { verdict: { value: "no-pace-target" } } });
  const page = (claude: Pool, clock = now) => (
    <ConductorOutlook
      now={clock}
      pools={[claude, { name: "Codex", rows: [row] }]}
      plan={active}
      timings={{ codex: timing("codex", 8) }}
    />
  );
  const { rerender } = render(page(openClaude));
  expect(firstLine()).toBe("8h on Codex at this pace");
  const note = () => chart().queryByText(/Claude has 100% of its week left/);
  expect(note()?.closest("figcaption")).toBeInstanceOf(HTMLElement);
  expect(note()?.closest("[hidden], details, .sr-only")).toBeNull();
  expect(note()?.textContent).toContain("5 points reserved");
  expect(note()?.textContent).toContain("No time estimate");
  expect(chart().getByText("1 of 2 allowances measured")).toBeDefined();
  expect(chart().getByText("Room on 2 of 2 allowances")).toBeDefined();
  expect(displayed()[0]?.textContent).not.toMatch(/Not counted|budget.*unconfirmed/i);
  expect(displayed()[0]?.textContent).toContain("Available");
  fireEvent.click(chart().getByRole("button", { name: /Forecast across providers/ }));
  expect(note()).not.toBeNull();
  rerender(page({ ...openClaude, eligible: false }));
  expect(note()).toBeNull();
  expect(displayed()[0]?.textContent).not.toContain("Available");
  rerender(page({ ...openClaude, rows: [{ ...row, left: 100, resetAt: renewal + hour }] }));
  expect(note()).toBeNull();
  expect(displayed()[0]?.textContent).not.toContain("Available");
  expect(displayed()[0]?.textContent).toContain(
    "The plan and balance show different weekly reset times."
  );
  rerender(page({ ...openClaude, rows: [{ ...row, left: 98 }] }));
  expect(note()).toBeNull();
  expect(displayed()[0]?.textContent).not.toContain("Available");
  expect(displayed()[0]?.textContent).toContain(
    "The plan and balance show different weekly usage."
  );
  expect(displayed()[0]?.textContent).not.toMatch(/Not counted|budget.*unconfirmed/i);
  expect(firstLine()).toBe("8h on Codex at this pace");
  rerender(page(openClaude, now + 300_000));
  expect(note()).toBeNull();
  expect(displayed()[0]?.textContent).toContain("Last reading");
});

test.each([
  [0.3, 99.7, "99.7%"],
  [1, 99, "99%"],
  [0.005, 99.995, ">99.99%"],
] as const)(
  "Claude at %s%% used keeps its measured balance above and beside the chart",
  (used, left, label) => {
    render(
      <ConductorOutlook
        now={now}
        pools={[
          { ...openClaude, rows: [{ ...row, left }] },
          { name: "Codex", rows: [row] },
        ]}
        plan={withoutTarget(true, used)}
        timings={{ codex: timing("codex", 8) }}
      />
    );
    expect(firstLine()).toBe("8h on Codex at this pace");
    expect(chart().getByText(/Claude has .* of its week left/).textContent).toContain(label);
    const bar = displayed()[0]?.querySelector("[aria-valuenow]");
    expect(bar?.getAttribute("aria-valuetext")).toBe(label + " left");
    expect(bar?.getAttribute("aria-valuenow")).toBe(String(left));
  }
);

test("an active roster without a pace goal still needs an independent measured duration", () => {
  const active = withoutTarget(false, 20);
  const page = (estimate?: RouteTiming) => (
    <ConductorOutlook
      now={now}
      pools={[{ name: "Claude", rows: [row] }]}
      plan={active}
      timings={estimate ? { claude: estimate } : {}}
    />
  );
  expect(active).toMatchObject({ state: "read", read: { verdict: { value: "no-pace-target" } } });
  const { rerender } = render(page());
  expect(firstLine()).toBe("Claude has room");
  expect(overview().getByText("Time at this pace is unknown.")).toBeDefined();
  rerender(page(timing("claude", 3)));
  expect(firstLine()).toBe("3h on Claude at this pace");
  expect(displayed()[0]?.textContent).not.toContain("budget is unconfirmed");
});

test("a forecast to zero cannot predict when work must stop for the reserve", () => {
  const active = withoutTarget(true);
  const { rerender } = render(
    <ConductorOutlook
      now={now}
      pools={[openClaude]}
      plan={active}
      timings={{ claude: timing("claude", 3) }}
    />
  );
  expect(firstLine()).toBe("Claude has room");
  expect(chart().getByText(/5 points reserved/).textContent).toContain("No time estimate");
  expect(displayed()[0]?.textContent).toContain("Available");
  const exhausted = timing("claude", 3);
  rerender(
    <ConductorOutlook
      now={now}
      pools={[openClaude]}
      plan={active}
      timings={{
        claude: {
          ...exhausted,
          windows: exhausted.windows.map((w) => ({ ...w, kind: "used-up", runsOutAt: null })),
        },
      }}
    />
  );
  expect(chart().queryByText(/5 points reserved/)).toBeNull();
  expect(displayed()[0]?.textContent).not.toContain("Available");
  expect(displayed()[0]?.textContent).toContain("hit its limit");
});

test("a reached stop line keeps the remaining personal reserve out of worker time", () => {
  const active = withoutTarget(true);
  if (active.state !== "read") throw new Error("Invalid reserve fixture");
  const stopped = checkPaceRead({
    ...active.read,
    levels: active.read.levels.map((level) =>
      level.level === "shared-week" ? { ...level, usedPercent: 95 } : level
    ),
    verdict: { value: "stopped-for-today", line: "stop-line", linePercent: 95, usedPercent: 95 },
  });
  render(
    <ConductorOutlook
      now={now}
      pools={[{ name: "Claude", rows: [{ ...row, left: 5 }] }]}
      plan={stopped}
      timings={{ claude: timing("claude", 2) }}
    />
  );
  expect(displayed()[0]?.textContent).toContain("Budget pause");
  expect(firstLine()).not.toContain("2h");
  expect(chart().getByText("Room on 0 of 1 allowances")).toBeDefined();
});
