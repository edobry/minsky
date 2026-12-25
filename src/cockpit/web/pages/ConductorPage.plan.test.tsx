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
const BEHIND =
  "Behind plan. At this pace about 66% of the week is used when it renews; the plan is 85%.";

function show(loadPlan: () => Promise<PlanReading>, now = fixtures.behind.now) {
  return render(
    <QueryClientProvider client={createTestQueryClient()}>
      <ConductorPage
        loadAntigravity={null}
        loadClaude={null}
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
  const toggle = screen.getByText("Forecast and pace");
  expect(follows(overview, toggle)).toBe(true);
  fireEvent.click(toggle);
  expect(toggle.closest("details")?.open).toBe(true);
  const verdict = await screen.findByRole("heading", { level: 1 });
  expect(verdict.textContent).toBe(BEHIND);
  expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
  const plan = screen.getByRole("region", { name: "The plan" });
  const heading = screen.getByRole("heading", { level: 2, name: "Work out another plan" });
  const calculators = screen.getByRole("region", { name: "Subscription capacity" });
  expect(follows(plan, heading)).toBe(true);
  expect(follows(heading, calculators)).toBe(true);
});

test("the heading over the calculators is 'Work out a plan' when none is set", async () => {
  show(reading("noplan"), fixtures.noplan.now);
  expect(await screen.findByRole("heading", { level: 1, name: "No plan set." })).toBeDefined();
  expect(screen.getByRole("heading", { level: 2, name: "Work out a plan" })).toBeDefined();
  expect(screen.queryByRole("heading", { name: "Work out another plan" })).toBeNull();
});

test("the old top line and the sentence about predicting are gone", async () => {
  show(reading("behind"));
  await screen.findByRole("heading", { level: 1 });
  expect(screen.queryByRole("heading", { name: /^Conductor/ })).toBeNull();
  expect(screen.queryByText(/cannot predict exhaustion/)).toBeNull();
  expect(screen.queryByText(/warn\s+agents/)).toBeNull();
});

test("a failed request is can't tell with the reason, and the calculators still work", async () => {
  show(async () => {
    throw new Error("the cockpit is down");
  });
  expect(await screen.findByRole("heading", { level: 1, name: "Can't tell." })).toBeDefined();
  expect(
    screen.getByText(
      "The plan can't be read: the cockpit didn't answer. The page asks again by itself."
    )
  ).toBeDefined();
  fireEvent.click(screen.getByRole("button", { name: "2 research runs" }));
  expect(screen.getByRole("status").textContent).toContain("2 runs fit");
});

// Updating test expectation: the answer here was `{ kind: "pace", levels: [] }`. With the parts
// checked one by one that answer is a reading whose other parts are unknown (the next test), so
// the whole-view case now takes an answer that is not a pace read.
test("an answer of a shape the page does not know is can't tell, and nothing throws", async () => {
  show(async () => checkPaceRead({ kind: "pace-v2", levels: [] }));
  expect(await screen.findByRole("heading", { level: 1, name: "Can't tell." })).toBeDefined();
  expect(screen.getByText(/the answer has a shape this page doesn't know/)).toBeDefined();
  expect(screen.getByRole("region", { name: "Subscription capacity" })).toBeDefined();
});

test("a verdict the page does not know is can't tell, and the rows and calculators still show", async () => {
  show(async () => checkPaceRead(partFixtures["unseen-verdict"].read));
  expect(await screen.findByRole("heading", { level: 1, name: "Can't tell." })).toBeDefined();
  expect(
    screen.getByText(/The verdict can't be read: this page does not know this part of the read\./)
  ).toBeDefined();
  expect(screen.getByText(/North, East\. Resting: South, West\./)).toBeDefined();
  expect(screen.getByText(/Even days: The same share of the week every day/)).toBeDefined();
  expect(screen.getByRole("heading", { level: 2, name: "Work out another plan" })).toBeDefined();
  expect(screen.getByRole("region", { name: "Subscription capacity" })).toBeDefined();
});

test("a missing route is can't tell: this cockpit doesn't offer the plan read yet", async () => {
  show(async () => ({ state: "cant-tell", reason: "missing-route", detail: null }));
  expect(
    await screen.findByText(
      "The plan can't be read: this cockpit doesn't offer the plan read yet. The page asks again by itself."
    )
  ).toBeDefined();
  expect(screen.getByRole("heading", { level: 2, name: "Work out another plan" })).toBeDefined();
});
