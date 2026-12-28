import { afterEach, expect, test } from "bun:test";
import { cleanup, screen, waitFor } from "@testing-library/react";
import { ConductorPage, renderPage } from "./conductor-page.fixtures";
import type { GrokLoader } from "./conductor-grok";

afterEach(cleanup);

const now = Date.parse("2026-12-28T12:00:00Z");
const reading = {
  observedAt: now,
  plan: "Premium" as const,
  weekly: { remainingFraction: 0.575, resetsAt: "2027-01-01T12:00:00Z" },
  includedOnly: true,
};

function show(loadGrok: GrokLoader) {
  return renderPage(<ConductorPage now={() => now} loadClaude={null} loadGrok={loadGrok} />);
}

const grok = () => screen.getByRole("row", { name: "Grok Build" });

test("shows the included week in the main Grok row and the limits disclosure", async () => {
  show(async () => reading);
  await waitFor(() => expect(grok().textContent).toContain("57.5%"));
  expect(grok().textContent).toContain("Available");
  expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Grok Build has room");
  expect(screen.getByLabelText("Remaining allowance").textContent).toContain("Premium");
});

test("displays a known balance but withholds advice if billing is uncertain", async () => {
  show(async () => ({ ...reading, includedOnly: false }));
  await waitFor(() => expect(grok().textContent).toContain("57.5%"));
  expect(grok().textContent).toContain("Check billing");
  expect(grok().textContent).not.toContain("Available");
  expect(screen.getByRole("heading", { level: 1 }).textContent).not.toContain("has room");
});

test("an exhausted week reports zero without recommending Grok", async () => {
  show(async () => ({ ...reading, weekly: { ...reading.weekly, remainingFraction: 0 } }));
  await waitFor(() => expect(grok().textContent).toContain("Out of quota"));
  expect(grok().textContent).toContain("0%");
  expect(grok().textContent).not.toContain("Available");
});

test("an elapsed week does not imply a refill", async () => {
  show(async () => ({ status: "expired" }));
  await waitFor(() => expect(grok().textContent).toContain("renewal"));
  expect(grok().textContent).not.toContain("Available");
});

test("handles signed-out or failed checks without showing a zero or the error", async () => {
  show(async () => {
    throw new Error("private-marker");
  });
  await waitFor(() => expect(grok().textContent).toContain("grok login"));
  expect(grok().textContent).not.toContain("private-marker");
  expect(grok().textContent).not.toContain("Out of quota");
});

test("a stale Grok week stays dated and cannot make a route available", async () => {
  show(async () => ({ ...reading, observedAt: now - 120_000 }));
  await waitFor(() => expect(grok().textContent).toContain("Last reading"));
  expect(grok().textContent).toContain("57.5%");
  expect(grok().textContent).not.toContain("Available");
  expect(screen.getByRole("heading", { level: 1 }).textContent).not.toContain("has room");
});
