import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { startFakeClock, stopFakeClock, passTime } from "../test-utils/fake-clock";
import { QueryClientProvider } from "@tanstack/react-query";
import { createTestQueryClient } from "../test-utils/query-client";
import { ConductorAllowance } from "./ConductorAllowance";
afterEach(() => {
  cleanup();
  stopFakeClock();
});
const NOW = Date.parse("2026-12-21T12:00:00Z");
test("checks separate Antigravity groups automatically once without a manual action", async () => {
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
  // The visible view now owns the read. No operator click or second request.
  expect(overview.queryByRole("button", { name: "Check Antigravity" })).toBeNull();
  await overview.findByText("36%");
  expect(overview.getByText("Renewal passed")).toBeDefined();
  expect(overview.getByText("0%")).toBeDefined();
  expect(overview.getByText(/Out of quota/)).toBeDefined();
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
  const alert = await screen.findByText("Limits unavailable");
  expect(alert.parentElement?.textContent).not.toContain("private diagnostics");
  expect(screen.queryByText(/Cockpit owner/)).toBeNull();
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

function showClaude(week: number, short: number | null, age = 0, share: number | null = 0.5) {
  const row = {
    durationMinutes: 10080,
    observedAt: NOW - age,
    expiresAt: NOW - age + 90000,
    resetAt: NOW + 86400000,
    review: null,
    run: null,
  };
  const rows = [
    { ...row, scope: "all", label: "All models weekly", left: week },
    { ...row, scope: "model:fable", label: "Fable weekly", share, left: 16 },
    {
      ...row,
      scope: "all",
      label: "All models · 5h",
      durationMinutes: 300,
      resetAt: NOW + 3600000,
      left: short,
    },
  ];
  render(
    <QueryClientProvider client={createTestQueryClient()}>
      <ConductorAllowance
        snapshots={[
          { source: "Claude", rows },
          { source: "Codex", rows: [{ ...row, scope: "none", label: "Codex weekly", left: 81 }] },
        ]}
        nowMs={NOW}
        claudeLoading={false}
        codexLoading={false}
      />
    </QueryClientProvider>
  );
  return within(screen.getByRole("group", { name: "Claude" }));
}

test("leads with a near-empty shared week and keeps the raw Fable cap in closed details", () => {
  const claude = showClaude(1, 80);
  expect(claude.getByText("Claude is almost out")).toBeDefined();
  expect(claude.getByText(/Fable can use/).textContent).toContain("2%");
  const raw = claude.getByText("16%");
  expect(raw.closest("details")?.open).toBe(false);
  fireEvent.click(claude.getByText("All Claude limits"));
  expect(raw.closest("details")?.open).toBe(true);
  expect(screen.getByText("81%")).toBeDefined();
});
test("an exhausted five-hour window blocks Fable despite weekly room", () => {
  const claude = showClaude(50, 0);
  expect(claude.getByText(/Fable is paused/)).toBeDefined();
  expect(claude.queryByText(/Fable can use/)).toBeNull();
});
test("a tighter short window is its own constraint, never advertised as a weekly amount", () => {
  const claude = showClaude(40, 1);
  expect(claude.getByText(/5-hour limit/)).toBeDefined();
  // The weekly ceiling still applies independently of a nonzero short balance.
  expect(claude.getByText(/Fable can use/).textContent).toContain("16%");
});
test("does not assert a current verdict about an old reading", () => {
  const claude = showClaude(1, 80, 120000);
  expect(claude.getByText(/Stale/)).toBeDefined();
  expect(claude.queryByText("Claude is almost out")).toBeNull();
});
test("missing conversion data leaves usable Fable unknown", () => {
  const claude = showClaude(1, 80, 0, null);
  expect(claude.getByText("Usable Fable allowance unknown")).toBeDefined();
});

test("shares one in-flight check and stops periodic requests after a failure", async () => {
  startFakeClock();
  let reads = 0;
  const load = async () => {
    reads++;
    throw new Error("denied");
  };
  const view = (
    <ConductorAllowance
      snapshots={[]}
      nowMs={NOW}
      claudeLoading={false}
      codexLoading={false}
      load={load}
      refreshMs={30000}
    />
  );
  render(
    <QueryClientProvider client={createTestQueryClient()}>
      {view}
      {view}
    </QueryClientProvider>
  );
  await passTime(1);
  await passTime(90000);
  expect(reads).toBe(1);
  expect(screen.getAllByText("Limits unavailable")).toHaveLength(2);
});

test("keeps an unknown short limit distinct from weekly Fable headroom", () => {
  const claude = showClaude(50, null);
  expect(claude.getByText("Usable Fable allowance unknown")).toBeDefined();
  expect(claude.getByText("Other limits unconfirmed")).toBeDefined();
});

test("the short pause never hides a nearly empty shared week or its separate renewal", () => {
  const claude = showClaude(1, 0);
  const week = claude.getByText(/Shared week almost out/);
  expect(week.textContent).toContain("1%");
  expect(week.textContent).toContain("Renews");
  expect(week.closest("details")).toBeNull();
  expect(claude.getByText(/Fable is paused/)).toBeDefined();
});
test("keeps the short balance visible even when the weekly fraction is smaller", () => {
  const claude = showClaude(1, 4);
  expect(claude.getByText(/Fable can use/).textContent).toContain("2%");
  const short = claude.getByText(/Shared 5-hour limit almost out/);
  expect(short.textContent).toContain("4%");
  expect(short.closest("details")).toBeNull();
});

test("keeps the shared weekly renewal beside a tighter short limit and the separate Fable cap", () => {
  const claude = showClaude(40, 1);
  const week = claude.getByText(/Shared week · 40%/);
  expect(week.closest("details")).toBeNull();
  expect(week.textContent).toContain("Renews");
  const short = claude.getByText("Shared 5-hour limit");
  expect(short.parentElement?.textContent).toContain("Renews");
  expect(claude.getByText("1%")).toBeDefined();
  expect(claude.getByText(/Fable can use/).textContent).toContain("16%");
});
test("marks both exhausted shared periods as hard stops before disclosure", () => {
  const claude = showClaude(0, 0);
  expect(claude.getByText("Claude is out of quota")).toBeDefined();
  const short = claude.getByText(/Shared 5-hour limit empty/);
  expect(short.closest("details")).toBeNull();
  expect(short.textContent).toContain("Renews");
  expect(short.classList.contains("text-warn-red")).toBe(true);
});
