import { afterEach, expect, test } from "bun:test";
import { render, screen, within, cleanup } from "@testing-library/react";
import { ConductorOutlook, type Pool } from "./ConductorOutlook";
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
const pools: Pool[] = [
  {
    name: "Claude",
    rows: [
      { ...row, scope: "all" },
      { ...row, scope: "model:fable", left: 90, share: 0.5 },
    ],
  },
  { name: "Codex", rows: [row] },
  { name: "Gemini", rows: [row] },
  { name: "Other models", rows: [row] },
];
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
const plan = { state: "read" as const, read: fixtures.behind.read };
const chart = () => within(screen.getByRole("figure", { name: "Time at current usage" }));

test("one clock compares four allowances in fixed order, without adding concurrent hours", () => {
  render(
    <ConductorOutlook
      now={now}
      pools={pools}
      plan={plan}
      timings={{ codex: timing("codex", 8), claude: timing("claude", 2) }}
    />
  );
  expect(screen.getByRole("heading", { level: 1 }).textContent).toContain(
    "Work can continue for about 8h"
  );
  expect(screen.getByRole("heading", { level: 1 }).textContent).toContain("Codex");
  const rows = chart().getAllByRole("listitem");
  expect(rows.map((r) => r.getAttribute("aria-label"))).toEqual([
    "Claude",
    "Codex",
    "Antigravity · Gemini",
    "Antigravity · Other models",
  ]);
  expect(rows[0]?.textContent).toContain("2h");
  expect(rows[1]?.textContent).toContain("8h");
  expect(rows[2]?.textContent).toContain("Time unknown");
  expect(chart().getByText(/2 of 4/)).toBeDefined();
  expect(screen.queryByText(/10h of work/)).toBeNull();
});

test("a renewal bounds the estimate without predicting exhaustion", () => {
  const codex = timing("codex", 8);
  render(
    <ConductorOutlook
      now={now}
      pools={pools}
      plan={plan}
      timings={{
        codex: {
          ...codex,
          windows: codex.windows.map((w) => ({ ...w, kind: "on-pace", runsOutAt: null })),
        },
      }}
    />
  );
  expect(screen.getByRole("heading", { level: 1 }).textContent).toMatch(/renewal/);
  expect(chart().getAllByRole("listitem")[1]?.textContent).toContain("Renews");
});
test("a held Claude budget cannot become the primary when Codex is out", () => {
  const held = {
    ...plan,
    read: {
      ...plan.read,
      verdict: {
        value: "stopped-for-today" as const,
        line: "today-limit" as const,
        linePercent: 40,
        usedPercent: 42,
      },
    },
  };
  render(
    <ConductorOutlook
      now={now}
      pools={pools.map((p) => (p.name === "Codex" ? { ...p, rows: [{ ...row, left: 0 }] } : p))}
      plan={held}
      timings={{ claude: timing("claude", 3) }}
    />
  );
  expect(chart().getAllByRole("listitem")[0]?.textContent).toContain("Paused");
  expect(chart().getByText(/0 of 4 estimated/)).toBeDefined();
  expect(screen.getByRole("heading", { level: 1 }).textContent).toContain("Gemini");
});

test("a newer balance cannot borrow an earlier forecast", () => {
  const codex = timing("codex", 8);
  render(
    <ConductorOutlook
      now={now}
      pools={pools}
      plan={plan}
      timings={{
        codex: { ...codex, windows: codex.windows.map((w) => ({ ...w, observedAt: now - 1 })) },
      }}
    />
  );
  expect(chart().getAllByRole("listitem")[1]?.textContent).toContain("Time unknown");
  expect(screen.getByRole("heading", { level: 1 }).textContent).not.toContain("8h");
});

test("without a measured rate, the timeline can still mark a known renewal", () => {
  render(
    <ConductorOutlook
      now={now}
      pools={pools.map((p) => ({
        ...p,
        rows: p.rows.map((r) => ({ ...r, resetAt: now + 2 * hour })),
      }))}
      plan={plan}
    />
  );
  expect(chart().getAllByRole("listitem")[2]?.textContent).toContain("Renews in 2h");
  expect(chart().getByText(/0 of 4 estimated/)).toBeDefined();
});
test("a sub-minute estimate never rounds up to a full minute", () => {
  const codex = timing("codex", 1);
  render(
    <ConductorOutlook
      now={now}
      pools={pools}
      plan={plan}
      timings={{
        codex: {
          ...codex,
          windows: codex.windows.map((w) => ({ ...w, observedAt: now, runsOutAt: now + 1 })),
        },
      }}
    />
  );
  expect(screen.getByRole("heading", { level: 1 }).textContent).toContain("<1 min");
});

test("an exhausted week remains binding when the short window renews first", () => {
  const short = { ...row, durationMinutes: 300, resetAt: now + hour };
  render(
    <ConductorOutlook
      now={now}
      pools={pools.map((p) =>
        p.name === "Claude" ? { ...p, rows: [{ ...row, left: 0 }, short] } : p
      )}
      plan={plan}
    />
  );
  const claude = chart().getAllByRole("listitem")[0]?.textContent;
  expect(claude).toContain("Out of quota");
  expect(claude).toContain("Renews in 2d");
});

test("a matched exhaustion still blocks Codex when its current counter rebounds", () => {
  const codex = timing("codex", 8);
  render(
    <ConductorOutlook
      now={now}
      pools={pools}
      plan={plan}
      timings={{
        codex: {
          ...codex,
          windows: codex.windows.map((w) => ({ ...w, kind: "used-up", runsOutAt: null })),
        },
      }}
    />
  );
  expect(screen.getByRole("heading", { level: 1 }).textContent).toContain("Claude");
  expect(chart().getAllByRole("listitem")[1]?.textContent).toContain("Out of quota");
  expect(
    within(screen.getByRole("table")).getByRole("row", { name: /Codex/ }).textContent
  ).toContain("80%");
  expect(screen.getByText(/3 of 4 allowances/)).toBeDefined();
});

test("another renewal's exhaustion cannot block the current Codex week", () => {
  const codex = timing("codex", 8);
  render(
    <ConductorOutlook
      now={now}
      pools={pools}
      plan={plan}
      timings={{
        codex: {
          ...codex,
          windows: codex.windows.map((w) => ({
            ...w,
            kind: "used-up",
            runsOutAt: null,
            resetAt: renewal + hour,
          })),
        },
      }}
    />
  );
  expect(screen.getByRole("heading", { level: 1 }).textContent).toContain("Codex");
  expect(chart().getAllByRole("listitem")[1]?.textContent).toContain("Time unknown");
});

test("a model exhaustion cannot replace a shared reading or hide its time estimate", () => {
  const codex = timing("codex", 8);
  const model = codex.windows.map((w) => ({
    ...w,
    scope: "model" as const,
    kind: "used-up" as const,
    runsOutAt: null,
  }));
  render(
    <ConductorOutlook
      pools={pools}
      now={now}
      plan={plan}
      timings={{ codex: { ...codex, windows: [...codex.windows, ...model] } }}
    />
  );
  expect(chart().getAllByRole("listitem")[1]?.textContent).toContain("8h");
  expect(screen.getByRole("heading", { level: 1 }).textContent).toContain("Codex");
});

test("a longer measured Claude interval changes the headline without moving the rows", () => {
  render(
    <ConductorOutlook
      pools={pools}
      now={now}
      plan={plan}
      timings={{ codex: timing("codex", 2), claude: timing("claude", 8) }}
    />
  );
  expect(screen.getByRole("heading", { level: 1 }).textContent).toContain("8h on Claude");
  const rows = chart().getAllByRole("listitem");
  expect(rows[0]?.getAttribute("aria-label")).toBe("Claude");
  expect(rows[1]?.getAttribute("aria-label")).toBe("Codex");
});

test("the Codex row gives the local weekday and time for the first binding limit", () => {
  const week = timing("codex", 8);
  const resetAt = now + 4 * hour;
  const runsOutAt = now + hour;
  const codex = {
    ...week,
    windows: [
      ...week.windows,
      ...week.windows.map((w) => ({ ...w, durationMinutes: 300, resetAt, runsOutAt })),
    ],
  };
  const both = pools.map((p) =>
    p.name === "Codex" ? { ...p, rows: [row, { ...row, durationMinutes: 300, resetAt }] } : p
  );
  render(
    <ConductorOutlook
      pools={both}
      now={now}
      plan={plan}
      timings={{ codex, claude: timing("claude", 3) }}
    />
  );
  const label = chart().getAllByRole("listitem")[1]?.textContent;
  const local = new Intl.DateTimeFormat(undefined, {
    weekday: "short",
    hour: "numeric",
    minute: "2-digit",
    hourCycle: "h23",
  });
  expect(label).toContain("5h limit runs out");
  expect(label).toContain(local.format(runsOutAt));
  expect(label).not.toContain(local.format(resetAt));
});

const exhaustedWeek = (route: RouteTiming["route"]): RouteTiming => {
  const measured = timing(route, 1);
  return {
    ...measured,
    windows: measured.windows.map((w) => ({ ...w, kind: "used-up", runsOutAt: null })),
  };
};
test("confirmed exhaustion survives aging but ends at the matching renewal", () => {
  const timings = { codex: exhaustedWeek("codex") };
  const show = (time: number) => (
    <ConductorOutlook pools={pools} now={time} plan={plan} timings={timings} />
  );
  const { rerender } = render(show(now));
  const codex = () => chart().getAllByRole("listitem")[1]?.textContent;
  expect(codex()).toContain("Out of quota");
  rerender(show(now + 120000));
  expect(codex()).toContain("Out of quota");
  expect(chart().getByText(/0 of 4 estimated/)).toBeDefined();
  rerender(show(renewal));
  expect(codex()).toContain("Unconfirmed");
});
test("a matched exhausted week outranks a Claude budget pause", () => {
  const held = {
    ...plan,
    read: {
      ...plan.read,
      verdict: {
        value: "stopped-for-today" as const,
        line: "today-limit" as const,
        linePercent: 40,
        usedPercent: 42,
      },
    },
  };
  render(
    <ConductorOutlook
      pools={pools}
      now={now}
      plan={held}
      timings={{ claude: exhaustedWeek("claude") }}
    />
  );
  expect(chart().getAllByRole("listitem")[0]?.textContent).toContain("Out of quota");
  expect(screen.getByText(/3 of 4 allowances/)).toBeDefined();
});
test("an unmeasured renewal beyond a short chart is marked on its own row", () => {
  render(
    <ConductorOutlook pools={pools} now={now} plan={plan} timings={{ codex: timing("codex", 8) }} />
  );
  expect(chart().getAllByRole("listitem")[2]?.textContent).toContain("Renewal beyond chart · 2d");
});
