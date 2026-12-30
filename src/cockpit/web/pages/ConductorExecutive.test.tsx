import { afterAll, afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import type { ComponentProps } from "react";
import { createTestQueryClient } from "../test-utils/query-client";
import { assessmentOf, CLAUDE_NOW as at } from "../lib/conductor-reading.fixtures";
import { fleetExample, hour, incompleteFleet } from "../lib/conductor-fleet.fixtures";
import { checkPaceRead } from "../lib/conductor-plan";
import { fixtures } from "../lib/conductor-plan.states.fixtures";
import { localDateTime } from "../lib/conductor-allowance";
import { ConductorPage } from "./ConductorPage";

afterEach(cleanup);
// A final unmount schedules the same zero-delay query cleanup as a page navigation.
afterAll(() => Bun.sleep(1));

const end = at + 48 * hour;
function reading(used = 0.3, matches = true, expires = end) {
  const absent = { known: false, reason: "not-in-plan" };
  const known = (value: number) => ({ known: true, value });
  const data = fixtures.behind.read;
  const pace = (perHour: number, hours: number) => ({
    known: true,
    perHour,
    windowMs: hours * hour,
    from: at - hours * hour,
    to: at,
    readings: 4,
  });
  return checkPaceRead({
    ...data,
    assembledAt: at,
    events: [],
    series: [],
    plan: {
      ...data.plan,
      chosenAt: at - 6 * hour,
      recordedAt: at - 6 * hour,
      validUntil: known(expires),
      dailySharePoints: absent,
      pacePerHourNow: absent,
      reservePoints: known(5),
      stopLinePercent: known(95),
      targets: [],
    },
    roster: { state: "none", reason: "not-in-plan" },
    course: { state: "none", reason: "plan-states-no-course" },
    today: { state: "unknown", reason: "no-day" },
    levels: data.levels.map((l) =>
      l.level === "shared-week"
        ? {
            ...l,
            state: "read",
            usedPercent: used,
            ageMs: 0,
            readAt: at,
            renewsAt: matches ? end : end + hour,
            pace: { lastHour: pace(1.2, 1), today: pace(2.4, 2) },
          }
        : { level: l.level, state: "unknown", reason: "no-reading" }
    ),
    verdict:
      used >= 95
        ? { value: "stopped-for-today", usedPercent: used, linePercent: 95, line: "stop-line" }
        : { value: "no-pace-target", usedPercent: used },
  });
}

type Props = ComponentProps<typeof ConductorPage>;
function group(remainingFraction: number): Props["loadAntigravity"] {
  return async () => ({
    observedAt: at,
    groups: [
      {
        models: "Gemini",
        availability: remainingFraction ? "headroom" : "exhausted",
        expired: [],
        weekly: { remainingFraction: 0.748, resetsAt: new Date(end).toISOString() },
        fiveHour: { remainingFraction, resetsAt: new Date(at + 3 * hour).toISOString() },
      },
    ],
  });
}

async function show(overrides: Props = {}) {
  let reads = 0;
  const client = createTestQueryClient();
  const ui = render(
    <MemoryRouter initialEntries={["/conductor"]}>
      <QueryClientProvider client={client}>
        <ConductorPage
          now={() => at}
          loadPlan={async () => reading()}
          loadClaude={async () => {
            reads++;
            return {
              status: "ok",
              text: assessmentOf("anthropic", [{ left: 99.7, resetAt: end }]),
            };
          }}
          loadCodex={async () => ({
            status: "ok",
            text: assessmentOf("openai", [{ left: 96, resetAt: end }]),
            outlook: {
              route: "codex",
              assessedAt: at,
              windows: [
                {
                  durationMinutes: 10080,
                  kind: "runs-out",
                  observedAt: at,
                  resetAt: end,
                  runsOutAt: at + 20 * hour,
                },
              ],
            },
          })}
          loadAntigravity={group(0.0049)}
          loadGrok={async () => ({
            source: "grok-cli",
            plan: "Premium",
            observedAt: at,
            includedOnly: true,
            weekly: { remainingFraction: 0.575, resetsAt: new Date(end).toISOString() },
          })}
          {...overrides}
        />
      </QueryClientProvider>
    </MemoryRouter>
  );
  await waitFor(() => expect(client.isFetching()).toBe(0));
  return { body: ui.container, reads: () => reads };
}

const summary = () => {
  const el = screen.queryByRole("region", { name: "Work across Minsky" });
  if (!el) throw new Error("Missing executive view");
  return el;
};
const row = (name: string) => within(summary()).getByRole("row", { name });

test("the opening view has one pace chart and all five providers without a switch", async () => {
  const { body } = await show({
    loadPlan: async () =>
      checkPaceRead({ ...fixtures.noplan.read, assembledAt: at, fleetPace: fleetExample(at) }),
  });
  const graph = await screen.findByRole("figure", { name: "Pace across Minsky" });
  const view = summary();
  expect(body.querySelectorAll("h1")).toHaveLength(1);
  expect(body.querySelector("details,button,select,input,textarea")).toBeNull();
  expect(view.contains(graph)).toBe(true);
  const all = within(view).getByRole("table", { name: "Provider capacity" });
  expect(graph.compareDocumentPosition(all) & Node.DOCUMENT_POSITION_FOLLOWING).toBeGreaterThan(0);
  expect([...all.querySelectorAll("tbody tr")].map((r) => r.getAttribute("aria-label"))).toEqual([
    "Claude",
    "Codex",
    "Antigravity · Gemini",
    "Antigravity · Other models",
    "Grok Build",
  ]);
  expect(row("Claude").textContent).toContain("5 jobs/h");
  expect(row("Codex").textContent).toContain("3 jobs/h");
  expect(row("Grok Build").textContent).toContain("57.5%");
  expect(row("Antigravity · Other models").textContent).toContain("No reading");
});

test("older producers keep one clock and distinguish a balance from a timed provider", async () => {
  await show();
  const view = summary();
  expect(within(view).getByRole("heading", { level: 1 }).textContent).toContain("20h on Codex");
  expect(view.textContent).toContain(localDateTime.format(at + 20 * hour));
  expect(view.textContent).toContain("Claude has 99.7% of its week left");
  expect(view.textContent).toContain("Combined duration unknown");
  const claude = row("Claude");
  expect(claude.textContent).toContain("5 points reserved");
  expect(claude.textContent).toContain("94.7 points");
  expect(claude.textContent).not.toContain("unconfirmed");
  expect(
    within(claude).getByRole("meter", { name: "Week left" }).getAttribute("aria-valuenow")
  ).toBe("99.7");
  expect(row("Codex").textContent).toContain(localDateTime.format(end));
  expect(row("Codex").querySelector("[data-through]")?.getAttribute("data-through")).toBe(
    String(at + 20 * hour)
  );
});

test.each([0.0049, 0])("reports only the binding short limit at %p", async (fraction) => {
  await show({ loadAntigravity: group(fraction) });
  const text = row("Antigravity · Gemini").textContent ?? "";
  expect(text).toContain(fraction ? "5-hour limit nearly reached" : "5-hour limit reached");
  expect(text).toContain(fraction ? "0.49%" : "0%");
  expect(text.indexOf("74.8%")).toBeGreaterThanOrEqual(0);
  expect(text.indexOf("74.8%")).toBeLessThan(text.indexOf(fraction ? "0.49%" : "0%"));
  expect(text).not.toMatch(/Almost out|Out of quota/);
  if (!fraction) expect(summary().textContent).toContain("Gemini is already at its 5-hour limit");
});

test("a dated five-minute-old balance retains the reading and a conditional recent-rate range", async () => {
  await show({
    now: () => at + 300_000,
    loadPlan: async () => reading(10.3),
    loadClaude: async () => ({
      status: "ok",
      text: assessmentOf("anthropic", [{ left: 89.7, resetAt: end }]),
    }),
  });
  const text = row("Claude").textContent;
  expect(text).toContain(localDateTime.format(at));
  expect(text).toContain("5 min ago");
  expect(text).toContain("89.7%");
  expect(text).toContain("89.5–89.6% now if recent rates held");
  expect(text).not.toContain("Available");
});

test.each(["other week", "expired plan"])(
  "withholds extrapolation for %s without losing the observed value",
  async (mode) => {
    await show({
      now: () => at + 300_000,
      loadPlan: async () =>
        reading(10.3, mode !== "other week", mode === "expired plan" ? at + 100_000 : end),
      loadClaude: async () => ({
        status: "ok",
        text: assessmentOf("anthropic", [{ left: 89.7, resetAt: end }]),
      }),
    });
    const text = row("Claude").textContent;
    expect(text).toContain("89.7%");
    expect(text).not.toMatch(/if recent rates held|5 points reserved/);
  }
);

test("a five-point reserve protects the whole remaining week at the stop line", async () => {
  await show({
    loadPlan: async () => reading(95),
    loadClaude: async () => ({
      status: "ok",
      text: assessmentOf("anthropic", [{ left: 5, resetAt: end }]),
    }),
  });
  expect(row("Claude").textContent).toContain("Worker limit reached");
  expect(row("Claude").textContent).toContain("5 points reserved");
  expect(row("Claude").querySelector("[data-through]")).toBeNull();
});

test("partial work coverage preserves the source's own limits", async () => {
  await show({
    loadPlan: async () =>
      checkPaceRead({
        ...fixtures.noplan.read,
        assembledAt: at,
        fleetPace: incompleteFleet("unconverted", at),
      }),
  });
  expect(summary().textContent).toContain("Codex alone");
  expect(row("Claude").textContent).toContain("99.7%");
  expect(row("Claude").textContent).not.toContain("0 jobs/h");
});

test("the original evidence and tools remain reachable without a second Claude read", async () => {
  const { reads } = await show();
  const details = within(summary()).getByRole("link", { name: "History and planning" });
  fireEvent.click(details);
  expect(await screen.findByText("Estimate a workload")).toBeDefined();
  expect(screen.getByText("Claude budget and usage history")).toBeDefined();
  fireEvent.click(screen.getByRole("link", { name: "Back to capacity" }));
  expect(summary()).toBeDefined();
  expect(reads()).toBe(1);
});

test("a verified contribution has one outlook and does not imply a missing Minsky pace", async () => {
  await show({
    loadPlan: async () =>
      checkPaceRead({ ...fixtures.noplan.read, assembledAt: at, fleetPace: fleetExample(at) }),
  });
  const source = row("Claude").textContent;
  expect(source).toContain("5 jobs/h available");
  expect(source).not.toMatch(/No time estimate|no current Claude spending plan/);
  expect(row("Grok Build").textContent).toContain("Outside this work mix");
  expect(within(summary()).getByText("Pace set").nextElementSibling?.textContent).toBe("6");
});
