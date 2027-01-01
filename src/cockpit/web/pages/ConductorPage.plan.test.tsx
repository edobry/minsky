import { afterAll, afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { CLAUDE_NOW, codexSample } from "../lib/conductor-reading.fixtures";
// These assertions exercise the original detail tools at their new URL.
import { ConductorDetails } from "./conductor-page.fixtures";
import { checkPaceRead, type PlanReading } from "../lib/conductor-plan";
import { partFixtures } from "../lib/conductor-plan.parts.fixtures";
import { fixtures } from "../lib/conductor-plan.states.fixtures";
import { createTestQueryClient } from "../test-utils/query-client";

afterEach(cleanup);
// Unmount queues async notifications and zero-delay query collection. Let that
// last timer turn run before the shared leak check without clearing other work.
afterAll(() => Bun.sleep(1));

// The sentences checked here hold no clock time, so they read the same in every time zone.
const BEHIND = "Behind plan. Claude’s projected weekly use is 60–72% against a budget of 85%.";

function show(loadPlan: () => Promise<PlanReading>, now = fixtures.behind.now) {
  return render(
    <QueryClientProvider client={createTestQueryClient()}>
      <ConductorDetails
        loadGrok={null}
        loadAntigravity={null}
        loadClaude={async () => ({
          status: "ok",
          text: JSON.stringify({
            kind: "assessment",
            provider: "anthropic",
            assessedAt: now,
            collection: { status: "collected" },
            observations: [
              {
                allowance: { limitId: "claude", scope: "all", durationMinutes: 10080 },
                observedAt: now,
                expiresAt: now + 90000,
                resetAt: now + 3600000,
                freshness: "fresh",
                availability: "answered",
                applicability: "applies",
                reported: true,
                headroomPercent: 50,
                usedPercent: 50,
                demandPercentPoints: 20,
                gaps: [],
              },
            ],
          }),
        })}
        loadCodex={null}
        loadPlan={loadPlan}
        now={() => now}
      />
    </QueryClientProvider>
  );
}
const reading = (name: keyof typeof fixtures) => async (): Promise<PlanReading> => ({
  state: "read",
  read: fixtures[name].read,
});
const follows = (first: Element, second: Element) =>
  Boolean(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING);

test("allowances precede the expandable plan and the calculators follow under one heading", async () => {
  show(reading("behind"));
  // The open forecast now compares every subscription. Claude's history
  // is a drill-down so its percentage used cannot replace the comparison.
  const overview = screen.getByRole("region", { name: "Remaining allowance" });
  // The forecast control spans the aligned plots on wide screens, with the same keyboard behavior on mobile.
  const forecast = await screen.findByRole("button", { name: /Forecast across providers/ });
  expect(forecast.getAttribute("aria-expanded")).toBe("true");
  expect(follows(forecast, overview)).toBe(true);
  fireEvent.click(forecast);
  expect(forecast.getAttribute("aria-expanded")).toBe("false");
  expect(screen.queryByRole("group", { name: "Forecast across providers" })).toBeNull();
  fireEvent.click(forecast);
  expect(forecast.getAttribute("aria-expanded")).toBe("true");
  const toggle = screen.getByText("Claude budget and usage history");
  expect(follows(overview, toggle)).toBe(true);
  expect(toggle.closest("details")?.open).toBe(false);
  fireEvent.click(toggle);
  expect(toggle.closest("details")?.open).toBe(true);
  fireEvent.click(toggle);
  expect(toggle.closest("details")?.open).toBe(false);
  fireEvent.click(toggle);
  expect(toggle.closest("details")?.open).toBe(true);
  expect((await screen.findByText("Estimate a workload")).closest("details")?.open).toBe(false);
  expect(await screen.findByText(/Claude’s shared weekly allowance/)).toBeDefined();
  const verdict = await screen.findByRole("heading", { level: 2, name: BEHIND });
  expect(screen.getByText(/Forecast assumptions and history/).closest("details")?.open).toBe(false);
  // The budget-relative range is 60–72% used, so 28–40% could remain. Its midpoint is not a measured balance.
  expect(
    screen.getByText(/28–40% left at renewal, based on the gap to its 85% budget/)
  ).toBeDefined();
  expect(screen.queryByText(/about 34% left/)).toBeNull();
  expect(screen.getByText("60–72% used")).toBeDefined();
  expect(screen.getByText("vs 85% budget")).toBeDefined();
  expect(screen.getByText(/Claude’s shared weekly allowance · percent used/)).toBeDefined();
  expect(verdict.textContent).toBe(BEHIND);
  expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
  const plan = screen.getByRole("region", { name: "The plan" });
  const heading = screen.getByText("Estimate a workload");
  const calculators = screen.getByRole("region", { name: "Subscription capacity" });
  expect(follows(plan, heading)).toBe(true);
  expect(follows(heading, calculators)).toBe(true);
});

test("workload estimates remain optional without a plan", async () => {
  show(reading("noplan"), fixtures.noplan.now);
  expect(await screen.findByRole("heading", { level: 2, name: "No plan set." })).toBeDefined();
  expect(screen.getByText("Estimate a workload")).toBeDefined();
  expect(screen.queryByRole("heading", { name: "Work out another plan" })).toBeNull();
});

test("the old top line and the sentence about predicting are gone", async () => {
  show(reading("behind"));
  await screen.findByRole("heading", { level: 2, name: BEHIND });
  expect(screen.queryByRole("heading", { name: /^Conductor/ })).toBeNull();
  expect(screen.queryByText(/cannot predict exhaustion/)).toBeNull();
  expect(screen.queryByText(/warn\s+agents/)).toBeNull();
});

test("a failed request is can't tell with the reason, and the calculators still work", async () => {
  show(async () => {
    throw new Error("the cockpit is down");
  });
  expect(await screen.findByRole("heading", { level: 2, name: "Can't tell." })).toBeDefined();
  expect(
    screen.getByText(
      "The plan can't be read: the cockpit didn't answer. The page asks again by itself."
    )
  ).toBeDefined();
  fireEvent.change(await screen.findByLabelText("All models weekly final review"), {
    target: { value: "10" },
  });
  fireEvent.click(screen.getByRole("button", { name: "2 research runs" }));
  expect(screen.getByRole("status").textContent).toContain("2 runs fit");
});

// Updating test expectation: the answer here was `{ kind: "pace", levels: [] }`. With the parts
// checked one by one that answer is a reading whose other parts are unknown (the next test), so
// the whole-view case now takes an answer that is not a pace read.
test("an answer of a shape the page does not know is can't tell, and nothing throws", async () => {
  show(async () => checkPaceRead({ kind: "pace-v2", levels: [] }));
  expect(await screen.findByRole("heading", { level: 2, name: "Can't tell." })).toBeDefined();
  expect(screen.getByText(/the answer has a shape this page doesn't know/)).toBeDefined();
  expect(screen.getByRole("region", { name: "Subscription capacity" })).toBeDefined();
});

test("a verdict the page does not know is can't tell, and the rows and calculators still show", async () => {
  show(async () => checkPaceRead(partFixtures["unseen-verdict"].read));
  expect(await screen.findByRole("heading", { level: 2, name: "Can't tell." })).toBeDefined();
  expect(
    screen.getByText(/The verdict can't be read: this page does not know this part of the read\./)
  ).toBeDefined();
  expect(screen.getByText(/North, East\. Resting: South, West\./)).toBeDefined();
  expect(screen.getByText(/Even days: The same share of the week every day/)).toBeDefined();
  expect(screen.getByText("Estimate a workload")).toBeDefined();
  expect(screen.getByRole("region", { name: "Subscription capacity" })).toBeDefined();
});

test("a missing route is can't tell: this cockpit doesn't offer the plan read yet", async () => {
  show(async () => ({ state: "cant-tell", reason: "missing-route", detail: null }));
  expect(
    await screen.findByText(
      "The plan can't be read: this cockpit doesn't offer the plan read yet. The page asks again by itself."
    )
  ).toBeDefined();
  expect(screen.getByText("Estimate a workload")).toBeDefined();
});

test("a daily Claude stop explains which work should pause", async () => {
  const { read, now } = fixtures.behind;
  show(
    async () => ({
      state: "read",
      read: {
        ...read,
        verdict: {
          value: "stopped-for-today",
          line: "today-limit",
          linePercent: 34,
          usedPercent: 34,
        },
      },
    }),
    now
  );
  expect(
    await screen.findByText(
      "Today’s Claude budget is spent. Conductor recommends a pause until tomorrow."
    )
  ).toBeDefined();
  expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(
    "Claude’s budget calls for a pause"
  );
});

// A plan can protect the final points without prescribing a pace. The measured
// stop is distinct from both exhaustion and the scheduled weekly renewal.
const weeklyReading = (kind: "range" | "open" | "renews" | "other-week") => {
  const { read, now } = fixtures.behind;
  const minute = 60_000;
  const renewsAt = now + 60 * minute;
  const known = (value: number) => ({ known: true, value });
  const absent = { known: false, reason: "not-in-plan" };
  const stop =
    kind === "renews"
      ? { state: "renews-first", renewsAt }
      : {
          state: "at",
          earliest: now + 30 * minute,
          latest: kind === "open" ? renewsAt : now + 45 * minute,
          open: kind === "open",
        };
  return checkPaceRead({
    ...read,
    plan: {
      ...read.plan,
      validUntil: known(renewsAt),
      dailySharePoints: absent,
      pacePerHourNow: absent,
      stopLinePercent: known(95),
      reservePoints: known(5),
      targets: [],
    },
    roster: { state: "none", reason: "not-in-plan" },
    course: { state: "none", reason: "plan-states-no-course" },
    today: { state: "unknown", reason: "no-day" },
    levels: read.levels.map((level) =>
      level.level === "five-hour"
        ? { level: level.level, state: "unknown", reason: "no-reading" }
        : { ...level, usedPercent: 50, renewsAt }
    ),
    verdict: { value: "no-pace-target", usedPercent: 50 },
    forecast: {
      ...read.forecast,
      inputs: {
        ...read.forecast.inputs,
        readAt: known(now),
        usedPercent: known(50),
        renewsAt: known(kind === "other-week" ? renewsAt + minute : renewsAt),
        stopLinePercent: known(95),
        todayLimitPercent: absent,
        paces: [kind === "renews" ? 10 : 90, kind === "range" ? 60 : 30].map((perHour, i) => ({
          known: true,
          perHour,
          from: now - (i + 1) * 10 * minute,
          to: now,
          windowMs: (i + 1) * 10 * minute,
          readings: 4,
        })),
      },
      measured: {
        ...read.forecast.measured,
        withoutReset: { ...read.forecast.measured.withoutReset, newWorkStops: stop },
      },
    },
  });
};

test.each([
  ["range", "At this pace, weekly use reaches 95%"],
  ["open", "The week could renew before use reaches 95%"],
  ["renews", "At this pace, the week renews before use reaches 95%"],
  ["other-week", "No time estimate for reaching 95% used"],
] as const)(
  "the Claude reserve uses only the matched measured window (%s)",
  async (kind, expected) => {
    const result = weeklyReading(kind);
    expect(result).toMatchObject({ state: "read", read: { verdict: { value: "no-pace-target" } } });
    show(async () => result);
    const line = await screen.findByText(/Claude has 50% of its week left/);
    expect(line.closest("figcaption")).toBeInstanceOf(HTMLElement);
    expect(line.textContent).toContain("5 points reserved");
    expect(line.textContent).toContain(expected);
    expect(line.textContent).not.toMatch(/runs out|exhausted/i);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Claude has room");
  }
);

test("a Claude plan based on a different reading cannot establish time for this balance", async () => {
  const { read, now } = fixtures.behind;
  show(
    async () => ({
      state: "read",
      read: { ...read, verdict: { value: "no-pace-target", usedPercent: 34 } },
    }),
    now
  );
  // The plan and the live meter disagree. Keep the quota and explain the missing time.
  await screen.findByText("Claude budget · Even days");
  expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(
    "Claude has 50% of its week left"
  );
  const row = screen.getByRole("row", { name: "Claude" });
  expect(row.textContent).toContain("No time estimate for Claude.");
  expect(row.textContent).not.toMatch(/Not counted|budget.*unconfirmed|Available/);
});

test("a single supported budget gap is shown once without inventing a range", async () => {
  const { read } = fixtures.behind;
  show(async () => ({
    state: "read",
    read: { ...read, behindPlan: { known: true, value: { leastPoints: 15, mostPoints: 15 } } },
  }));
  expect(
    await screen.findByText(/30% left at renewal, based on the gap to its 85% budget/)
  ).toBeDefined();
  expect(screen.getByText("70% used")).toBeDefined();
});
test("an impossible budget gap cannot imply a negative or inflated renewal balance", async () => {
  const { read } = fixtures.behind;
  show(async () => ({
    state: "read",
    read: { ...read, behindPlan: { known: true, value: { leastPoints: 87, mostPoints: 90 } } },
  }));
  await screen.findByText(/Claude’s shared weekly allowance/);
  expect(screen.queryByText(/left at renewal/)).toBeNull();
  expect(screen.queryByText(/vs 85% budget/)).toBeNull();
});

test("opening Estimate a workload leads straight to the calculation, with provider-specific comparisons below", async () => {
  show(reading("behind"));
  const toggle = await screen.findByText("Estimate a workload");
  fireEvent.click(toggle);
  const scenario = await screen.findByLabelText("All models weekly final review");
  // The calculation used to be buried in a second collapsed question.
  expect(scenario.closest("details")).toBe(toggle.closest("details"));
  const rates = screen.getByText("Compare upcoming renewals and spending rates");
  expect(follows(scenario, rates)).toBe(true);
  expect(rates.closest("details")?.open).toBe(false);
  expect(screen.getByText("Compare usage with elapsed time").closest("details")?.open).toBe(false);
  expect(screen.getByText(/This calculation uses Claude limits only/)).toBeDefined();
  expect(screen.queryByText(/which session is spending/)).toBeNull();
});

// Compare the forecast and the evidence when only the Codex plan has readings.
test("shows weekly Codex alone with the forecast expanded", async () => {
  render(
    <QueryClientProvider client={createTestQueryClient()}>
      <ConductorDetails
        loadGrok={null}
        loadAntigravity={null}
        now={() => CLAUDE_NOW}
        loadClaude={null}
        loadCodex={async () => codexSample()}
        loadPlan={async () => ({ state: "cant-tell", reason: "network", detail: null })}
      />
    </QueryClientProvider>
  );
  const overview = within(screen.getByRole("region", { name: "Remaining allowance" }));
  const codex = within(overview.getByRole("group", { name: "Codex" }));
  await codex.findByText("83%");
  expect(codex.queryByText("5 hours")).toBeNull();
  // A weekly-only Codex reader also gets the open cross-provider forecast.
  expect(
    screen.getByRole("button", { name: /Forecast across providers/ }).getAttribute("aria-expanded")
  ).toBe("true");
  expect(screen.getByText("Claude budget and usage history").closest("details")?.open).toBe(false);
});

test("marks the last Codex balance stale separately from missing Claude data", async () => {
  render(
    <QueryClientProvider client={createTestQueryClient()}>
      <ConductorDetails
        loadGrok={null}
        loadAntigravity={null}
        now={() => CLAUDE_NOW}
        loadClaude={null}
        loadPlan={null}
        loadCodex={async () => codexSample(17, CLAUDE_NOW - 120000)}
      />
    </QueryClientProvider>
  );
  const overview = within(screen.getByRole("region", { name: "Remaining allowance" }));
  expect((await overview.findByText(/Last reading ·/)).textContent).toMatch(/Dec/);
  expect(overview.getByText("No reading")).toBeDefined();
});
