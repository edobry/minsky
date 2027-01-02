import { StrictMode } from "react";
import { afterAll, afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { startFakeClock, stopFakeClock, passTime } from "../test-utils/fake-clock";
import { QueryClientProvider } from "@tanstack/react-query";
import { createTestQueryClient } from "../test-utils/query-client";
import { ConductorAllowance } from "./ConductorAllowance";
afterEach(() => {
  cleanup();
  stopFakeClock();
});
// Unmount queues async notifications and zero-delay query collection. Let that
// last timer turn run before the shared leak check without clearing other work.
afterAll(() => Bun.sleep(1));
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
  expect(overview.getByText("Other models")).toBeDefined();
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
  expect(
    within(screen.getByRole("group", { name: "Claude" })).getByText(/Fable shares Claude’s limits/)
      .textContent
  ).toContain("12.39%");
});

function showClaude(
  week: number,
  short: number | null,
  age = 0,
  share: number | null = 0.5,
  renewal = NOW + 86400000
) {
  const row = {
    durationMinutes: 10080,
    observedAt: NOW - age,
    expiresAt: NOW - age + 90000,
    resetAt: renewal,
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
  expect(claude.getByText(/Fable shares Claude’s limits/).textContent).toContain("2%");
  const raw = claude.getByText("16%");
  expect(raw.closest("details")?.open).toBe(false);
  fireEvent.click(claude.getByText("All Claude limits"));
  expect(raw.closest("details")?.open).toBe(true);
  expect(within(screen.getByRole("group", { name: "Codex" })).getByText("81%")).toBeDefined();
});
test("an exhausted five-hour window blocks Fable despite weekly room", () => {
  const claude = showClaude(50, 0);
  expect(claude.getByText(/Fable is paused/)).toBeDefined();
  expect(claude.queryByText(/Fable shares Claude’s limits/)).toBeNull();
});
test("a tighter short window is its own constraint, never advertised as a weekly amount", () => {
  const claude = showClaude(40, 1);
  expect(claude.getByText(/5-hour limit/)).toBeDefined();
  // The weekly ceiling still applies independently of a nonzero short balance.
  expect(claude.getByText(/Fable shares Claude’s limits/).textContent).toContain("16%");
});
test("does not assert a current verdict about an old reading", () => {
  const claude = showClaude(1, 80, 120000);
  expect(claude.getByText(/Last reading ·/).textContent).toContain("Dec");
  expect(claude.queryByText(/Stale/)).toBeNull();
  expect(claude.queryByText("Claude is almost out")).toBeNull();
  const outlook = screen.getByRole("region", { name: "Work outlook" });
  expect(outlook.textContent).toMatch(/Claude was nearly out on Dec/);
  expect(outlook.textContent).not.toContain("Claude has room");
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
  expect(week.closest("details")).toBe(screen.getByText(/Limits, renewals/).closest("details"));
  expect(screen.getByRole("region", { name: "Work outlook" }).textContent).toContain(
    week.textContent?.match(/[0-9]+%/)?.[0]
  );
  expect(claude.getByText(/Fable is paused/)).toBeDefined();
});
test("keeps the short balance visible even when the weekly fraction is smaller", () => {
  const claude = showClaude(1, 4);
  expect(claude.getByText(/Fable shares Claude’s limits/).textContent).toContain("2%");
  const short = claude.getByText(/Shared 5-hour limit almost out/);
  expect(short.textContent).toContain("4%");
  expect(short.closest("details")).toBe(screen.getByText(/Limits, renewals/).closest("details"));
  expect(screen.getByRole("region", { name: "Work outlook" }).textContent).toContain(
    short.textContent?.match(/[0-9]+%/)?.[0]
  );
});

test("keeps the shared weekly renewal beside a tighter short limit and the separate Fable cap", () => {
  const claude = showClaude(40, 1);
  const week = claude.getByText(/Shared week · 40%/);
  expect(week.closest("details")).toBe(screen.getByText(/Limits, renewals/).closest("details"));
  expect(screen.getByRole("region", { name: "Work outlook" }).textContent).toContain(
    week.textContent?.match(/[0-9]+%/)?.[0]
  );
  expect(week.textContent).toContain("Renews");
  const short = claude.getByText("Shared 5-hour limit");
  expect(short.parentElement?.textContent).toContain("Renews");
  expect(claude.getByText("1%")).toBeDefined();
  expect(claude.getByText(/Fable shares Claude’s limits/).textContent).toContain("16%");
});
test("marks both exhausted shared periods as hard stops before disclosure", () => {
  const claude = showClaude(0, 0);
  expect(claude.getByText("Claude is out of quota")).toBeDefined();
  const short = claude.getByText(/Shared 5-hour limit empty/);
  expect(short.closest("details")).toBe(screen.getByText(/Limits, renewals/).closest("details"));
  expect(screen.getByRole("region", { name: "Work outlook" }).textContent).toContain(
    short.textContent?.match(/[0-9]+%/)?.[0]
  );
  expect(short.textContent).toContain("Renews");
  expect(short.classList.contains("text-warn-red")).toBe(true);
});

test("keeps provider order while loading, aging and exhausting Codex", () => {
  const client = createTestQueryClient();
  const view = (left: number, time: number) => {
    const rows = [
      {
        scope: "none",
        label: "Codex weekly",
        durationMinutes: 10080,
        observedAt: NOW,
        expiresAt: NOW + 90000,
        resetAt: NOW + 86400000,
        review: null,
        run: null,
        left,
      },
    ];
    return (
      <QueryClientProvider client={client}>
        <ConductorAllowance
          snapshots={[{ source: "Codex", rows }]}
          nowMs={time}
          claudeLoading={true}
          codexLoading={false}
        />
      </QueryClientProvider>
    );
  };
  const page = render(view(70, NOW));
  const order = () =>
    screen
      .getAllByRole("group", { name: /^(Claude|Codex)$/ })
      .map((el) => el.getAttribute("aria-label"));
  expect(order()).toEqual(["Claude", "Codex"]);
  page.rerender(view(0, NOW));
  expect(order()).toEqual(["Claude", "Codex"]);
  page.rerender(view(70, NOW + 120000));
  expect(order()).toEqual(["Claude", "Codex"]);
});
test("a full Antigravity window can have a known balance without a renewal time", async () => {
  const load = async () => ({
    observedAt: NOW,
    groups: [
      {
        models: "Claude and GPT" as const,
        availability: "unknown" as const,
        weekly: { remainingFraction: 1, resetsAt: null },
        fiveHour: { remainingFraction: 1, resetsAt: null },
        expired: [],
      },
    ],
  });
  render(
    <QueryClientProvider client={createTestQueryClient()}>
      <ConductorAllowance
        snapshots={[]}
        nowMs={NOW}
        claudeLoading={false}
        codexLoading={false}
        load={load}
      />
    </QueryClientProvider>
  );
  const group = within(await screen.findByRole("group", { name: "Other models" }));
  expect(group.getByText("100%")).toBeDefined();
  expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("No confirmed spare capacity");
  expect(screen.getByRole("region", { name: "Work outlook" }).textContent).toContain(
    "4 unconfirmed"
  );
  expect(group.getAllByText(/Full · no renewal time reported/).length).toBeGreaterThan(0);
  expect(screen.queryByText(/GPT/)).toBeNull();
});

test("puts a work outlook before fixed provider groups without adding unlike pools", () => {
  showClaude(1, 75);
  const outlook = screen.getByRole("region", { name: "Work outlook" });
  expect(within(outlook).getByText(/Codex has room/)).toBeDefined();
  expect(outlook.textContent).toContain("81%");
  expect(outlook.textContent).not.toContain("16%");
  // The work outlook names the scarce window, while the other limit stays available.
  expect(within(outlook).getByRole("row", { name: "Claude" }).textContent).toContain(
    "Weekly limit nearly reached"
  );
  expect(outlook.textContent).toContain("Claude");
  expect(outlook.textContent).toContain("5 hours");
  expect(outlook.textContent).toContain("Weekly");
  expect(
    outlook.compareDocumentPosition(screen.getByRole("group", { name: "Claude" })) &
      Node.DOCUMENT_POSITION_FOLLOWING
  ).toBeTruthy();
});
test("retains the constrained last weekly ceiling with its age, never past renewal", () => {
  const claude = showClaude(1, 75, 120000);
  expect(claude.getByText(/Last usable Fable ceiling/).textContent).toContain("2%");
  expect(screen.queryByText(/Work can continue/)).toBeNull();
});

test("retains a dated Antigravity observation on transport failure, but clears it on denial", async () => {
  startFakeClock();
  let fail = false;
  const load = async () => {
    if (fail) throw new TypeError("Failed to fetch");
    return {
      observedAt: NOW,
      groups: [
        {
          models: "Gemini" as const,
          availability: "headroom" as const,
          weekly: { remainingFraction: 0.72, resetsAt: null },
          fiveHour: { remainingFraction: 0.87, resetsAt: null },
          expired: [],
        },
      ],
    };
  };
  const client = createTestQueryClient();
  const view = render(
    <QueryClientProvider client={client}>
      <ConductorAllowance
        snapshots={[]}
        nowMs={NOW}
        claudeLoading={false}
        codexLoading={false}
        load={load}
        refreshMs={30000}
      />
    </QueryClientProvider>
  );
  await passTime(1);
  const outlook = screen.getByRole("region", { name: "Work outlook" });
  await waitFor(() => expect(outlook.textContent).toContain("72%"));
  fail = true;
  await passTime(30000);
  await waitFor(() => expect(outlook.textContent).toContain("Last 72%"));
  let denied = true;
  view.rerender(
    <QueryClientProvider client={client}>
      <ConductorAllowance
        snapshots={[]}
        nowMs={NOW}
        claudeLoading={false}
        codexLoading={false}
        load={async () => {
          if (!denied) throw new TypeError("offline");
          throw new Error("denied");
        }}
      />
    </QueryClientProvider>
  );
  await client.invalidateQueries();
  await passTime(1);
  await waitFor(() => expect(outlook.textContent).not.toContain("72%"));
  denied = false;
  await client.invalidateQueries();
  await passTime(10);
  expect(outlook.textContent).not.toContain("72%");
});

test("a passed renewal retires the dated Fable ceiling", () => {
  const claude = showClaude(1, 75, 120000, 0.5, NOW - 1);
  expect(claude.queryByText(/Last usable Fable ceiling/)).toBeNull();
  expect(screen.queryByText(/Claude was nearly out/)).toBeNull();
  expect(screen.getByRole("region", { name: "Work outlook" }).textContent).toContain(
    "Renewal passed"
  );
});

test("returning to the visible page within the interval retries a denied Antigravity read", async () => {
  startFakeClock();
  const original = Object.getOwnPropertyDescriptor(document, "hidden");
  const visibility = (hidden: boolean) => {
    Object.defineProperty(document, "hidden", { configurable: true, value: hidden });
    fireEvent(document, new Event("visibilitychange"));
  };
  let calls = 0;
  const load = async () => {
    if (++calls === 1) throw new Error("denied");
    return {
      observedAt: NOW,
      groups: [
        {
          models: "Gemini" as const,
          availability: "headroom" as const,
          weekly: { remainingFraction: 0.72, resetsAt: null },
          fiveHour: { remainingFraction: 0.87, resetsAt: null },
          expired: [],
        },
      ],
    };
  };
  try {
    render(
      <QueryClientProvider client={createTestQueryClient()}>
        <ConductorAllowance
          snapshots={[]}
          nowMs={NOW}
          claudeLoading={false}
          codexLoading={false}
          load={load}
          refreshMs={30000}
        />
      </QueryClientProvider>
    );
    await screen.findByText("Limits unavailable");
    visibility(true);
    await passTime(1);
    visibility(false);
    await passTime(1);
    expect(calls).toBe(2);
    await screen.findByRole("group", { name: "Gemini" });
  } finally {
    if (original) Object.defineProperty(document, "hidden", original);
    else Reflect.deleteProperty(document, "hidden");
  }
});

test("Strict Mode starts one Antigravity read and leaving the page aborts it", async () => {
  const signals: AbortSignal[] = [];
  const view = render(
    <StrictMode>
      <QueryClientProvider client={createTestQueryClient()}>
        <ConductorAllowance
          snapshots={[]}
          nowMs={NOW}
          claudeLoading={false}
          codexLoading={false}
          load={(signal) =>
            new Promise<never>((_, reject) => {
              signals.push(signal);
              signal.addEventListener("abort", () => reject(signal.reason), { once: true });
            })
          }
        />
      </QueryClientProvider>
    </StrictMode>
  );
  await waitFor(() => expect(signals).toHaveLength(1));
  expect(signals[0]?.aborted).toBe(false);
  view.unmount();
  expect(signals[0]?.aborted).toBe(true);
  expect(signals).toHaveLength(1);
});

test("a still-binding Claude exhaustion with a later positive counter never offers Fable", () => {
  const row = {
    durationMinutes: 10080,
    observedAt: NOW,
    expiresAt: NOW + 90000,
    resetAt: NOW + 86400000,
    run: null,
    review: null,
  };
  const rows = [
    { ...row, scope: "all", label: "All models weekly", left: 34 },
    { ...row, scope: "model:fable", label: "Fable weekly", share: 0.5, left: 16 },
  ];
  render(
    <QueryClientProvider client={createTestQueryClient()}>
      <ConductorAllowance
        snapshots={[{ source: "Claude", rows }]}
        nowMs={NOW}
        claudeLoading={false}
        codexLoading={false}
        timings={{
          claude: {
            route: "claude",
            assessedAt: NOW,
            windows: [
              {
                durationMinutes: row.durationMinutes,
                observedAt: NOW,
                resetAt: row.resetAt,
                kind: "used-up",
                runsOutAt: null,
              },
            ],
          },
        }}
      />
    </QueryClientProvider>
  );
  const overview = screen.getByRole("region", { name: "Work outlook" });
  const details = screen.getByRole("group", { name: "Claude" });
  // A confirmed stop now names the binding week on the matching row.
  expect(within(overview).getByRole("row", { name: "Claude" }).textContent).toContain(
    "Weekly limit reached"
  );
  expect(overview.textContent).not.toContain("Claude has quota");
  expect(overview.textContent).toContain("34%");
  expect(details.textContent).toContain("Claude is out of quota");
  expect(details.textContent).toContain("34%");
  expect(details.textContent).toContain("Fable weekly (raw cap)");
  expect(screen.queryAllByText(/Fable shares Claude’s limits/)).toHaveLength(0);
});

// The two limits describe the same work. A row contributes only up to the first
// exhaustion or renewal, and a second group cannot borrow the first one's history.
const hour = 3600000;
const at = (h: number) => NOW + h * hour;
const quota = (fraction: number, end: number) => ({
  remainingFraction: fraction,
  resetsAt: new Date(at(end)).toISOString(),
});
const geminiWeek = {
  durationMinutes: 10080,
  resetAt: at(80),
  remainingFraction: 0.25,
  kind: "runs-out",
  runsOutAt: at(5),
  from: at(-1),
  pointsPerHour: 5,
};
const geminiShort = {
  durationMinutes: 300,
  resetAt: at(3),
  remainingFraction: 0.2,
  kind: "runs-out",
  runsOutAt: at(1),
  from: at(-1),
  pointsPerHour: 20,
};
const measured = { observedAt: NOW, models: "Gemini" as const, windows: [geminiShort, geminiWeek] };
function groupReply(timing: unknown) {
  return {
    observedAt: NOW,
    groups: [
      {
        models: "Gemini" as const,
        weekly: quota(0.25, 80),
        fiveHour: quota(0.2, 3),
        availability: "headroom" as const,
        expired: [],
        timing,
      },
      {
        models: "Claude and GPT" as const,
        weekly: quota(0.16, 45),
        fiveHour: quota(0.4, 4),
        availability: "headroom" as const,
        expired: [],
        timing: {
          observedAt: NOW,
          models: "Claude and GPT",
          windows: [
            {
              ...geminiWeek,
              remainingFraction: 0.16,
              resetAt: at(45),
              pointsPerHour: 8,
              runsOutAt: at(2),
            },
            {
              ...geminiShort,
              remainingFraction: 0.4,
              resetAt: at(4),
              pointsPerHour: 5,
              kind: "on-pace",
              runsOutAt: null,
            },
          ],
        },
      },
    ],
  };
}
const capacity = () => within(screen.getByRole("figure", { name: "Capacity across providers" }));
function groupsPage(timing: unknown) {
  const client = createTestQueryClient();
  const view = (clock: number) => (
    <QueryClientProvider client={client}>
      <ConductorAllowance
        snapshots={[]}
        nowMs={clock}
        claudeLoading={false}
        codexLoading={false}
        load={async () => groupReply(timing)}
      />
    </QueryClientProvider>
  );
  const { rerender, unmount } = render(view(NOW));
  return { unmount, later: () => rerender(view(at(2))) };
}

test("Antigravity contributes its two independent pace intervals until the earlier limit", async () => {
  const { later } = groupsPage(measured);
  await capacity().findByText("1h together");
  // The first change is specific to the short limit and keeps the week separate.
  const first = capacity().getByText(/Gemini reaches its 5-hour limit/);
  expect(first.querySelector("time")?.dateTime).toBe(new Date(at(1)).toISOString());
  expect(capacity().getByText("Other models can continue for 1h more.")).toBeDefined();
  const gemini = capacity().getByRole("row", { name: /Gemini/ });
  expect(gemini.textContent).toContain("5h limit runs out");
  expect(gemini.textContent).toContain("20 pts/h");
  expect(capacity().getByRole("row", { name: /Other models/ }).textContent).toContain(
    "Week runs out"
  );
  later();
  expect(capacity().queryByText("1h together")).toBeNull();
  expect(gemini.textContent).not.toContain("20 pts/h");
});
test("bad or missing group evidence keeps the balance and the other group's duration", async () => {
  for (const bad of [
    undefined,
    { ...measured, models: "Claude and GPT" },
    { ...measured, observedAt: NOW - 5000 },
    { ...measured, windows: [geminiWeek] },
    { ...measured, windows: [geminiWeek, geminiWeek] },
    ...[
      { kind: "unknown", reason: "no-use", pointsPerHour: null, from: null, runsOutAt: null },
      { resetAt: at(2) },
      { remainingFraction: 0.9 },
      { from: at(-0.25) },
      { from: at(-1.1) },
      { runsOutAt: NOW },
      { runsOutAt: at(4) },
      { pointsPerHour: 0 },
      { pointsPerHour: -1 },
    ].map((patch) => ({ ...measured, windows: [geminiWeek, { ...geminiShort, ...patch }] })),
  ]) {
    const { unmount } = groupsPage(bad);
    await capacity().findByRole("meter", { name: /Gemini · Weekly/ });
    expect(capacity().getByText("2h on Other models")).toBeDefined();
    expect(capacity().queryByText(/1h together/)).toBeNull();
    unmount();
  }
});
