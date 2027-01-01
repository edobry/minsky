import { afterAll, afterEach, expect, test } from "bun:test";
import { focusManager, onlineManager } from "@tanstack/react-query";
import { cleanup, screen, waitFor } from "@testing-library/react";
import { ConductorPage, renderPage } from "./conductor-page.fixtures";
import type { GrokLoader } from "./conductor-grok";

afterEach(cleanup);
// Unmount queues async notifications and zero-delay query collection. Let that
// last timer turn run before the shared leak check without clearing other work.
afterAll(() => Bun.sleep(1));

const now = Date.parse("2026-12-28T12:00:00Z");
const reading = {
  source: "grok-cli" as const,
  observedAt: now,
  plan: "Premium" as const,
  weekly: { remainingFraction: 0.575, resetsAt: "2027-01-01T12:00:00Z" },
  paidUsage: "off" as const,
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
  const detail = screen.getByLabelText("Remaining allowance");
  expect(detail.textContent).toContain("Premium");
  expect(detail.textContent).toContain("Signed-in Grok CLI");
  expect(detail.querySelector("time")?.dateTime).toBe(new Date(now).toISOString());
});

test("counts Grok without a billing notice when no limit is set and nothing paid was used", async () => {
  show(async () => ({ ...reading, paidUsage: "none" }));
  await waitFor(() => expect(grok().textContent).toContain("57.5%"));
  expect(grok().textContent).toContain("Available");
  expect(grok().textContent).not.toContain("Check billing");
  expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Grok Build has room");
});

test("displays a known balance but withholds advice if billing is uncertain", async () => {
  show(async () => ({ ...reading, paidUsage: "unverified" }));
  await waitFor(() => expect(grok().textContent).toContain("57.5%"));
  expect(grok().textContent).toContain("Check billing");
  expect(grok().textContent).not.toContain("Available");
  expect(screen.getByRole("heading", { level: 1 }).textContent).not.toContain("has room");
});

test.each([
  { usedCents: 0, detail: "$0.00 of $1.00 in pay-as-you-go usage" },
  { usedCents: 51, detail: "$0.51 of $1.00 in pay-as-you-go usage" },
  { usedCents: null, detail: "$1.00 limit, usage unknown" },
])("shows the CLI reading and dashboard caveat for $detail", async ({ detail }) => {
  const billingNotice = `Grok CLI reports ${detail}. Usage & Billing may show a different total. Check billing before assigning work.`;
  show(async () => ({ ...reading, plan: "Ultra", paidUsage: "unverified", billingNotice }));
  await waitFor(() => expect(grok().textContent).toContain("57.5%"));
  expect(grok().textContent).toContain(`Grok CLI reports ${detail}.`);
  expect(grok().textContent).toContain("Usage & Billing may show a different total.");
  expect(grok().textContent).not.toContain("Available");
});

test("an exhausted week reports zero without recommending Grok", async () => {
  show(async () => ({ ...reading, weekly: { ...reading.weekly, remainingFraction: 0 } }));
  // Identify the specific allowance that holds Grok out of the recommendation.
  await waitFor(() => expect(grok().textContent).toContain("Weekly limit reached"));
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
  expect(grok().textContent).not.toMatch(/Out of quota|limit reached/);
});

test("a stale Grok week stays dated and cannot make a route available", async () => {
  show(async () => ({ ...reading, observedAt: now - 120_000 }));
  await waitFor(() => expect(grok().textContent).toContain("Last reading"));
  expect(grok().textContent).toContain("57.5%");
  expect(grok().textContent).not.toContain("Available");
  expect(screen.getByRole("heading", { level: 1 }).textContent).not.toContain("has room");
});

test.each(["return", "reconnect"])("a failed Grok check recovers on %s", async (event) => {
  const online = onlineManager.isOnline();
  let calls = 0;
  try {
    onlineManager.setOnline(true);
    focusManager.setFocused(true);
    show(async () => {
      if (++calls === 1) throw new TypeError("offline");
      return reading;
    });
    await waitFor(() => expect(grok().textContent).toContain("grok login"));
    expect(calls).toBe(1);
    if (event === "return") {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    } else {
      onlineManager.setOnline(false);
      onlineManager.setOnline(true);
    }
    await waitFor(() => expect(grok().textContent).toContain("57.5%"));
    expect(calls).toBe(2);
    expect(grok().textContent).toContain("Available");
  } finally {
    focusManager.setFocused(undefined);
    onlineManager.setOnline(online);
  }
});
