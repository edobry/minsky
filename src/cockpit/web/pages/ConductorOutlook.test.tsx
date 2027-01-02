import type { ReactElement } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, test } from "bun:test";
import { render as renderBare, screen, within, cleanup, fireEvent } from "@testing-library/react";
import { ConductorOutlook, type Pool } from "./ConductorOutlook";
import { resetSchema, type ResetView } from "../lib/conductor-reset";
import { resetExample } from "../lib/conductor-reset.fixtures";
import { fixtures } from "../lib/conductor-plan.states.fixtures";
import type { RouteTiming } from "@minsky/shared/work-outlook";

// The provider name links to the detail view, so every render needs a router.
const render = (ui: ReactElement) => renderBare(ui, { wrapper: MemoryRouter });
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
const chart = () => within(screen.getByRole("figure", { name: "Capacity across providers" }));
// Measured time leads. The accessible room count still covers every eligible
// allowance, including those without a timing estimate.
const firstLine = () => screen.getByRole("heading", { level: 1 }).textContent;
const overview = () => within(screen.getByRole("region", { name: "Work outlook" }));

const recommendation = () =>
  screen.getByText(/Conductor recommends .* for compatible work/).textContent;

// The timeline and remaining limits now share the same semantic row per allowance.
const displayed = () =>
  chart()
    .getAllByRole("row")
    .filter((r) => r.querySelector("td"));
const paceOf = (position: number) =>
  within(displayed()[position]!).getByRole("cell", { name: /At current usage/ });

test("an unconfirmed Grok allowance stays outside the available count", () => {
  render(
    <ConductorOutlook
      now={now}
      pools={[...pools, { name: "Grok Build", rows: [row], eligible: false }]}
      plan={plan}
    />
  );
  expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Four allowances have room");
  expect(screen.getByRole("row", { name: "Grok Build" }).textContent).toContain("Not counted");
});

test("counts Grok once without assigning it a forecast or changing the first choice", () => {
  render(
    <ConductorOutlook
      now={now}
      pools={[...pools, { name: "Grok Build", rows: [row] }]}
      plan={plan}
      timings={{ codex: timing("codex", 8) }}
    />
  );
  expect(firstLine()).toBe("8h on Codex at this pace");
  expect(chart().getByText(/Room on 5 of 5 allowances/)).toBeDefined();
  expect(displayed().map((r) => r.getAttribute("aria-label"))).toContain("Grok Build");
  expect(chart().getByText(/1 of 5 estimated/)).toBeDefined();
  expect(recommendation()).toContain("Codex");
});

test("one clock compares four allowances in fixed order, without adding concurrent hours", () => {
  render(
    <ConductorOutlook
      now={now}
      pools={pools}
      plan={plan}
      timings={{ codex: timing("codex", 8), claude: timing("claude", 2) }}
    />
  );
  expect(firstLine()).toBe("2h together at this pace");
  expect(chart().getByText(/Room on 4 of 4 allowances/)).toBeDefined();
  expect(recommendation()).toContain("Codex");
  expect(paceOf(1).textContent).toContain("8h at this pace");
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
  expect(recommendation()).toContain("Codex");
  expect(paceOf(1).textContent).toContain("Should last until renewal");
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
  // A paused budget still has a ceiling in the detailed limits. The top comparison
  // must not suggest the ceiling is usable for more Fable work during a pause.
  expect(displayed()[0]?.textContent).toContain("Budget pause");
  expect(displayed()[0]?.textContent).toContain("The pause includes Fable.");
  // The budget, not the healthy balance, is holding work. Give the separate
  // renewal time on the chart without suggesting an end to the pause.
  expect(paceOf(0).textContent).not.toContain("Renews in");
  expect(forecast().getByRole("img", { name: /Claude — .*week renews/ })).toBeDefined();
  expect(displayed()[0]?.textContent).not.toContain("90%");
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
  expect(overview().getByText("Time at this pace is unknown.").closest(".sr-only")).toBeNull();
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
  expect(recommendation()).toContain("Codex");
  expect(paceOf(1).textContent).toContain("<1 min");
});

test("an exhausted week remains binding when the short window renews first", () => {
  // The accessible description follows the visual window order, not the earliest renewal.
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
  expect(claude).toContain("Weekly limit reached");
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
  expect(recommendation()).toContain("Claude");
  expect(displayed()[1]?.textContent).toContain("Weekly limit reached");
  expect(
    within(screen.getByRole("table")).getByRole("row", { name: /Codex/ }).textContent
  ).toContain("80%");
  expect(screen.getByText(/3 of 4 allowances/)).toBeDefined();
});

test("a limit that outlives its counter is marked once and keeps the service's own mark", () => {
  const codex = timing("codex", 8);
  const stopped = { label: "Checks stopped", detail: "Automatic checks have stopped." };
  render(
    <ConductorOutlook
      executive
      now={now}
      pools={pools.map((p) => (p.name === "Codex" ? { ...p, alerts: [stopped] } : p))}
      plan={plan}
      timings={{
        codex: {
          ...codex,
          windows: codex.windows.map((w) => ({ ...w, kind: "used-up", runsOutAt: null })),
        },
      }}
    />
  );
  const row = within(overview().getByRole("row", { name: "Codex" }));
  expect(
    row.getAllByRole("link").map((l) => l.getAttribute("aria-label") ?? l.textContent)
  ).toEqual([
    "Codex",
    "Limit reached. Weekly limit reached. Codex hit its limit. Conductor counts it as exhausted until renewal.",
    "Checks stopped. Automatic checks have stopped.",
  ]);
});

test.each([4, 0])("a confirmed weekly limit keeps its mark with five hours at %s", (left) => {
  const five = { ...short, left };
  const codex = timing("codex", 8);
  const week = codex.windows[0]!;
  render(
    <ConductorOutlook
      executive
      now={now}
      pools={[pools[0]!, { name: "Codex", rows: [row, five] }]}
      plan={plan}
      timings={{
        codex: {
          ...codex,
          windows: [
            { ...week, kind: "used-up", runsOutAt: null },
            {
              ...week,
              durationMinutes: 300,
              kind: left ? "on-pace" : "used-up",
              runsOutAt: null,
              resetAt: five.resetAt,
            },
          ],
        },
      }}
    />
  );
  const text = overview().getByRole("row", { name: "Codex" }).textContent;
  expect(text).toContain("Limit reached");
  expect(text).toContain(left ? "5h low" : "5h used up");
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
  expect(recommendation()).toContain("Codex");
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
  expect(recommendation()).toContain("Codex");
});

test("a longer measured Claude interval changes the recommendation without moving the rows", () => {
  render(
    <ConductorOutlook
      pools={pools}
      now={now}
      plan={plan}
      timings={{ codex: timing("codex", 2), claude: timing("claude", 8) }}
    />
  );
  expect(recommendation()).toContain("Claude");
  expect(paceOf(0).textContent).toContain("8h at this pace");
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
  expect(codex()).toContain("Weekly limit reached");
  rerender(show(now + 120000));
  expect(codex()).toContain("Weekly limit reached");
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
  expect(displayed()[0]?.textContent).toContain("Weekly limit reached");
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
  // A weekly-only assessment supplies no short limit to put on the page.
  expect(codex.textContent).not.toMatch(/5h|Not reported/);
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
  expect(last.textContent).toContain("Excluded from advice until both renewal times are known");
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

test("a provider without a pace plots renewals alone on the time scale", () => {
  render(<ConductorOutlook now={now} pools={pools} plan={plan} />);
  expect(chart().getByText("Time estimates need recent usage.")).toBeDefined();
  // The first day gives a five-hour window enough room. Week dates stay visible.
  expect(forecast().getByText("+24h")).toBeDefined();
  expect(forecast().queryByRole("img", { name: /runs out/ })).toBeNull();
  expect(chart().getByText("Capacity left")).toBeDefined();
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
  // The deadline comparison is beside the run-out estimate, which already explains the pace.
  expect(displayed()[1]?.textContent?.match(/at this pace/gi)).toHaveLength(1);
  expect(screen.getByRole("region", { name: "Codex reset" }).textContent).not.toContain(gap);
  rerender(show({ ...announcement, status: "uncertain" }));
  expect(displayed()[1]?.textContent).not.toContain(gap);
  // The notice now lives in this row. Keep its attribution under uncertainty,
  // but withdraw the linked comparison time and any claim about a shortfall.
  expect(displayed()[1]?.querySelector("a time")).toBeNull();
  expect(displayed()[1]?.querySelector("a")?.getAttribute("href")).toBe(announcement.sourceUrl);
  expect(displayed()[1]?.textContent).toContain("Timing unconfirmed");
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
    // Shared horizontal scale gives each window its own label beside its reading.
    expect(cells[0]?.textContent).toBe("Week" + issue);
    // Only a reported window with missing evidence gets an issue label.
    expect(displayed()[0]?.textContent).not.toContain("5hNot reported");
    expect(displayed()[0]?.textContent).not.toContain("80%");
  }
);

// One horizontal scale compares each allowance to its own cap. Only measured
// time, never a renewal by itself, supports a duration on the forecast.
const forecast = () => within(chart().getByRole("group", { name: "Forecast across providers" }));
const times = (e: HTMLElement) => Array.from(e.querySelectorAll("time"), (t) => t.dateTime);
const stamp = (n: number) => new Date(now + n * hour).toISOString();
const short = { ...row, durationMinutes: 300, resetAt: now + 2 * hour, left: 72 };
const comparison = [
  {
    name: "Claude",
    rows: [
      { ...row, scope: "all", left: 0.4 },
      { ...short, scope: "all" },
      { ...row, scope: "model:fable", left: 16, share: 0.5 },
    ],
  },
  pools[1]!,
  { name: "Gemini", rows: [{ ...row, left: 62 }, short] },
  { name: "Other models", eligible: false, rows: [row, { ...short, resetAt: null, left: 100 }] },
];
test("compares current balances together on a single scale even with only one measured pace", () => {
  render(
    <ConductorOutlook
      pools={comparison}
      now={now}
      plan={plan}
      timings={{ codex: timing("codex", 8) }}
    />
  );
  expect(firstLine()).toBe("8h on Codex at this pace");
  expect(chart().getByText(/Room on 2 of 4 allowances/)).toBeDefined();
  expect(displayed()[1]?.textContent).toContain("Available");
  expect(displayed()[2]?.textContent).toContain("Available");
  expect(displayed()[0]?.textContent).toContain("Weekly limit nearly reached");
  const meters = chart().getAllByRole("meter");
  expect(meters.map((m) => m.getAttribute("aria-valuenow"))).toEqual([
    "0.4",
    "72",
    "80",
    "62",
    "72",
    "80",
    "100",
  ]);
  expect(
    meters.every(
      (m) => m.getAttribute("aria-valuemin") === "0" && m.getAttribute("aria-valuemax") === "100"
    )
  ).toBe(true);
  expect(
    chart()
      .getByRole("meter", { name: "Antigravity · Other models · 5 hours" })
      .getAttribute("aria-valuenow")
  ).toBe("100");
  expect(displayed()[0]?.textContent).toContain("up to 0.8%");
  expect(displayed()[0]?.textContent).not.toContain("16%");
  expect(displayed()[1]?.textContent).not.toMatch(/5h|Not reported/);
  expect(displayed()[3]?.textContent).toContain("No renewal time");
  expect(
    forecast()
      .getAllByRole("img")
      .map((e) => e.getAttribute("aria-label")?.split(" — ")[0])
  ).toEqual(["Claude", "Codex", "Antigravity · Gemini", "Antigravity · Other models"]);
  expect(forecast().getByRole("img", { name: /Codex — .*runs out/ })).toBeDefined();
  expect(forecast().getAllByRole("img", { name: /runs out/ })).toHaveLength(1);
  // Match the duration and graph in the same provider row at every width.
  const end = forecast().getByText("8h to empty");
  expect(end.closest("tr")?.textContent).toContain("Codex");
  expect(forecast().getAllByText(/to empty/)).toHaveLength(1);
  expect(
    forecast()
      .getByRole("img", { name: /Other models/ })
      .getAttribute("aria-label")
  ).not.toContain("5h renews");
  expect(
    forecast()
      .getByRole("img", { name: /Gemini/ })
      .getAttribute("aria-label")
  ).toMatch(/week renews .*5h renews /i);
});

// The two rows used to trade places in the renewal column on every date crossover.
// The week comes first in all columns, even with the readings in reverse order.
test("Gemini keeps the week, then 5h, paired with their own dates after a poll", () => {
  const show = (weekHours: number) => (
    <ConductorOutlook
      pools={[{ name: "Gemini", rows: [short, { ...row, resetAt: now + weekHours * hour }] }]}
      now={now}
    />
  );
  const { rerender } = render(show(1));
  const check = (hours: number) => {
    const plot = forecast().getByRole("img", { name: /Gemini —/ });
    const labels = Array.from(plot.closest("td")!.querySelectorAll("time"));
    expect(labels.map((e) => e.dateTime)).toEqual([stamp(hours), stamp(2)]);
    expect(labels[0]?.parentElement?.textContent).toMatch(/^Week /);
    expect(labels[1]?.parentElement?.textContent).toMatch(/^5h /);
    expect(plot.getAttribute("aria-label")).toMatch(/week renews .*5h renews /i);
    expect(
      chart()
        .getAllByRole("meter")
        .map((el) => el.getAttribute("aria-valuenow"))
    ).toEqual(["80", "72"]);
  };
  check(1);
  rerender(show(48));
  check(48);
  fireEvent.click(forecast().getByRole("button", { name: "7 days" }));
  check(48);
});

test("plots both simultaneous renewals per group on one clock and keeps off-scale dates readable", () => {
  render(
    <ConductorOutlook
      pools={pools.map((p) => ({ ...p, rows: [{ ...row, resetAt: short.resetAt }, short] }))}
      now={now}
      plan={plan}
    />
  );
  const chartRows = forecast().getAllByRole("img");
  expect(chartRows).toHaveLength(4);
  for (const mark of chartRows) {
    expect(mark.getAttribute("aria-label")).toMatch(/week renews .*5h renews /i);
    expect(mark.getAttribute("aria-label")).not.toMatch(/runs out|should last/i);
    expect(times(mark.parentElement!)).toEqual([stamp(2), stamp(2)]);
  }
  const day = forecast().getByRole("button", { name: "24 hours" });
  fireEvent.click(day);
  expect(day.getAttribute("aria-pressed")).toBe("true");
  expect(forecast().getByText("+6h")).toBeDefined();
  expect(forecast().queryByText("+7d")).toBeNull();
});

test("a change of scale and a refresh preserve the selected range and only eligible evidence", () => {
  const renderAt = (at: number) => (
    <ConductorOutlook
      pools={comparison}
      now={at}
      plan={plan}
      timings={{ codex: timing("codex", 8) }}
    />
  );
  const { rerender } = render(renderAt(now));
  const day = forecast().getByRole("button", { name: "24 hours" });
  expect(day.getAttribute("aria-pressed")).toBe("true");
  expect(forecast().getByText("+24h")).toBeDefined();
  fireEvent.click(forecast().getByRole("button", { name: "7 days" }));
  expect(forecast().getByText("+7d")).toBeDefined();
  expect(forecast().queryByText("+24h")).toBeNull();
  expect(
    forecast()
      .getByRole("img", { name: /Other models/ })
      .getAttribute("aria-label")
  ).not.toContain("Beyond");
  fireEvent.click(day);
  const toggle = chart().getByRole("button", { name: /Forecast across providers/ });
  fireEvent.click(toggle);
  expect(chart().queryByRole("group", { name: "Forecast across providers" })).toBeNull();
  expect(chart().getAllByRole("meter")).toHaveLength(7);
  fireEvent.click(toggle);
  const other = forecast().getByRole("img", { name: /Other models/ });
  expect(other.getAttribute("aria-label")).toContain("Beyond 24 hours");
  expect(times(other.parentElement!)).toEqual([stamp(48)]);
  rerender(renderAt(now + 120000));
  expect(forecast().getByRole("button", { name: "24 hours" }).getAttribute("aria-pressed")).toBe(
    "true"
  );
  expect(forecast().queryByRole("img", { name: /runs out/ })).toBeNull();
  expect(
    forecast()
      .getAllByRole("img")
      .every((el) => el.getAttribute("aria-label")?.includes("Last reading"))
  ).toBe(true);
  expect(displayed()[0]?.textContent).toContain("Last 0.4%");
  rerender(renderAt(renewal));
  // The undated five-hour allowance has no known renewal. Only its dated prior
  // value can remain. Every allowance with a passed renewal must disappear.
  expect(
    chart()
      .getAllByRole("meter")
      .map((m) => [m.getAttribute("aria-label"), m.getAttribute("aria-valuetext")])
  ).toEqual([["Antigravity · Other models · 5 hours", "Last reading, 100% left"]]);
  expect(forecast().queryByRole("img", { name: /renews/i })).toBeNull();
});

test("one source link and deadline explain the Codex gap without a second announcement", () => {
  // Only a notice with an explicit deadline supports “Due by”.
  const notice = { ...resetExample(now), bound: "by" as const };
  render(
    <ConductorOutlook
      pools={comparison}
      now={now}
      plan={plan}
      resetOutlook={notice}
      timings={{ codex: timing("codex", 1) }}
    />
  );
  const outlook = screen.getByRole("region", { name: "Work outlook" });
  expect(within(outlook).getAllByRole("link", { name: /@thsottiaux/ })).toHaveLength(1);
  expect(within(outlook).getAllByText(/Due by /)).toHaveLength(1);
  // "By" sets a deadline. The reset can still come before the projected limit.
  expect(displayed()[1]?.textContent).toContain("May run out 1h before the reset deadline");
  const pace = within(outlook).getByRole("region", { name: "Codex reset" });
  expect(pace.textContent).toContain("In use");
  expect(pace.textContent).toContain("Recommended");
  expect(pace.textContent).toContain("Awaiting account confirmation");
});

test("a paused budget does not label an unrelated five-hour renewal as the end of a weekly shortage", () => {
  const held = {
    ...plan,
    read: {
      ...plan.read,
      verdict: {
        value: "stopped-for-today" as const,
        line: "stop-line" as const,
        linePercent: 85,
        usedPercent: 99.6,
      },
    },
  };
  render(<ConductorOutlook pools={comparison} now={now} plan={held} />);
  expect(displayed()[0]?.textContent).toContain("Budget pause");
  expect(displayed()[0]?.textContent).toContain("Week · Renews in 2d");
  expect(displayed()[0]?.textContent).not.toContain("5h limit · Renews in 2h");
  expect(
    forecast()
      .getByRole("img", { name: /Claude —/ })
      .getAttribute("aria-label")
  ).toMatch(/week renews .*5h renews /i);
});

test("a saved low warning outlives the fresh reading, including during a budget pause", () => {
  const held = {
    ...plan,
    read: {
      ...plan.read,
      verdict: {
        value: "stopped-for-today" as const,
        line: "stop-line" as const,
        linePercent: 85,
        usedPercent: 99.6,
      },
    },
  };
  const { rerender } = render(
    <ConductorOutlook pools={comparison} now={now + 120000} plan={held} />
  );
  expect(screen.getByText(/Claude was nearly out on/)).toBeDefined();
  expect(displayed()[0]?.textContent).toContain("Budget pause");
  expect(displayed()[0]?.textContent).toContain("Last usable Fable ceiling");
  expect(displayed()[0]?.textContent).not.toMatch(/ AM| PM/);
  rerender(<ConductorOutlook pools={comparison} now={renewal} plan={held} />);
  expect(screen.queryByText(/Claude was nearly out/)).toBeNull();
  expect(displayed()[0]?.textContent).not.toContain("Last usable Fable ceiling");
});
test("the forecast distinguishes a missing source, a passed renewal and unknown timing", () => {
  render(
    <ConductorOutlook
      pools={[
        pools[0]!,
        { name: "Codex", rows: [] },
        { name: "Gemini", rows: [{ ...row, resetAt: now }] },
        { name: "Other models", eligible: false, rows: [{ ...row, resetAt: null }] },
      ]}
      now={now}
      plan={plan}
    />
  );
  const lanes = forecast()
    .getAllByRole("img")
    .map((el) => el.getAttribute("aria-label"));
  // A missing source now uses the whole row for its explanation instead of an empty plot.
  const missing = within(screen.getByRole("row", { name: "Codex" }));
  expect(missing.getByText("No reading available")).toBeDefined();
  expect(missing.queryByRole("img")).toBeNull();
  expect(lanes).toHaveLength(3);
  expect(lanes[1]).toBe("Antigravity · Gemini — Renewal passed");
  expect(lanes[2]).toBe("Antigravity · Other models — No renewal time");
});
test("the forecast and the recommendation never extend a provider past an earlier short limit", () => {
  const codex = timing("codex", 8);
  const windows = [
    ...codex.windows,
    {
      ...codex.windows[0]!,
      durationMinutes: 300,
      resetAt: short.resetAt,
      kind: "on-pace" as const,
      runsOutAt: null,
    },
  ];
  render(
    <ConductorOutlook
      pools={[pools[0]!, { name: "Codex", rows: [row, short] }, ...pools.slice(2)]}
      timings={{ codex: { ...codex, windows }, claude: timing("claude", 6) }}
      now={now}
      plan={plan}
    />
  );
  expect(recommendation()).toContain("Claude");
  const lane = forecast().getByRole("img", { name: /Codex/ });
  expect(lane.getAttribute("aria-label")).toMatch(/should last until 5h renewal/);
  expect(firstLine()).toBe("2h together at this pace");
  expect(overview().getByText(/Codex 5-hour limit renews/).textContent).toContain(
    "A new reading is needed"
  );
  // The four hours are an estimate pending the next reading, not guaranteed after renewal.
  expect(
    overview().getByText("Claude could continue for 4h more if the new reading supports it.")
  ).toBeDefined();
  expect(lane.getAttribute("aria-label")).not.toMatch(/runs out/);
  expect(paceOf(1).textContent).toContain("5h limit · Renews in 2h");
  expect(forecast().getByText("2h to renewal").closest("tr")?.textContent).toContain("Codex");
});

test("different renewals on the same weekday keep their calendar dates beyond either scale", () => {
  const followingWeek = renewal + 7 * 24 * hour;
  const shared = (ms: number) => ({ ...row, resetAt: ms });
  render(
    <ConductorOutlook
      pools={[
        pools[0]!,
        pools[1]!,
        { name: "Gemini", rows: [shared(renewal)] },
        { name: "Other models", rows: [shared(followingWeek)] },
      ]}
      now={now}
      plan={plan}
    />
  );
  const calendar = (at: number) =>
    new Intl.DateTimeFormat(undefined, {
      ...(new Date(at).getFullYear() !== new Date(now).getFullYear() ? { year: "numeric" } : {}),
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      hourCycle: "h23",
    }).format(at);
  const compare = () => {
    for (const [name, at] of [
      ["Gemini", renewal],
      ["Other models", followingWeek],
    ] as const) {
      const label = forecast().getByRole("img", { name: new RegExp(name) });
      const date = calendar(at);
      expect(label.getAttribute("aria-label")).toContain(date);
      const time = label.closest("td")!.querySelector("time");
      expect(time?.textContent).toBe(date);
      expect(time?.dateTime).toBe(new Date(at).toISOString());
    }
  };
  compare();
  fireEvent.click(forecast().getByRole("button", { name: "7 days" }));
  compare();
  expect(
    forecast()
      .getByRole("img", { name: /Other models/ })
      .getAttribute("aria-label")
  ).toContain("Beyond 7 days");
});

// A public announcement and a renewal of this account are two different events.
const codexTrack = () => forecast().getByRole("img", { name: /^Codex —/ });
const announcement = () => codexTrack().querySelector<HTMLElement>("[data-announcement]");
const announcementName = /Announced reset/;
const dayRange = "24 hours";
const weekRange = "7 days";
const selectedRange = (name: string) =>
  forecast().getByRole("button", { name }).getAttribute("aria-pressed");

test("an announced reset and the normal week share the Codex clock without a pace estimate", () => {
  const view = resetSchema.parse({ ...resetExample(now), bound: "by", deadline: now + 42 * hour });
  render(<ConductorOutlook pools={pools} now={now} plan={plan} resetOutlook={view} />);
  const track = codexTrack();
  expect(track.getAttribute("aria-label")).toMatch(/Announced reset by .+week renews /);
  expect(track.getAttribute("aria-label")).not.toMatch(/runs out|should last/);
  expect(forecast().getAllByRole("img", { name: announcementName })).toHaveLength(1);
  expect(selectedRange(weekRange)).toBe("true");
  expect(announcement()?.style.left).toBe("25%");
  expect(times(track.closest("td")!)).toEqual([stamp(42), stamp(48)]);
  expect(screen.getAllByRole("link", { name: /@thsottiaux/ })).toHaveLength(1);
});

test("nearby run-out and renewal marks keep both exact times on each scale", () => {
  const estimate = timing("codex", 5);
  const resetAt = now + 5.1 * hour;
  const measured = { ...estimate, windows: [{ ...estimate.windows[0]!, resetAt }] };
  render(
    <ConductorOutlook
      pools={[{ name: "Codex", rows: [{ ...row, resetAt }] }]}
      now={now}
      timings={{ codex: measured }}
    />
  );

  for (const [scale, hours] of [
    [dayRange, 24],
    [weekRange, 168],
  ] as const) {
    fireEvent.click(forecast().getByRole("button", { name: scale }));
    const track = codexTrack();
    const end = track.querySelector<HTMLElement>("[data-runout]");
    const renewalMark = track.querySelector<HTMLElement>("[data-renewal]");
    expect(track.getAttribute("aria-label")).toMatch(/week renews .*runs out/);
    expect(Number.parseFloat(end?.style.left ?? "")).toBeCloseTo((5 * 100) / hours);
    expect(Number.parseFloat(renewalMark?.style.left ?? "")).toBeCloseTo((5.1 * 100) / hours);
    expect(times(track.closest("td")!)).toEqual([stamp(5.1)]);
  }
});

test("a measured run-out, a bonus and a five-hour renewal can share one instant", () => {
  const reset = resetSchema.parse({ ...resetExample(now), bound: "at" });
  const soon = { ...row, resetAt: now + 16 * hour };
  const codex = { name: "Codex", rows: [soon, short] };
  const estimate = timing("codex", 2);
  const measured: RouteTiming = {
    ...estimate,
    windows: [
      { ...estimate.windows[0]!, resetAt: soon.resetAt },
      {
        ...estimate.windows[0]!,
        durationMinutes: 300,
        resetAt: short.resetAt,
        kind: "on-pace",
        runsOutAt: null,
      },
    ],
  };
  render(
    <ConductorOutlook
      pools={[codex]}
      now={now}
      resetOutlook={reset}
      timings={{ codex: measured }}
    />
  );
  expect(selectedRange(dayRange)).toBe("true");
  const track = codexTrack();
  const label = track.getAttribute("aria-label");
  expect(label).toContain("Announced reset at");
  expect(label).toContain("5h renews");
  expect(label).toContain("runs out");
  expect(times(track.closest("td")!).sort()).toEqual([stamp(2), stamp(2), stamp(16)]);
  const marks = Array.from(track.querySelectorAll<HTMLElement>("[style]")).filter(
    (el) => Math.abs(Number.parseFloat(el.style.left) - 100 / 12) < 0.01
  );
  expect(marks).toHaveLength(3);
  expect(screen.queryByText(/Due by /)).toBeNull();
});

test("unknown precision stays neutral, off-scale notices retain their date and range choice", () => {
  const view = resetSchema.parse({
    ...resetExample(now),
    status: "uncertain",
    deadline: now + 36 * hour,
    bound: "guess",
  });
  const page = (at: number) => <ConductorOutlook pools={pools} now={at} resetOutlook={view} />;
  const { rerender } = render(page(now));
  expect(announcement()).not.toBeNull();
  fireEvent.click(forecast().getByRole("button", { name: dayRange }));
  rerender(page(now + 1_000));
  expect(selectedRange(dayRange)).toBe("true");
  expect(announcement()).toBeNull();
  const track = codexTrack();
  expect(track.getAttribute("aria-label")).toMatch(/Announced reset .*timing unconfirmed/i);
  expect(track.getAttribute("aria-label")).not.toMatch(/Announced reset (by|at) /);
  expect(times(track.closest("td")!)).toContain(stamp(36));
  expect(track.closest("tr")?.textContent).toMatch(/timing unconfirmed/i);
});

test("only a dated, attributed, upcoming announcement appears, even across a poll", () => {
  const view = resetExample(now);
  const page = (reset: ResetView, at = now) => (
    <ConductorOutlook pools={pools} now={at} resetOutlook={reset} />
  );
  const { rerender } = render(page(view));
  expect(announcement()).not.toBeNull();
  for (const change of [
    { status: "none" },
    { status: "cancelled" },
    { status: "expired" },
    { status: "confirmed" },
    { confirmation: "observed" },
    { announcedAt: null },
    { asOf: now + hour },
    { sourceUrl: "https://example.com" },
    { deadline: null },
  ]) {
    rerender(page(resetSchema.parse({ ...view, ...change })));
    expect(codexTrack().getAttribute("aria-label")).not.toMatch(announcementName);
    expect(announcement()).toBeNull();
  }
  rerender(page(view, view.deadline));
  expect(codexTrack().getAttribute("aria-label")).not.toMatch(announcementName);
  expect(announcement()).toBeNull();
});

test("the chart can show only an announcement without suggesting a known balance", () => {
  const missing = pools.map(({ name }) => ({ name, rows: [] }));
  const view = { ...resetExample(now), deadline: now + 42 * hour };
  const page = (at: number) => <ConductorOutlook pools={missing} now={at} resetOutlook={view} />;
  const { rerender } = render(page(now));
  expect(announcement()?.style.left).toBe("25%");
  expect(times(codexTrack().closest("td")!)).toEqual([stamp(42)]);
  expect(chart().queryAllByRole("meter")).toHaveLength(0);
  expect(chart().queryByText(/Room on/)).toBeNull();
  expect(screen.getAllByRole("link", { name: /@thsottiaux/ })).toHaveLength(1);
  rerender(page(view.deadline));
  expect(chart().queryByRole("group", { name: "Forecast across providers" })).toBeNull();
});

test("an absent or rejected bound stays neutral in the notice and measured comparison", () => {
  const page = (view: ResetView, measured: boolean) => (
    <ConductorOutlook
      pools={comparison}
      now={now}
      plan={plan}
      resetOutlook={view}
      timings={measured ? { codex: timing("codex", 1) } : undefined}
    />
  );
  const legacy = resetExample(now);
  const { rerender } = render(page(legacy, false));
  for (const view of [legacy, resetSchema.parse({ ...legacy, bound: "unknown" })]) {
    for (const measured of [false, true]) {
      rerender(page(view, measured));
      const source = screen.getByRole("link", { name: /@thsottiaux/ });
      const evidence = measured ? source : screen.getByRole("region", { name: "Codex reset" });
      expect(evidence.textContent).toContain("Announced reset");
      expect(evidence.textContent).not.toMatch(/Due by|Scheduled for/);
      expect(codexTrack().getAttribute("aria-label")).not.toMatch(/Announced reset (by|at) /);
    }
  }
});

test("one row connects each allowance to its own balance, time plot and renewal dates", () => {
  const withMissing = comparison.map((p) =>
    p.name === "Gemini" ? { ...p, rows: [row, { ...short, left: null, issue: "Unavailable" }] } : p
  );
  render(<ConductorOutlook pools={withMissing} now={now} plan={plan} />);
  expect(displayed()).toHaveLength(4);
  for (const provider of displayed()) {
    const name = provider.getAttribute("aria-label");
    expect(within(provider).getByRole("img").getAttribute("aria-label")).toStartWith(name + " —");
    expect(within(provider).getAllByRole("rowheader")).toHaveLength(1);
    expect(within(provider).getAllByRole("meter").length).toBeGreaterThan(0);
  }
  expect(displayed()[1]?.textContent).not.toMatch(/5h|Not reported/);
  expect(displayed()[2]?.textContent).toContain("5hUnavailable");
  expect(displayed()[3]?.textContent).toContain("No renewal time");
});

test("a dated low reading stays prominent while routine refresh and Fable stay in details", () => {
  const at = now + 120000;
  const view = (state: "updating" | "waiting" | "unavailable") => (
    <ConductorOutlook
      pools={comparison}
      plan={plan}
      now={at}
      refresh={{ state, earliestAt: at + 60000 }}
    />
  );
  const { rerender } = render(view("waiting"));
  const claude = () => within(displayed()[0]!);
  expect(claude().getByText("Almost out at last check")).toBeDefined();
  expect(
    claude()
      .getByText(/Next check possible/)
      .closest("details")?.open
  ).toBe(false);
  expect(
    claude()
      .getByText(/Last usable Fable ceiling/)
      .closest("details")?.open
  ).toBe(false);
  expect(claude().queryByText(/Waiting for Claude/)).toBeNull();
  rerender(view("updating"));
  expect(claude().getByRole("status", { name: "Checking Claude limits" })).toBeDefined();
  expect(claude().queryByText(/Updating Claude/)).toBeNull();
  rerender(view("unavailable"));
  expect(claude().queryByRole("status")).toBeNull();
  expect(claude().queryByText(/Claude refresh unavailable/)).toBeNull();
  expect(claude().getByText("Almost out at last check")).toBeDefined();
});

const total = () => within(chart().getByRole("region", { name: "Time at current pace" }));

test("the shared clock shows when the measured mix changes and which work can continue", () => {
  const page = (at: number) => (
    <ConductorOutlook
      now={at}
      pools={pools}
      plan={plan}
      timings={{ claude: timing("claude", 2), codex: timing("codex", 8) }}
    />
  );
  const { rerender } = render(page(now));
  expect(firstLine()).toBe("2h together at this pace");
  expect(overview().getByText(/Claude reaches its weekly limit/)).toBeDefined();
  expect(overview().getByText(/2 of 4 allowances measured/)).toBeDefined();
  const inspect = total().getByRole("button", { name: "Capacity changes" });
  fireEvent.click(inspect);
  expect(total().getByText("Codex continues for 6h")).toBeDefined();
  expect(total().getByText(/No estimate for Gemini and Other models/)).toBeDefined();
  expect(total().queryByText(/10h/)).toBeNull();
  rerender(page(now + 120000));
  expect(firstLine()).not.toContain("2h together");
  expect(screen.queryByText("Codex continues for 6h")).toBeNull();
});

test("a renewal ends the evidence without claiming the work stops", () => {
  const t = timing("codex", 8);
  render(
    <ConductorOutlook
      now={now}
      pools={pools}
      plan={plan}
      timings={{
        codex: { ...t, windows: [{ ...t.windows[0]!, kind: "on-pace", runsOutAt: null }] },
      }}
    />
  );
  expect(firstLine()).toBe("2d on Codex at this pace");
  expect(overview().getByText(/Codex weekly limit renews/)).toBeDefined();
  expect(total().queryByText(/runs out|together/)).toBeNull();
  expect(overview().getByText(/1 of 4 allowances measured/)).toBeDefined();
});

test("the first line names the only measured allowance and the first limiting week", () => {
  render(
    <ConductorOutlook
      pools={[...pools, { name: "Grok Build", rows: [], notice: "Connect Grok Build" }]}
      now={now}
      plan={plan}
      timings={{ codex: timing("codex", 8) }}
    />
  );
  expect(firstLine()).toBe("8h on Codex at this pace");
  expect(
    overview()
      .getByText(/Codex reaches its weekly limit/)
      .querySelector("time")?.dateTime
  ).toBe(stamp(8));
  expect(
    overview().getByText("1 of 5 allowances measured").closest("[hidden], .sr-only")
  ).toBeNull();
  const missing = screen.getByRole("row", { name: "Grok Build" });
  expect(missing.querySelector("td")?.colSpan).toBe(4);
  expect(within(missing).queryByRole("img")).toBeNull();
  fireEvent.click(chart().getByRole("button", { name: "Forecast across providers" }));
  expect(firstLine()).toBe("8h on Codex at this pace");
  expect(
    overview().getByText("1 of 5 allowances measured").closest("[hidden], .sr-only")
  ).toBeNull();
});

test("the first limit and time remaining after it are visible before opening details", () => {
  const page = (c: number) => (
    <ConductorOutlook
      pools={pools}
      plan={plan}
      now={now}
      timings={{ claude: timing("claude", c), codex: timing("codex", 5) }}
    />
  );
  const { rerender } = render(page(2));
  expect(firstLine()).toBe("2h together at this pace");
  expect(
    screen.getByText("Codex can continue for 3h more.").closest("[hidden], .sr-only")
  ).toBeNull();
  expect(screen.getByText(/Claude reaches its weekly limit/).querySelector("time")?.dateTime).toBe(
    stamp(2)
  );
  rerender(page(5));
  expect(firstLine()).toBe("5h together at this pace");
  expect(screen.getByText(/Claude and Codex reach their weekly limits/)).toBeDefined();
  expect(screen.queryByText(/can continue for/)).toBeNull();
  // A projected exhaustion and a scheduled renewal at the same instant keep their meanings.
  const scheduled = timing("codex", 8);
  rerender(
    <ConductorOutlook
      pools={[pools[0]!, { name: "Codex", rows: [row, short] }]}
      now={now}
      plan={plan}
      timings={{
        claude: timing("claude", 2),
        codex: {
          ...scheduled,
          windows: [
            ...scheduled.windows,
            {
              ...scheduled.windows[0]!,
              durationMinutes: 300,
              kind: "on-pace",
              runsOutAt: null,
              resetAt: short.resetAt,
            },
          ],
        },
      }}
    />
  );
  const tie = overview().getByText(/Claude reaches its weekly limit/);
  expect(tie.textContent).toContain("Codex 5-hour limit renews");
  expect(tie.querySelector("time")?.dateTime).toBe(stamp(2));
  expect(screen.queryByText(/can continue for/)).toBeNull();
});

// The old generic warning gave the impression that the whole subscription was out.
test("a low or exhausted five-hour window cannot stand in for the whole Gemini week", () => {
  const page = (week: number, five: number) => (
    <ConductorOutlook
      now={now}
      pools={[
        {
          name: "Gemini",
          rows: [
            { ...row, left: week },
            { ...short, left: five },
          ],
        },
      ]}
    />
  );
  const { rerender } = render(page(76, 0.6));
  const gemini = () => within(screen.getByRole("row", { name: "Antigravity · Gemini" }));
  expect(gemini().getByText("5-hour limit nearly reached")).toBeDefined();
  expect(gemini().getAllByRole("meter")[0]?.getAttribute("aria-valuenow")).toBe("76");
  expect(gemini().queryByText(/Almost out|Out of quota|unavailable/i)).toBeNull();
  rerender(page(76, 0));
  expect(gemini().getByText("5-hour limit reached")).toBeDefined();
  expect(gemini().getByText(/5h limit · Renews in 2h/)).toBeDefined();
  expect(gemini().queryByText("Out of quota")).toBeNull();
  rerender(page(0, 75));
  expect(gemini().getByText("Weekly limit reached")).toBeDefined();
  expect(gemini().getByText(/Week · Renews in 2d/)).toBeDefined();
  rerender(page(0, 0));
  expect(gemini().getByText("Both limits reached")).toBeDefined();
});

// mt#6931. An unverified renewal cannot guarantee the later interval.
test("the opening comparison asks for a recheck before promising post-renewal time", () => {
  const scheduled = timing("codex", 8);
  const comparison = (budget: typeof plan) => (
    <ConductorOutlook
      executive
      pools={[pools[0]!, { name: "Codex", rows: [row, short] }]}
      now={now}
      plan={budget}
      timings={{
        claude: timing("claude", 5),
        codex: {
          ...scheduled,
          windows: [
            ...scheduled.windows,
            {
              ...scheduled.windows[0]!,
              durationMinutes: 300,
              kind: "on-pace",
              runsOutAt: null,
              resetAt: short.resetAt,
            },
          ],
        },
      }}
    />
  );
  // The original plan protects 15 points on a different week at 34% used.
  // Only Codex is timed until the Claude plan matches the 20% meter.
  const { rerender } = render(comparison(plan));
  expect(firstLine()).toBe("2h on Codex");
  expect(
    overview().getByRole("row", { name: "Claude" }).querySelector("[data-through]")
  ).toBeNull();
  const matched = structuredClone(plan);
  const week = matched.read.levels.find((l) => l.level === "shared-week");
  if (week?.state !== "read" || matched.read.plan.state !== "active")
    throw new Error("Expected a week");
  week.usedPercent = 20;
  week.renewsAt = renewal;
  matched.read.levels = [week, { level: "five-hour", state: "unknown", reason: "no-reading" }];
  matched.read.verdict = { value: "no-pace-target", usedPercent: 20 };
  matched.read.plan.reservePoints = { known: true, value: 0 };
  matched.read.plan.stopLinePercent = { known: true, value: 100 };
  rerender(comparison(matched));
  // The recheck is visible without promising more time after the renewal.
  expect(firstLine()).toBe("2h together");
  const codex = within(overview().getByRole("row", { name: "Codex" }));
  expect(codex.getByRole("img", { name: /^Recheck in 2h/ })).toBeDefined();
  expect(overview().queryByText(/continue for|new reading/)).toBeNull();
});

// mt#6931. Attribution must survive even without a current Codex balance.
test("the opening view marks a timed reset once, with its source, only while it is due", () => {
  const notice = resetExample(now);
  const page = (view: ResetView, rows: Pool[]) => (
    <ConductorOutlook executive pools={rows} now={now} resetOutlook={view} />
  );
  const missing = [{ name: "Codex", rows: [] }];
  const link = () => overview().queryByRole("link", { name: /^Reset .*Opens the post/ });
  const { rerender } = render(page(notice, missing));
  for (const rows of [missing, pools]) {
    rerender(page(notice, rows));
    expect(link()?.getAttribute("href")).toBe(notice.sourceUrl);
    expect(link()?.getAttribute("aria-label")).toContain("Announced");
  }
  // The detail view still states each of these in full.
  for (const change of [
    { status: "cancelled" },
    { status: "expired" },
    { status: "confirmed" },
    { confirmation: "observed" },
    { sourceUrl: "https://example.com" },
  ]) {
    rerender(page(resetSchema.parse({ ...notice, ...change }), pools));
    expect(link()).toBeNull();
  }
});
