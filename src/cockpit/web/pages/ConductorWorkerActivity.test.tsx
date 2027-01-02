import { afterAll, afterEach, expect, test } from "bun:test";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { createTestQueryClient } from "../test-utils/query-client";
import { fetchClaudeReading } from "../lib/conductor-claude";
import { ConductorPage } from "./ConductorPage";

afterEach(cleanup);
// Allow unmount's asynchronous query notifications to finish before the leak check.
// The immediate transport also leaves its one millisecond abort timer pending.
afterAll(() => Bun.sleep(2));

const minute = 60_000;
const now = Date.UTC(2026, 5, 3, 12, 8);
const observedAt = now - 7 * minute;
const resetAt = now + 72 * 60 * minute;
const start = resetAt - 10080 * minute;
const lastInferenceAt = now - 2 * minute;
const activity = { lastInferenceAt, resetAt };
const workerText = /last worker response/i;
const meter = { name: "Claude · Weekly" };

function answer(usedPercent: number, workerActivity: unknown, renewal = resetAt) {
  const shared = {
    allowance: { limitId: "claude", scope: "all", durationMinutes: 10080 },
    observedAt,
    expiresAt: observedAt + 90000,
    resetAt: renewal,
    freshness: "stale",
    availability: "answered",
    applicability: "applies",
    reported: true,
    headroomPercent: 100 - usedPercent,
    usedPercent,
    demandPercentPoints: null,
    gaps: ["stale-evidence"],
  };
  return {
    status: "ok",
    reading: {
      kind: "assessment",
      provider: "anthropic",
      assessedAt: now,
      collection: { status: "collected" },
      observations: [
        shared,
        { ...shared, allowance: { ...shared.allowance, scope: "model:fable" }, share: 0.5 },
      ],
      workerActivity,
    },
  };
}

function show(initial: unknown) {
  const client = createTestQueryClient();
  let body = initial;
  const load = async () =>
    fetchClaudeReading((async () => Response.json(body)) as unknown as typeof fetch, undefined, 1);
  const view = (time: number, enabled = true) => (
    <MemoryRouter initialEntries={["/conductor?view=details"]}>
      <QueryClientProvider client={client}>
        <ConductorPage
          loadClaude={enabled ? load : null}
          loadCodex={null}
          loadPlan={null}
          loadAntigravity={null}
          loadGrok={null}
          now={() => time}
        />
      </QueryClientProvider>
    </MemoryRouter>
  );
  const { rerender } = render(view(now));
  return {
    disable: () => rerender(view(now, false)),
    shift(time: number) {
      rerender(view(time));
      document.dispatchEvent(new Event("visibilitychange"));
    },
    async refresh(next: unknown, time = now) {
      body = next;
      rerender(view(time));
      await client.refetchQueries({ queryKey: ["conductor", "Claude"], exact: true });
    },
  };
}

test.each([
  [0, "100%"],
  [0.005, ">99.99%"],
  [0.3, "99.7%"],
  [1, "99%"],
  [100, "0%"],
] as const)("date both observations in the Claude row with %s%% used", async (used, label) => {
  show(answer(used, activity));
  const bar = await screen.findByRole("meter", meter);
  expect(bar.getAttribute("aria-valuenow")).toBe(String(100 - used));
  const row = screen.getByRole("row", { name: "Claude" });
  expect(bar.getAttribute("aria-valuetext")).toBe("Last reading, " + label + " left");
  expect(within(row).getByText(label)).toBeDefined();
  const line = within(row).getByText(workerText);
  expect(line.closest("details")).toBeNull();
  expect(screen.getAllByText(workerText)).toHaveLength(1);
  expect(row.textContent).toMatch(/week read/i);
  const dates = [...row.querySelectorAll("time")].map((t) => t.dateTime);
  expect(dates).toContain(new Date(observedAt).toISOString());
  expect(dates).toContain(new Date(lastInferenceAt).toISOString());
  expect(row.textContent).not.toMatch(/workers? (running|active)|no workers?/i);
});

test.each([
  ["absent", undefined],
  ["missing renewal", { lastInferenceAt }],
  ["wrong renewal", { lastInferenceAt, resetAt: resetAt + 1 }],
  ["earlier week", { lastInferenceAt: start - 1, resetAt }],
  ["future", { lastInferenceAt: now + 1, resetAt }],
] as const)("omit %s evidence without changing the weekly bar", async (_, candidate) => {
  show(answer(0.3, candidate));
  expect((await screen.findByRole("meter", meter)).getAttribute("aria-valuenow")).toBe("99.7");
  expect(screen.queryByText(workerText)).toBeNull();
});

test("a model ceiling alone cannot establish the shared week", async () => {
  const onlyFable = answer(0, activity);
  onlyFable.reading.observations = onlyFable.reading.observations.slice(1);
  show(onlyFable);
  await screen.findByText(/Claude: last observed/i);
  expect(screen.queryByText(workerText)).toBeNull();
});

test("a later response replaces the last one without moving the row", async () => {
  const { refresh } = show(answer(0, activity));
  const bar = await screen.findByRole("meter", meter);
  const first = screen.getByText(workerText);
  const next = { resetAt, lastInferenceAt: now };
  await refresh(answer(0.3, next));
  await waitFor(() => expect(bar.getAttribute("aria-valuenow")).toBe("99.7"));
  expect(screen.getByRole("meter", meter)).toBe(bar);
  expect(screen.getByText(workerText)).toBe(first);
  const row = screen.getByRole("row", { name: "Claude" });
  const dates = [...row.querySelectorAll("time")].map((t) => t.dateTime);
  expect(dates).not.toContain(new Date(lastInferenceAt).toISOString());
  expect(dates).toContain(new Date(now).toISOString());
});

test.each([
  ["transport failure", { status: "unavailable", reason: "unavailable" }],
  ["loss of access", { status: "unavailable", reason: "not-signed-in" }],
  ["account with no proof", answer(0, undefined)],
  ["other week", answer(0, activity, resetAt + 1)],
] as const)("drop prior activity on %s", async (_, replacement) => {
  const { refresh } = show(answer(0, activity));
  await screen.findByRole("meter", meter);
  expect(screen.getByText(workerText)).toBeDefined();
  await refresh(replacement);
  await waitFor(() => expect(screen.queryByText(workerText)).toBeNull());
});

test("a disabled reader cannot retain worker activity", async () => {
  const { disable } = show(answer(0, activity));
  await screen.findByRole("meter", meter);
  expect(screen.getByText(workerText)).toBeDefined();
  disable();
  expect(screen.queryByText(workerText)).toBeNull();
});

test("a worker record cannot reappear after the clock catches up to an invalid time", async () => {
  const entry = answer(0, { resetAt, lastInferenceAt: now + minute });
  const { shift } = show(entry);
  await screen.findByRole("meter", meter);
  expect(screen.queryByText(workerText)).toBeNull();
  shift(now + 2 * minute);
  expect(screen.queryByText(workerText)).toBeNull();
});

test("the observation interval includes the start and excludes the next renewal", async () => {
  const { shift } = show(answer(0, { resetAt, lastInferenceAt: start }));
  await screen.findByRole("meter", meter);
  expect(screen.getByText(workerText)).toBeDefined();
  shift(resetAt);
  await waitFor(() => expect(screen.queryByText(workerText)).toBeNull());
});

test("worker evidence leaves an independent stopped check and provider notice in view", async () => {
  show({
    ...answer(0.3, activity),
    automaticChecks: "stopped",
    notice: { kind: "wording", text: "Sample holiday usage" },
  });
  await screen.findByRole("meter", meter);
  const direct = within(screen.getByRole("row", { name: "Claude" }));
  expect(direct.getByText("Automatic Claude checks have stopped.")).toBeDefined();
  expect(direct.getByText(/Sample holiday usage/)).toBeDefined();
  expect(direct.getAllByText(workerText)).toHaveLength(1);
});

test("a missing shared reading cannot keep a worker timestamp", async () => {
  const { refresh } = show(answer(0.3, activity));
  await screen.findByRole("meter", meter);
  expect(screen.getByText(workerText)).toBeDefined();
  const changed = answer(0.3, activity);
  const shared = changed.reading.observations.find((row) => row.allowance.scope === "all");
  if (!shared) throw new Error("Missing weekly fixture");
  shared.reported = false;
  await refresh(changed);
  await waitFor(() => expect(screen.queryByText(workerText)).toBeNull());
});
