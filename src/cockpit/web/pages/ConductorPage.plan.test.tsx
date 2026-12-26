import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { ConductorPage } from "./ConductorPage";
import { checkPaceRead, type PlanReading } from "../lib/conductor-plan";
import { partFixtures } from "../lib/conductor-plan.parts.fixtures";
import { fixtures } from "../lib/conductor-plan.states.fixtures";
import { createTestQueryClient } from "../test-utils/query-client";

afterEach(cleanup);

// The sentences checked here hold no clock time, so they read the same in every time zone.
const BEHIND = "Behind plan. Claude’s projected weekly use is 60–72% against a budget of 85%.";

function show(loadPlan: () => Promise<PlanReading>, now = fixtures.behind.now) {
  return render(
    <QueryClientProvider client={createTestQueryClient()}>
      <ConductorPage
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
  // Quota comes first. Open the forecast to exercise its original document order.
  const overview = screen.getByRole("region", { name: "Remaining allowance" });
  const toggle = screen.getByText("Claude usage forecast");
  expect(follows(overview, toggle)).toBe(true);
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

test("an active roster without a usage target cannot confirm a Claude budget", async () => {
  const { read, now } = fixtures.behind;
  show(
    async () => ({
      state: "read",
      read: { ...read, verdict: { value: "no-pace-target", usedPercent: 34 } },
    }),
    now
  );
  await screen.findByText(/Claude budget/);
  expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(
    "Claude has quota, budget unconfirmed"
  );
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
