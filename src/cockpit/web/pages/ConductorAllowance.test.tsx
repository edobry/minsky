import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { createTestQueryClient } from "../test-utils/query-client";
import { ConductorAllowance } from "./ConductorAllowance";
afterEach(cleanup);
const NOW = Date.parse("2026-12-21T12:00:00Z");
test("checks separate Antigravity groups only on request", async () => {
  let reads = 0;
  const loadAntigravity = async () => {
    reads++;
    return {
      observedAt: NOW,
      groups: [
        {
          models: "Gemini" as const,
          expired: ["fiveHour" as const],
          availability: "unknown" as const,
          weekly: { remainingFraction: 0.36, resetsAt: null },
          fiveHour: null,
        },
        {
          models: "Claude and GPT" as const,
          expired: [],
          availability: "exhausted" as const,
          weekly: null,
          fiveHour: { remainingFraction: 0, resetsAt: null },
        },
      ],
    };
  };
  render(
    <QueryClientProvider client={createTestQueryClient()}>
      <ConductorAllowance
        snapshots={[]}
        nowMs={NOW}
        claudeLoading={false}
        codexLoading={false}
        load={loadAntigravity}
      />
    </QueryClientProvider>
  );
  const overview = within(screen.getByRole("region", { name: "Remaining allowance" }));
  expect(reads).toBe(0);
  fireEvent.click(overview.getByRole("button", { name: "Check Antigravity" }));
  await overview.findByText("36%");
  expect(overview.getByText("Renewal passed")).toBeDefined();
  expect(overview.getByText("0%")).toBeDefined();
  expect(overview.getByText("Exhausted")).toBeDefined();
  expect(overview.getByText("Claude and GPT")).toBeDefined();
  expect(reads).toBe(1);
});
test("does not show raw provider errors", async () => {
  render(
    <QueryClientProvider client={createTestQueryClient()}>
      <ConductorAllowance
        snapshots={[]}
        nowMs={NOW}
        claudeLoading={false}
        codexLoading={false}
        load={async () => {
          throw new Error("private diagnostics");
        }}
      />
    </QueryClientProvider>
  );
  fireEvent.click(screen.getByRole("button", { name: "Check Antigravity" }));
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("Couldn’t read limits");
  expect(alert.textContent).not.toContain("private diagnostics");
});

test("keeps the conservative usable weekly amount when the shared week binds", () => {
  const row = {
    durationMinutes: 10080,
    observedAt: NOW,
    resetAt: NOW + 86400000,
    review: null,
    run: null,
  };
  const rows = [
    { ...row, scope: "all", label: "All models weekly", left: 6.195 },
    { ...row, scope: "model:fable", label: "Fable weekly", share: 0.5, left: 50 },
  ];
  render(
    <QueryClientProvider client={createTestQueryClient()}>
      <ConductorAllowance
        snapshots={[{ source: "Claude", rows }]}
        nowMs={NOW}
        claudeLoading={false}
        codexLoading={false}
      />
    </QueryClientProvider>
  );
  expect(screen.getByText(/Fable can use/).textContent).toContain("12.39%");
});
