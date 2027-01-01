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
function reading(used = 0.3, matches = true, expires = end, hasRates = true) {
  const missing = { known: false, reason: "no-readings" };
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
            pace: hasRates
              ? { lastHour: pace(1.2, 1), today: pace(2.4, 2) }
              : { lastHour: missing, today: missing },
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
            paidUsage: "off",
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

// mt#7144: sentences became drawings and short marks. Exact values moved to the meters'
// accessible text, and the full statements stay in the detail view (Eugene, Dec 31).
const meter = (provider: string, name = "Week left") =>
  within(row(provider)).getByRole("meter", { name });

const words = (view: Node) => {
  const walker = document.createTreeWalker(view, NodeFilter.SHOW_TEXT);
  const found: string[] = [];
  while (walker.nextNode())
    if (!walker.currentNode.parentElement?.closest(".sr-only"))
      found.push(walker.currentNode.textContent?.trim() ?? "");
  return found.filter(Boolean);
};
const claudeAt = (left: number, more = {}) => ({
  loadClaude: async () => ({
    status: "ok" as const,
    text: assessmentOf("anthropic", [{ left, resetAt: end }]),
    ...more,
  }),
});
const failed = async () => Promise.reject(new Error("offline"));
const boost = { kind: "dated" as const, endsAt: end, maxFactor: 2 };
const states: [string, Props, string, RegExp][] = [
  ["stopped checks", claudeAt(60, { checksStopped: true }), "Claude", /^Checks stopped\. .*only/],
  ["an open boost", claudeAt(60, { notice: boost }), "Claude", /^Boost offered\. .*2x usage/],
  [
    "both at once",
    claudeAt(60, { checksStopped: true, notice: boost }),
    "Claude",
    /^Boost offered\. /,
  ],
  [
    "an expired plan",
    { ...claudeAt(99.7), loadPlan: async () => reading(0.3, true, at - 1) },
    "Claude",
    /^Plan expired\. The Claude plan has expired/,
  ],
  ["a failed login", { loadGrok: failed }, "Grok Build", /^Check login\. Check grok login/],
  ["a failed update", { loadAntigravity: failed }, "Antigravity · Gemini", /^No update\. Anti/],
  [
    "a used-up five-hour limit",
    { loadAntigravity: group(0) },
    "Antigravity · Gemini",
    /^5h used up\. 5-hour limit reached/,
  ],
];
test.each(states)(
  "%s is a short mark that names the full statement",
  async (_, props, who, name) => {
    await show(props);
    const mark = await within(row(who)).findByRole("link", { name });
    expect(mark.getAttribute("href")).toContain("view=details");
    const visible = words(summary());
    expect(visible.length).toBeGreaterThan(5);
    // Walks text nodes, so that a sentence inside a mark is found too.
    for (const text of visible) expect(text.split(/\s+/).length).toBeLessThanOrEqual(4);
  }
);

test.each([
  [0, "0%", "Weekly limit reached."],
  [4, "4%", "Weekly limit nearly reached."],
])("a week at %s has an icon beside its number and no second statement", async (left, n, name) => {
  await show({ ...claudeAt(left), loadPlan: undefined });
  expect(within(row("Claude")).getByRole("img", { name })).toBeDefined();
  expect(row("Claude").textContent).toContain(n);
  expect(words(row("Claude")).join(" ")).not.toMatch(/limit/i);
});

test("a low last reading keeps its icon and says that it is old", async () => {
  await show({ ...claudeAt(4), now: () => at + 300_000, loadPlan: undefined });
  expect(
    within(row("Claude")).getByRole("img", {
      name: "Weekly limit nearly reached at the last reading.",
    })
  ).toBeDefined();
});

test("almost full does not read as full", async () => {
  await show();
  expect(row("Claude").textContent).toContain(">99%");
});

test("each provider opens the details", async () => {
  await show();
  fireEvent.click(within(row("Claude")).getByRole("link", { name: "Claude" }));
  expect(await screen.findByText("Estimate a workload")).toBeDefined();
});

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
  expect(row("Grok Build").textContent).toMatch(/5[78]%/);
  expect(
    within(row("Antigravity · Other models")).getByRole("img", { name: "Week left: no reading" })
  ).toBeDefined();
});

test("older producers keep one clock and distinguish a balance from a timed provider", async () => {
  await show();
  const view = summary();
  expect(within(view).getByRole("heading", { level: 1 }).textContent).toContain("20h on Codex");
  expect(view.textContent).not.toMatch(/week left\.|duration unknown|unknown|No time estimate/);
  const claude = row("Claude");
  const said = meter("Claude").getAttribute("aria-valuetext");
  expect(said).toContain("5 points reserved, 94.7% to the worker limit");
  expect(said).toContain("99.7% left");
  expect(
    within(claude).getByRole("meter", { name: "Week left" }).getAttribute("aria-valuenow")
  ).toBe("99.7");
  expect(
    within(row("Codex")).getByRole("img", { name: `Renews ${localDateTime.format(end)}` })
  ).toBeDefined();
  expect(
    within(row("Codex"))
      .getByRole("img", { name: /^Limit in 20h/ })
      .getAttribute("aria-label")
  ).toContain(localDateTime.format(at + 20 * hour));
  expect(row("Codex").querySelector("[data-through]")?.getAttribute("data-through")).toBe(
    String(at + 20 * hour)
  );
});

test.each([0.0049, 0])("reports only the binding short limit at %p", async (fraction) => {
  await show({ loadAntigravity: group(fraction) });
  const text = row("Antigravity · Gemini").textContent ?? "";
  expect(text).toContain(fraction ? "5h low" : "5h used up");
  expect(text).toContain("75%");
  expect(meter("Antigravity · Gemini", "5h left").getAttribute("aria-valuetext")).toContain(
    fraction ? "0.49% left" : "0% left"
  );
  expect(text).not.toMatch(/Almost out|Out of quota/);
});

test("a dated five-minute-old balance retains the reading and a conditional recent-rate range", async () => {
  await show({ ...claudeAt(89.7), now: () => at + 300_000, loadPlan: async () => reading(10.3) });
  const text = row("Claude").textContent;
  expect(text).toContain("5 min");
  expect(text).toContain("90%");
  const estimate = within(row("Claude")).getByText("≈89.5–89.6% now");
  expect(estimate.closest("td")).toBe(meter("Claude").closest("td"));
  const said = meter("Claude").getAttribute("aria-valuetext");
  expect(said).toContain("89.7% left at last reading");
  expect(said).toContain("about 89.5–89.6% now if recent rates held");
  expect(text).not.toContain("Available");
  fireEvent.click(within(row("Claude")).getByRole("link", { name: "Claude" }));
  expect(await screen.findByText("About 89.5–89.6% now if recent rates held.")).toBeDefined();
});

test("a single consistent rate gives one estimate beside the measurement", async () => {
  // Only the hourly rate fits the two points used since renewal.
  await show({ ...claudeAt(98), now: () => at + 300_000, loadPlan: async () => reading(2) });
  expect(within(row("Claude")).getByText("≈97.9% now")).toBeDefined();
  expect(meter("Claude").getAttribute("aria-valuenow")).toBe("98");
});

test("one full reading with no rate keeps the balance and age alone", async () => {
  await show({
    ...claudeAt(100),
    now: () => at + 300_000,
    loadPlan: async () => reading(0, true, end, false),
  });
  const text = row("Claude").textContent;
  expect(text).toContain("100%");
  expect(text).toContain("5 min");
  expect(text).not.toMatch(/≈|used up|reached/i);
  expect(meter("Claude").getAttribute("aria-valuetext")).not.toContain("recent rates");
});

test.each(["other week", "expired plan"])(
  "withholds extrapolation for %s without losing the observed value",
  async (mode) => {
    await show({
      now: () => at + 300_000,
      loadPlan: async () =>
        reading(10.3, mode !== "other week", mode === "expired plan" ? at + 100_000 : end),
      ...claudeAt(89.7),
    });
    const text = meter("Claude").getAttribute("aria-valuetext");
    expect(text).toContain("89.7%");
    expect(row("Claude").textContent).not.toContain("≈");
    expect(text).not.toMatch(/if recent rates held|5 points reserved/);
  }
);

test("a five-point reserve protects the whole remaining week at the stop line", async () => {
  await show({ ...claudeAt(5), loadPlan: async () => reading(95) });
  expect(row("Claude").textContent).toContain("Worker limit");
  expect(meter("Claude").getAttribute("aria-valuetext")).toContain("5 points reserved");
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
  expect(meter("Claude").getAttribute("aria-valuetext")).toContain("99.7%");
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
  expect(source).toContain("5 jobs/h");
  expect(source).not.toMatch(/No time estimate|no current Claude spending plan/);
  expect(row("Grok Build").textContent).toContain("Outside mix");
  expect(within(summary()).getByText("Pace set").nextElementSibling?.textContent).toBe("6");
});
