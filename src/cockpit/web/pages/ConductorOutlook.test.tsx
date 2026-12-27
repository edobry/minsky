import { afterEach, expect, test } from "bun:test";
import { render, screen, within, cleanup } from "@testing-library/react";
import { ConductorOutlook, type Pool } from "./ConductorOutlook";
import type { ResetView } from "../lib/conductor-reset";
import { resetExample } from "../lib/conductor-reset.fixtures";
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

// The timeline and remaining limits now share the same semantic row per allowance.
const displayed = () =>
  chart()
    .getAllByRole("row")
    .filter((r) => r.querySelector("td"));
const paceOf = (position: number) =>
  within(displayed()[position]!).getByRole("cell", { name: /At current usage/ });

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
  const rows = displayed();
  expect(rows.map((r) => r.getAttribute("aria-label"))).toEqual([
    "Claude",
    "Codex",
    "Antigravity · Gemini",
    "Antigravity · Other models",
  ]);
  expect(rows[0]?.textContent).toContain("2h");
  expect(rows[1]?.textContent).toContain("8h");
  expect(rows[2]?.textContent).toContain("No time estimate");
  expect(chart().getByText(/2 of 4 estimated/)).toBeDefined();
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
  expect(displayed()[1]?.textContent).toContain("Renews");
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
  // A budget pause is advice and leaves a quota ceiling, not a start or dispatch.
  expect(displayed()[0]?.textContent).toContain("Budget pause");
  expect(displayed()[0]?.textContent).toContain(
    "Fable shares Claude’s limits · up to 90% of its own week"
  );
  expect(displayed()[0]?.textContent).not.toContain("Fable can use");
  expect(chart().getByText(/0 of 4 estimated/)).toBeDefined();
  expect(chart().getByText(/Room on 2 of 4 allowances/)).toBeDefined();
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
  expect(displayed()[1]?.textContent).toContain("No time estimate");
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
  expect(displayed()[2]?.textContent).toContain("Renews in 2h");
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
  const claude = displayed()[0]?.textContent;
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
  expect(displayed()[1]?.textContent).toContain("Out of quota");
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
  expect(displayed()[1]?.textContent).toContain("No time estimate");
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
  expect(displayed()[1]?.textContent).toContain("8h");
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
  const rows = displayed();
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
  // The balance cells now include renewal too. Only the estimate must identify run-out.
  const label = paceOf(1).textContent;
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
  const codex = () => displayed()[1]?.textContent;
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
  expect(displayed()[0]?.textContent).toContain("Out of quota");
  expect(screen.getByText(/3 of 4 allowances/)).toBeDefined();
});
test("an unmeasured renewal beyond a short chart is still dated on its own row", () => {
  render(
    <ConductorOutlook pools={pools} now={now} plan={plan} timings={{ codex: timing("codex", 8) }} />
  );
  // The renewal has a dedicated date beside its percentage instead of an off-chart arrow.
  expect(displayed()[2]?.textContent).toContain("Renews in 2d");
  expect(displayed()[2]?.querySelector("time")?.getAttribute("datetime")).toBe(
    new Date(renewal).toISOString()
  );
});

test("puts the combined comparison and headline ahead of an attributed reset notice", () => {
  render(
    <ConductorOutlook
      pools={pools}
      now={now}
      plan={plan}
      resetOutlook={resetExample(now)}
      timings={{ codex: timing("codex", 8) }}
    />
  );
  const reset = screen.getByRole("region", { name: "Codex reset" });
  const table = chart().getByRole("table", { name: "Remaining capacity" });
  expect(
    !!(
      screen.getByRole("heading", { level: 1 }).compareDocumentPosition(table) &
      Node.DOCUMENT_POSITION_FOLLOWING
    )
  ).toBe(true);
  expect(!!(table.compareDocumentPosition(reset) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
  const codex = displayed()[1]!;
  expect(codex.textContent).toContain("80%");
  expect(codex.textContent).toContain("Week runs out");
  expect(codex.textContent).toContain("Not reported");
  expect(paceOf(1).textContent).toContain("8h");
  expect(codex.textContent).toContain("Should last through the announced reset");
  expect(
    within(codex)
      .getByRole("link", { name: /@thsottiaux/ })
      .getAttribute("href")
  ).toBe(resetExample(now).sourceUrl);
  expect(codex.querySelector("a time")?.getAttribute("datetime")).toBe(
    new Date(resetExample(now).deadline).toISOString()
  );
  expect(reset.textContent).not.toContain("Should last through");
});

test("separates a full Antigravity window without a renewal from an unknown balance", () => {
  const other = {
    name: "Other models",
    eligible: false,
    rows: [row, { ...row, durationMinutes: 300, left: 100, resetAt: null }],
  };
  render(<ConductorOutlook pools={[...pools.slice(0, 3), other]} now={now} plan={plan} />);
  const last = displayed()[3]!;
  expect(last.textContent).toContain("100%");
  expect(last.textContent).toContain("Includes Claude");
  expect(last.textContent).toContain("Not counted without both renewal times");
  expect(last.textContent).toContain("Week · Renews in 2d");
  expect(last.textContent).toContain("Full");
  expect(last.textContent).toContain("No renewal time");
  expect(last.textContent).not.toContain("Unconfirmed");
  expect(last.textContent).not.toContain("Not reported");
  expect(chart().getByText(/Room on 3 of 4 allowances/)).toBeDefined();
});

test("dates a previous Claude reading without reusing its estimate or losing its renewal", () => {
  const prior = now - 180000;
  const late = {
    name: "Claude",
    rows: [{ ...row, observedAt: prior, expiresAt: now - 1, left: 4 }],
  };
  render(
    <ConductorOutlook
      pools={[late, ...pools.slice(1)]}
      now={now}
      plan={plan}
      timings={{ claude: timing("claude", 8) }}
    />
  );
  const claude = displayed()[0]!;
  expect(claude.textContent).toContain("Last 4%");
  expect(claude.textContent).toContain("Last reading");
  expect(claude.textContent).not.toContain("8h at this pace");
  expect(Array.from(claude.querySelectorAll("time"), (t) => t.dateTime)).toEqual(
    expect.arrayContaining([new Date(prior).toISOString(), new Date(renewal).toISOString()])
  );
});

test("a provider with no current pace still shows its actual windows without a fake time scale", () => {
  render(<ConductorOutlook now={now} pools={pools} plan={plan} />);
  expect(chart().getByText("Time estimates need recent usage.")).toBeDefined();
  expect(chart().queryByText(/Time scale/)).toBeNull();
  expect(chart().getByText("Quota left")).toBeDefined();
  expect(chart().getByText("Renewals in local time")).toBeDefined();
});

test("an unfamiliar allowance cannot expand the four supported work routes", () => {
  render(
    <ConductorOutlook
      now={now}
      pools={[...pools, { name: "Additional", rows: [row] }]}
      plan={plan}
    />
  );
  expect(displayed()).toHaveLength(4);
  expect(chart().getByText("Room on 4 of 4 allowances")).toBeDefined();
  expect(chart().queryByText("Additional")).toBeNull();
});

test("a scheduled reset shortfall belongs next to the run-out estimate only while supported", () => {
  const announcement = resetExample(now);
  const show = (view: ResetView) => (
    <ConductorOutlook
      pools={pools}
      now={now}
      plan={plan}
      resetOutlook={view}
      timings={{ codex: timing("codex", 1) }}
    />
  );
  const { rerender } = render(show(announcement));
  const gap = "1h before the announced reset";
  expect(displayed()[1]?.textContent).toContain(gap);
  expect(displayed()[1]?.querySelector("a time")?.getAttribute("datetime")).toBe(
    new Date(announcement.deadline).toISOString()
  );
  // The deadline comparison is beside the time bar, which already explains the pace.
  expect(displayed()[1]?.textContent?.match(/at this pace/gi)).toHaveLength(1);
  expect(screen.getByRole("region", { name: "Codex reset" }).textContent).not.toContain(gap);
  rerender(show({ ...announcement, status: "uncertain" }));
  expect(displayed()[1]?.textContent).not.toContain(gap);
  expect(displayed()[1]?.querySelector("a")).toBeNull();
  expect(displayed()[1]?.textContent).toContain("Week runs out");
  rerender(show({ ...announcement, announcedAt: now + 1 }));
  expect(displayed()[1]?.textContent).not.toContain(gap);
  rerender(show({ ...announcement, expiresAt: now }));
  expect(displayed()[1]?.textContent).not.toContain(gap);
});

test("the usable Fable ceiling is part of Claude’s limits", () => {
  render(<ConductorOutlook now={now} pools={pools} plan={plan} />);
  const claude = displayed()[0]!;
  expect(claude.textContent).toContain("Fable shares Claude’s limits · up to 90% of its own week");
});

test("a scarce week without a rate points to its own renewal instead of a healthy short limit", () => {
  const claude = {
    name: "Claude",
    rows: [
      { ...row, left: 0.4 },
      { ...row, durationMinutes: 300, resetAt: now + hour },
    ],
  };
  render(<ConductorOutlook pools={[claude, ...pools.slice(1)]} now={now} plan={plan} />);
  expect(displayed()[0]?.textContent).toContain("Week · Renews in 2d");
  expect(displayed()[0]?.textContent).not.toContain("Renews in 1h");
});

test("missing readings explain each source once without suggesting known exhaustion", () => {
  const missing = pools.map(({ name }) => ({ name, rows: [], notice: name + " unavailable" }));
  render(<ConductorOutlook pools={missing} now={now} />);
  expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Capacity is unknown");
  expect(displayed()).toHaveLength(4);
  for (const row of displayed()) {
    expect(within(row).getAllByRole("cell")).toHaveLength(1);
    expect(row.textContent).toContain("unavailable");
  }
  expect(chart().queryByText(/Room on 0/)).toBeNull();
  expect(chart().queryByText(/Renewals in local time/)).toBeNull();
  expect(chart().queryByText("Out of quota")).toBeNull();
});
test("a single missing provider keeps its place beside known limits", () => {
  const loading = { name: "Codex", rows: [], pending: true };
  render(
    <ConductorOutlook pools={[pools[0]!, loading, ...pools.slice(2)]} plan={plan} now={now} />
  );
  expect(displayed()[1]?.getAttribute("aria-label")).toBe("Codex");
  expect(chart().getAllByText("Checking…")).toHaveLength(1);
  expect(chart().getByText("Room on 3 of 4 allowances")).toBeDefined();
});

test.each(["Unverified time", "Unavailable", "Specify model", "Incomplete"])(
  "the affected window keeps its reason, %s, without exposing a balance",
  (issue) => {
    render(<ConductorOutlook now={now} pools={[{ name: "Codex", rows: [{ ...row, issue }] }]} />);
    const cells = within(displayed()[0]!).getAllByRole("cell");
    expect(cells[0]?.textContent).toBe(issue);
    expect(cells[1]?.textContent).toBe("Not reported");
    expect(displayed()[0]?.textContent).not.toContain("80%");
  }
);
