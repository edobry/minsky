import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider, focusManager } from "@tanstack/react-query";
import type { ComponentProps, ReactElement } from "react";
import { ConductorPage as Page } from "./ConductorPage";
import type { ClaudeFetch } from "../lib/conductor-claude";
import { passTime, startFakeClock, stopFakeClock } from "../test-utils/fake-clock";

// Isolate the local Codex integration unless a test provides its own source. These tests are
// about the calculators, so the plan view above them is left out; it has its own tests.
function ConductorPage(props: ComponentProps<typeof Page>) {
  return <Page loadAntigravity={null} loadCodex={null} loadPlan={null} {...props} />;
}

function renderPage(page: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>{page}</QueryClientProvider>);
}

afterEach(() => {
  cleanup();
  stopFakeClock();
  focusManager.setFocused(undefined);
});

test("tries a smaller workload without sacrificing the final review", () => {
  renderPage(<ConductorPage loadClaude={null} />);
  expect(screen.getByRole("status").textContent).toContain("8 points short");
  fireEvent.click(screen.getByRole("button", { name: "2 research runs" }));
  expect(screen.getByRole("status").textContent).toContain("2 runs fit");
  fireEvent.change(screen.getByLabelText("Fable weekly per run"), { target: { value: "" } });
  expect(screen.getByRole("status").textContent).toContain("estimate");
});

test("compares a hypothetical reset without changing the current plan", () => {
  renderPage(<ConductorPage loadClaude={null} />);
  fireEvent.click(screen.getByRole("checkbox", { name: /Compare/ }));
  expect(screen.getByText(/6 runs would fit/)).toBeDefined();
  expect(screen.getByRole("status").textContent).toContain("8 points short");
});

test("keeps final review visible when the optional work estimate is missing", () => {
  renderPage(<ConductorPage loadClaude={null} />);
  fireEvent.change(screen.getByLabelText("Fable weekly per run"), { target: { value: "" } });
  expect(screen.getByText(/9.33 pts per run/)).toBeDefined();
  fireEvent.change(screen.getByLabelText("Fable weekly final review"), { target: { value: "45" } });
  fireEvent.click(screen.getByRole("button", { name: "0 research runs" }));
  expect(screen.getByRole("status").textContent).toContain("Final review alone exceeds capacity");
});

test("keeps advising on an aging reading and states what it is based on", async () => {
  const origin = Date.parse("2026-12-18T16:00:00Z");
  let time = origin;
  const assessment = JSON.stringify({
    kind: "assessment",
    provider: "openai",
    assessedAt: origin,
    collection: { status: "collected" },
    observations: [
      {
        allowance: { limitId: "codex", scope: "none", durationMinutes: 10080 },
        observedAt: origin,
        expiresAt: origin + 90000,
        resetAt: null,
        availability: "answered",
        freshness: "fresh",
        applicability: "applies",
        reported: true,
        headroomPercent: 48,
        usedPercent: 52,
        demandPercentPoints: 10,
        gaps: [],
      },
    ],
  });
  renderPage(<ConductorPage loadClaude={null} now={() => time} />);
  fireEvent.click(screen.getByRole("button", { name: "Open assessment" }));
  fireEvent.change(screen.getByLabelText("Local assessment"), {
    target: { files: [new File([assessment], "local.json")] },
  });
  const input = await screen.findByLabelText("Codex weekly final review");
  fireEvent.change(input, { target: { value: "20" } });
  expect(screen.getByRole("status").textContent).toContain("2 runs fit");
  expect(screen.getByRole("status").textContent).not.toContain("Based on your balance");
  time += 141_000;
  fireEvent(document, new Event("visibilitychange"));
  expect(screen.getByRole("status").textContent).toContain("2 runs fit");
  expect(screen.getByRole("status").textContent).toMatch(BASIS);
  const summary = screen.getByRole("region", { name: "Subscription capacity" });
  expect(within(summary).getByText("48% last seen")).toBeDefined();
  expect(screen.getByText("Research runs")).toBeDefined();
  expect((input as HTMLInputElement).value).toBe("20");
});

test("compares renewal schedules across imports and never treats a missing session window as free", async () => {
  const time = Date.parse("2026-12-20T09:00:00Z");
  renderPage(<ConductorPage loadClaude={null} now={() => time} />);
  for (const provider of ["openai", "anthropic"]) {
    const codex = provider === "openai";
    const assessment = JSON.stringify({
      kind: "assessment",
      provider,
      assessedAt: time,
      collection: { status: "collected" },
      observations: [
        {
          allowance: {
            limitId: codex ? "codex" : "claude",
            scope: codex ? "none" : "all",
            durationMinutes: codex ? 10080 : 300,
          },
          observedAt: time,
          expiresAt: time + 90000,
          resetAt: time + (codex ? 14400000 : 3600000),
          availability: "answered",
          freshness: "fresh",
          applicability: "applies",
          reported: true,
          headroomPercent: 12,
          usedPercent: 88,
          demandPercentPoints: null,
          gaps: ["missing-demand"],
        },
      ],
    });
    fireEvent.click(screen.getByRole("button", { name: "Open assessment" }));
    fireEvent.change(screen.getByLabelText("Local assessment"), {
      target: { files: [new File([assessment], "sample.json")] },
    });
    await screen.findByLabelText(codex ? "Codex weekly per run" : "All models · 5h per run");
  }
  expect(screen.getByText(/Codex did not report a five-hour/)).toBeDefined();
  expect(screen.getByText("6 pts/h")).toBeDefined();
  expect(screen.getByText("12 pts/h")).toBeDefined();
  fireEvent.click(screen.getByRole("button", { name: "30 min" }));
  expect(screen.getAllByText("24 pts/h")).toHaveLength(2);
  fireEvent.click(screen.getByRole("button", { name: "Plan with Codex" }));
  expect(screen.getByLabelText("Codex weekly per run")).toBeDefined();
});

test("never promises no-cost runs when the cost is entered as zero", () => {
  renderPage(<ConductorPage loadClaude={null} />);
  fireEvent.change(screen.getByLabelText("Fable weekly per run"), { target: { value: "0" } });
  fireEvent.click(screen.getByRole("button", { name: "6 research runs" }));
  expect(screen.getByRole("status").textContent).toContain("positive");
});

test("distinguishes upcoming renewals from weekly constraints and optional thresholds", () => {
  renderPage(<ConductorPage loadClaude={null} />);
  expect(screen.getByText(/weekly allowances remain/i)).toBeDefined();
  const summary = screen.getByText("How fast would I have to spend to run out?");
  const details = summary.closest("details");
  expect(details?.open).toBe(false);
  fireEvent.click(summary);
  expect(details?.open).toBe(true);
  expect(screen.getByText(/thresholds, not measured usage/i)).toBeDefined();
  fireEvent.click(screen.getByRole("button", { name: "30 min" }));
  expect(screen.getByText(/Nothing is scheduled to renew in the next 30 min/)).toBeDefined();
});

test("shows the tradeoff before any calculator and treats reset availability as an assumption", () => {
  renderPage(<ConductorPage loadClaude={null} />);
  expect(screen.getByText("If a reset is available")).toBeDefined();
  expect(screen.getByText(/10 more shared points/)).toBeDefined();
  fireEvent.click(screen.getByRole("button", { name: "Expires first" }));
  expect(screen.getByText(/would expire before the work ends/)).toBeDefined();
  fireEvent.click(screen.getByRole("button", { name: "Available later" }));
  fireEvent.change(screen.getByLabelText("Additional Fable points"), { target: { value: "55" } });
  expect(screen.getByText(/exceeds the current weekly balance/)).toBeDefined();
  expect(screen.getByText("Research runs").closest("details")?.open).toBe(false);
});

test("pasting an assessment replaces the demo with that client's terms and discards raw text", async () => {
  const at = Date.parse("2026-12-20T12:00:00Z");
  renderPage(<ConductorPage loadClaude={null} now={() => at} />);
  const input = screen.getByLabelText("Paste local reading");
  const reading = JSON.stringify({
    kind: "assessment",
    provider: "anthropic",
    assessedAt: at,
    collection: { status: "collected" },
    explanation: "never display this text",
    observations: ["all", "model:fable"].map((scope, i) => ({
      allowance: { limitId: "claude", scope, durationMinutes: 10080 },
      share: i ? 0.25 : null,
      observedAt: at,
      expiresAt: at + 90000,
      resetAt: at + 86400000,
      freshness: "fresh",
      availability: "answered",
      applicability: "applies",
      reported: true,
      headroomPercent: i ? 80 : 60,
      usedPercent: i ? 20 : 40,
      demandPercentPoints: null,
      gaps: ["missing-demand"],
    })),
  });
  fireEvent.paste(input, { clipboardData: { getData: () => reading } });
  expect(await screen.findByText(/Fable accounts for about 5 of the 40/)).toBeDefined();
  expect(screen.queryByText("Example only")).toBeNull();
  expect(screen.queryByText(/never display/)).toBeNull();
  expect(screen.getByText(/Claude did not report a five-hour/)).toBeDefined();
});

test("leads with the shared constraint if it leaves less room than the Fable allowance", async () => {
  const at = Date.parse("2026-12-20T10:00:00Z");
  renderPage(<ConductorPage loadClaude={null} now={() => at} />);
  const reading = JSON.stringify({
    kind: "assessment",
    provider: "anthropic",
    assessedAt: at,
    collection: { status: "collected" },
    observations: ["all", "model:fable"].map((scope, i) => ({
      allowance: { limitId: "claude", scope, durationMinutes: 10080 },
      share: i ? 0.5 : null,
      observedAt: at,
      expiresAt: at + 90000,
      resetAt: at + 86400000,
      freshness: "fresh",
      availability: "answered",
      applicability: "applies",
      reported: true,
      headroomPercent: i ? 40 : 5,
      usedPercent: i ? 60 : 95,
      demandPercentPoints: null,
      gaps: ["missing-demand"],
    })),
  });
  fireEvent.paste(screen.getByLabelText("Paste local reading"), {
    clipboardData: { getData: () => reading },
  });
  expect(
    await screen.findByRole("heading", { name: /shared week limits Fable to 10 more points/ })
  ).toBeDefined();
});

const CLAUDE_NOW = Date.parse("2026-12-21T12:00:00Z");

function claudeText(at: number, extra: Record<string, unknown> = {}) {
  return JSON.stringify({
    kind: "assessment",
    provider: "anthropic",
    assessedAt: at,
    collection: { status: "collected" },
    ...extra,
    observations: ["all", "model:fable"].map((scope, i) => ({
      allowance: { limitId: "claude", scope, durationMinutes: 10080 },
      share: i ? 0.25 : null,
      observedAt: at,
      expiresAt: at + 90000,
      resetAt: at + 86400000,
      freshness: "fresh",
      availability: "answered",
      applicability: "applies",
      reported: true,
      headroomPercent: i ? 80 : 60,
      usedPercent: i ? 20 : 40,
      demandPercentPoints: null,
      gaps: ["missing-demand"],
    })),
  });
}

const CODEX_TEXT = JSON.stringify({
  kind: "assessment",
  provider: "openai",
  assessedAt: CLAUDE_NOW,
  collection: { status: "collected" },
  observations: [
    {
      allowance: { limitId: "codex", scope: "none", durationMinutes: 10080 },
      observedAt: CLAUDE_NOW,
      expiresAt: CLAUDE_NOW + 90000,
      resetAt: null,
      availability: "answered",
      freshness: "fresh",
      applicability: "applies",
      reported: true,
      headroomPercent: 48,
      usedPercent: 52,
      demandPercentPoints: null,
      gaps: [],
    },
  ],
});

const usable = (at: number) => async (): Promise<ClaudeFetch> => ({
  status: "ok",
  text: claudeText(at),
});

test("loads the Claude limits on open without any paste and hides the example", async () => {
  renderPage(<ConductorPage loadClaude={usable(CLAUDE_NOW)} now={() => CLAUDE_NOW} />);
  expect(await screen.findByText(/Fable accounts for about 5 of the 40/)).toBeDefined();
  expect(screen.queryByText("Example only")).toBeNull();
  expect(screen.getByText(/Claude: last observed/)).toBeDefined();
});

test("shows no example while the reading is loading", async () => {
  renderPage(<ConductorPage loadClaude={() => new Promise<ClaudeFetch>(() => {})} />);
  expect(screen.getByText("Reading your Claude limits…")).toBeDefined();
  expect(screen.queryByText("Example only")).toBeNull();
});

test.each([
  ["not-signed-in", /isn’t signed in/],
  ["no-reading", /hasn’t recorded a usage reading/],
  ["denied", /isn’t verified as the owner/],
] as const)("falls back to the example and says why (%s)", async (reason, copy) => {
  renderPage(<ConductorPage loadClaude={async () => ({ status: "unavailable", reason })} />);
  expect(await screen.findByText("Example only")).toBeDefined();
  expect(screen.getByText(copy)).toBeDefined();
});

test("a failed request says why instead of staying on loading", async () => {
  renderPage(
    <ConductorPage
      loadClaude={async () => {
        throw new Error("boom");
      }}
    />
  );
  expect(await screen.findByText("Example only")).toBeDefined();
  expect(screen.getByText(/unavailable right now/)).toBeDefined();
});

test("an unreadable automatic reading is reported as unavailable, never shown", async () => {
  renderPage(<ConductorPage loadClaude={async () => ({ status: "ok", text: "{}" })} />);
  expect(await screen.findByText("Example only")).toBeDefined();
  expect(screen.getByText(/unavailable right now/)).toBeDefined();
});

// Age is a stated condition of an answer, never a reason to withhold it.
const BASIS = /Based on your balance at \d{1,2}:\d{2}.*?, \d+ (s|min|h) /;
const AGED_COMPARISON = /Fable accounted for about 5 of the 40/;

test("an aging reading keeps every comparison and dates it", async () => {
  let time = CLAUDE_NOW;
  renderPage(<ConductorPage loadClaude={usable(CLAUDE_NOW)} now={() => time} />);
  await screen.findByText(/Claude: last observed/);
  expect(screen.getByText(FRESH_COMPARISON)).toBeDefined();
  expect(screen.queryByText(BASIS)).toBeNull();
  time += 141_000;
  fireEvent(document, new Event("visibilitychange"));
  expect(await screen.findByText(AGED_COMPARISON)).toBeDefined();
  expect(screen.queryByText(FRESH_COMPARISON)).toBeNull();
  for (const name of ["Subscription capacity", "Renewal comparison", "Fable reset comparison"]) {
    expect(screen.getByRole("region", { name, hidden: true }).textContent).toMatch(BASIS);
  }
  // One dated line per surface, not a warning on every row.
  expect(screen.queryByText("Last observed")).toBeNull();
  expect(screen.queryByText(/90 seconds|comparisons resume/)).toBeNull();
});

test("a Codex import leaves the loaded Claude rows alone and works when Claude is unavailable", async () => {
  const at = CLAUDE_NOW;
  renderPage(<ConductorPage loadClaude={usable(at)} now={() => at} />);
  await screen.findByText(/Claude: last observed/);
  fireEvent.paste(screen.getByLabelText("Paste local reading"), {
    clipboardData: { getData: () => CODEX_TEXT },
  });
  expect(await screen.findByText(/Codex: last observed/)).toBeDefined();
  expect(screen.getByText(/Claude: last observed/)).toBeDefined();
});

test("Codex import still works and Claude's reason stays visible when Claude is unavailable", async () => {
  const at = CLAUDE_NOW;
  renderPage(
    <ConductorPage
      loadClaude={async () => ({ status: "unavailable", reason: "not-signed-in" })}
      now={() => at}
    />
  );
  await screen.findByText("Example only");
  fireEvent.paste(screen.getByLabelText("Paste local reading"), {
    clipboardData: { getData: () => CODEX_TEXT },
  });
  expect(await screen.findByText(/Codex: last observed/)).toBeDefined();
  expect(screen.queryByText("Example only")).toBeNull();
  expect(screen.getByText(/isn’t signed in/)).toBeDefined();
});

test("a late automatic response never replaces a Claude reading the user imported", async () => {
  startFakeClock();
  let release: (value: ClaudeFetch) => void = () => {};
  const late = new Promise<ClaudeFetch>((resolve) => {
    release = resolve;
  });
  renderPage(<ConductorPage loadClaude={() => late} now={() => CLAUDE_NOW} />);
  fireEvent.paste(screen.getByLabelText("Paste local reading"), {
    clipboardData: { getData: () => claudeText(CLAUDE_NOW, { explanation: "manual" }) },
  });
  await screen.findByText(/Claude: last observed/);
  release({ status: "ok", text: claudeText(CLAUDE_NOW + 1000) });
  await passTime(20);
  const stamps = screen.getAllByText(/Claude: last observed/);
  expect(stamps).toHaveLength(1);
  expect(stamps[0]?.textContent).toContain(
    new Date(CLAUDE_NOW).toLocaleString(undefined, {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      second: "2-digit",
    })
  );
});

test("offers Codex import under its own label and names the exact command", () => {
  renderPage(<ConductorPage loadClaude={null} />);
  expect(screen.getByText("Import limits from Codex")).toBeDefined();
  expect(screen.getByText("minsky observability capacity assess openai")).toBeDefined();
});

test("never commits the example between a successful load and showing the reading", async () => {
  startFakeClock();
  let sawExample = false;
  const observer = new MutationObserver(() => {
    if (document.body.textContent?.includes("Example only")) sawExample = true;
  });
  observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  renderPage(<ConductorPage loadClaude={usable(CLAUDE_NOW)} now={() => CLAUDE_NOW} />);
  await screen.findByText(/Fable accounts for about 5 of the 40/);
  await passTime(20);
  observer.disconnect();
  expect(sawExample).toBe(false);
  expect(document.body.textContent).not.toContain("Only imported readings");
});

test("clearing imports keeps the automatically loaded Claude reading", async () => {
  renderPage(<ConductorPage loadClaude={usable(CLAUDE_NOW)} now={() => CLAUDE_NOW} />);
  await screen.findByText(/Claude: last observed/);
  expect(screen.queryByRole("button", { name: "Clear imported readings" })).toBeNull();
  fireEvent.paste(screen.getByLabelText("Paste local reading"), {
    clipboardData: { getData: () => CODEX_TEXT },
  });
  await screen.findByText(/Codex: last observed/);
  fireEvent.click(screen.getByRole("button", { name: "Clear imported readings" }));
  expect(screen.queryByText(/Codex: last observed/)).toBeNull();
  expect(screen.getByText(/Claude: last observed/)).toBeDefined();
  expect(screen.queryByText("Example only")).toBeNull();
  expect(screen.queryByRole("button", { name: "Clear imported readings" })).toBeNull();
});

test("clearing a manual Claude import brings back the automatic reading, not the example", async () => {
  renderPage(<ConductorPage loadClaude={usable(CLAUDE_NOW)} now={() => CLAUDE_NOW} />);
  await screen.findByText(/Claude: last observed/);
  fireEvent.paste(screen.getByLabelText("Paste local reading"), {
    clipboardData: { getData: () => claudeText(CLAUDE_NOW) },
  });
  fireEvent.click(await screen.findByRole("button", { name: "Clear imported readings" }));
  expect(screen.getByText(/Claude: last observed/)).toBeDefined();
  expect(screen.queryByText("Example only")).toBeNull();
});

// Automatic upkeep of the visible Claude reading (mt#5632).
const AGED_SECONDS = 141;
const REFRESH_MS = 20;
const FRESH_COMPARISON = /Fable accounts for about 5 of the 40/;

function sequence(responses: ClaudeFetch[]) {
  const calls = { count: 0 };
  const load = async (): Promise<ClaudeFetch> => {
    const response = responses[Math.min(calls.count, responses.length - 1)] as ClaudeFetch;
    calls.count++;
    return response;
  };
  return { calls, load };
}

const ok = (at: number, extra: Record<string, unknown> = {}): ClaudeFetch => ({
  status: "ok",
  text: claudeText(at, extra),
});

test("an old successful reading is used for planning with its age stated", async () => {
  const aged = CLAUDE_NOW - AGED_SECONDS * 1000;
  renderPage(<ConductorPage loadClaude={async () => ok(aged)} now={() => CLAUDE_NOW} />);
  const stamp = await screen.findByText(/Claude: last observed/);
  expect(stamp.textContent).toContain("2 min ago");
  expect(screen.getByText(AGED_COMPARISON)).toBeDefined();
  expect(screen.getByRole("status").textContent).not.toContain("Fit unknown");
  expect(screen.getByRole("status").textContent).toMatch(BASIS);
  expect(screen.queryByText(/exhausted/)).toBeNull();
  expect(screen.queryByText(/Open a newer reading/)).toBeNull();
  expect(screen.queryByText(/refresh/i)).toBeNull();
});

test("picks up a newer response while open, and never treats an old one as fresh on receipt", async () => {
  startFakeClock();
  const aged = CLAUDE_NOW - AGED_SECONDS * 1000;
  const { calls, load } = sequence([ok(aged), ok(aged), ok(CLAUDE_NOW)]);
  renderPage(<ConductorPage loadClaude={load} now={() => CLAUDE_NOW} refreshMs={REFRESH_MS} />);
  await screen.findByText(/Claude: last observed/);
  await passTime(REFRESH_MS * 2.5);
  expect(calls.count).toBeGreaterThanOrEqual(2);
  expect(await screen.findByText(FRESH_COMPARISON)).toBeDefined();
});

test("re-reading the same old response never makes it look newer", async () => {
  startFakeClock();
  const aged = CLAUDE_NOW - AGED_SECONDS * 1000;
  const { calls, load } = sequence([ok(aged)]);
  renderPage(<ConductorPage loadClaude={load} now={() => CLAUDE_NOW} refreshMs={REFRESH_MS} />);
  await screen.findByText(/Claude: last observed/);
  await passTime(REFRESH_MS * 5);
  expect(calls.count).toBeGreaterThanOrEqual(3);
  expect(screen.queryByText(FRESH_COMPARISON)).toBeNull();
  expect(screen.getByRole("status").textContent).toContain("2 min ago");
});

test("the 90 second line changes only the wording, from 89 seconds on", async () => {
  let time = CLAUDE_NOW + 89_000;
  renderPage(<ConductorPage loadClaude={async () => ok(CLAUDE_NOW)} now={() => time} />);
  expect(await screen.findByText(FRESH_COMPARISON)).toBeDefined();
  time = CLAUDE_NOW + 91_000;
  fireEvent(document, new Event("visibilitychange"));
  expect(await screen.findByText(AGED_COMPARISON, {}, { timeout: 3000 })).toBeDefined();
});

test("a failed re-read keeps the last observed balances with a failure note", async () => {
  startFakeClock();
  const { load } = sequence([ok(CLAUDE_NOW), { status: "unavailable", reason: "network" }]);
  renderPage(<ConductorPage loadClaude={load} now={() => CLAUDE_NOW} refreshMs={REFRESH_MS} />);
  await screen.findByText(/Claude: last observed/);
  expect(await screen.findByText(/couldn’t be requested/)).toBeDefined();
  expect(screen.getByText(/Claude: last observed/)).toBeDefined();
});

test("losing access removes the automatic reading instead of keeping private values", async () => {
  // The refusal waits for the test, so it cannot replace the reading unseen.
  let refuse: (value: ClaudeFetch) => void = () => {};
  const refusal = new Promise<ClaudeFetch>((resolve) => {
    refuse = resolve;
  });
  let reads = 0;
  const load = (): Promise<ClaudeFetch> => (reads++ ? refusal : Promise.resolve(ok(CLAUDE_NOW)));
  // No interval read in this test's lifetime: returning to the page asks again.
  renderPage(<ConductorPage loadClaude={load} now={() => CLAUDE_NOW} refreshMs={3_600_000} />);
  await screen.findByText(/Claude: last observed/);
  expect(screen.getByText(FRESH_COMPARISON)).toBeDefined();
  expect(reads).toBe(1);
  focusManager.setFocused(false);
  focusManager.setFocused(true);
  await waitFor(() => expect(reads).toBe(2));
  refuse({ status: "unavailable", reason: "denied" });
  expect(await screen.findByText(/isn’t verified as the owner/)).toBeDefined();
  expect(screen.queryByText(/Claude: last observed/)).toBeNull();
  expect(screen.queryByText(FRESH_COMPARISON)).toBeNull();
});

test("a new response with unchanged observations does not reset planner edits", async () => {
  startFakeClock();
  const { load } = sequence([ok(CLAUDE_NOW), ok(CLAUDE_NOW, { assessedAt: CLAUDE_NOW + 5 })]);
  // The page clock is past the second response's assessment time, so it is verifiable.
  renderPage(
    <ConductorPage loadClaude={load} now={() => CLAUDE_NOW + 10} refreshMs={REFRESH_MS} />
  );
  await screen.findByText(FRESH_COMPARISON);
  const input = screen.getByLabelText(/Fable weekly per run/) as HTMLInputElement;
  fireEvent.change(input, { target: { value: "3" } });
  await passTime(REFRESH_MS * 3);
  expect((screen.getByLabelText(/Fable weekly per run/) as HTMLInputElement).value).toBe("3");
});

test("manual imports are never polled and stay put when automatic reads are disabled", async () => {
  startFakeClock();
  const { calls, load } = sequence([ok(CLAUDE_NOW)]);
  renderPage(<ConductorPage loadClaude={null} now={() => CLAUDE_NOW} refreshMs={REFRESH_MS} />);
  await passTime(REFRESH_MS * 3);
  expect(calls.count).toBe(0);
  expect(load).toBeDefined();
});

test("an hours-old reading still plans and says no newer reading has arrived", async () => {
  const old = CLAUDE_NOW - 2 * 3_600_000;
  renderPage(<ConductorPage loadClaude={async () => ok(old)} now={() => CLAUDE_NOW} />);
  const stamp = await screen.findByText(/Claude: last observed/);
  expect(stamp.textContent).toContain("No newer reading has arrived in over an hour.");
  expect(screen.getByText(AGED_COMPARISON)).toBeDefined();
  expect(screen.getByRole("status").textContent).toContain("2 h 0 min ago");
});

test("an aged zero is last seen at zero, never exhausted now", async () => {
  const at = CLAUDE_NOW - 141_000;
  const reading = JSON.parse(claudeText(at)) as {
    observations: { headroomPercent: number; usedPercent: number }[];
  };
  for (const obs of reading.observations) {
    obs.headroomPercent = 0;
    obs.usedPercent = 100;
  }
  renderPage(
    <ConductorPage
      loadClaude={async () => ({ status: "ok", text: JSON.stringify(reading) })}
      now={() => CLAUDE_NOW}
    />
  );
  expect(await screen.findByRole("heading", { name: /was last seen at zero/ })).toBeDefined();
  expect(document.body.textContent).not.toMatch(/exhausted|Already empty|0% left/);
  expect(screen.getAllByText("Empty when last seen").length).toBeGreaterThan(0);
});

test("a passed renewal still says to check it", async () => {
  const at = CLAUDE_NOW - 120_000;
  const reading = JSON.parse(claudeText(at)) as { observations: { resetAt: number }[] };
  for (const obs of reading.observations) obs.resetAt = CLAUDE_NOW - 1000;
  renderPage(
    <ConductorPage
      loadClaude={async () => ({ status: "ok", text: JSON.stringify(reading) })}
      now={() => CLAUDE_NOW}
    />
  );
  expect((await screen.findAllByText("Check renewal")).length).toBeGreaterThan(0);
});

test("an aged imported reading does not claim to refresh by itself", async () => {
  renderPage(<ConductorPage loadClaude={null} now={() => CLAUDE_NOW} />);
  const aged = claudeText(CLAUDE_NOW - 141_000);
  fireEvent.paste(screen.getByLabelText("Paste local reading"), {
    clipboardData: { getData: () => aged },
  });
  const stamp = await screen.findByText(/Claude: last observed/);
  expect(stamp.textContent).not.toMatch(/checked in the background/);
  expect(stamp.textContent).toMatch(/Imported readings don’t update on their own/);
});

test("an aged automatic reading says it is checked in the background", async () => {
  renderPage(
    <ConductorPage loadClaude={async () => ok(CLAUDE_NOW - 141_000)} now={() => CLAUDE_NOW} />
  );
  const stamp = await screen.findByText(/Claude: last observed/);
  expect(stamp.textContent).toMatch(/checked in the background/);
});

test("a hidden page stops re-reading and returning to it reads again", async () => {
  startFakeClock();
  const { calls, load } = sequence([ok(CLAUDE_NOW)]);
  renderPage(<ConductorPage loadClaude={load} now={() => CLAUDE_NOW} refreshMs={REFRESH_MS} />);
  await screen.findByText(/Claude: last observed/);
  focusManager.setFocused(false);
  await passTime(REFRESH_MS);
  const hiddenAt = calls.count;
  await passTime(REFRESH_MS * 5);
  expect(calls.count).toBe(hiddenAt);
  focusManager.setFocused(true);
  await passTime(REFRESH_MS);
  expect(calls.count).toBeGreaterThan(hiddenAt);
});

test("unmounting cancels a read that is still in flight", async () => {
  startFakeClock();
  const seen: { signal?: AbortSignal } = {};
  const never = (signal?: AbortSignal) => {
    seen.signal = signal;
    return new Promise<ClaudeFetch>(() => {});
  };
  const view = renderPage(<ConductorPage loadClaude={never} now={() => CLAUDE_NOW} />);
  await passTime(10);
  expect(seen.signal).toBeDefined();
  expect(seen.signal?.aborted).toBe(false);
  view.unmount();
  await passTime(10);
  expect(seen.signal?.aborted).toBe(true);
});

test("a fresh but incomplete reading is explained by its own issue, not by age", async () => {
  const reading = JSON.parse(claudeText(CLAUDE_NOW)) as {
    observations: { headroomPercent: number | null; usedPercent: number | null }[];
  };
  for (const obs of reading.observations) {
    obs.headroomPercent = null;
    obs.usedPercent = null;
  }
  renderPage(
    <ConductorPage
      loadClaude={async () => ({ status: "ok", text: JSON.stringify(reading) })}
      now={() => CLAUDE_NOW}
    />
  );
  await screen.findByText(/Claude: last observed/);
  expect(screen.queryByText("Showing the last observed balances.")).toBeNull();
  expect(screen.getByText(/can’t be compared right now/)).toBeDefined();
  expect(screen.getAllByText(/Incomplete/).length).toBeGreaterThan(0);
});

test("an aged reading with a genuine issue names it and dates the rest", async () => {
  const aged = CLAUDE_NOW - 141_000;
  const reading = JSON.parse(claudeText(aged)) as {
    observations: { availability: string }[];
  };
  reading.observations[0]!.availability = "offline";
  renderPage(
    <ConductorPage
      loadClaude={async () => ({ status: "ok", text: JSON.stringify(reading) })}
      now={() => CLAUDE_NOW}
    />
  );
  await screen.findByText(/Claude: last observed/);
  const summary = screen.getByRole("region", { name: "Subscription capacity" }).textContent;
  expect(summary).toContain("Some limits are unknown.");
  expect(summary).toContain("(Unavailable)");
  expect(summary).toMatch(BASIS);
  expect(screen.getByRole("status").textContent).toContain("Fit unknown");
  expect(screen.getByRole("status").textContent).toContain("Unavailable");
});

// The shape live Claude readings really have once old (mt#5632 live verification).
function staleClaudeText(observedAt: number, assessedAt: number) {
  const reading = JSON.parse(claudeText(observedAt)) as {
    assessedAt: number;
    observations: {
      freshness: string;
      gaps: string[];
      expiresAt: number;
      headroomPercent: number;
      usedPercent: number;
    }[];
  };
  reading.assessedAt = assessedAt;
  for (const obs of reading.observations) {
    obs.freshness = "stale";
    obs.gaps = ["stale-evidence", "missing-demand"];
    obs.expiresAt = observedAt + 90_000;
  }
  return JSON.stringify(reading);
}

test("an old stale Claude observation shows quiet balances, not Incomplete or Out of date", async () => {
  const observedAt = CLAUDE_NOW - 141_000;
  renderPage(
    <ConductorPage
      loadClaude={async () => ({ status: "ok", text: staleClaudeText(observedAt, CLAUDE_NOW) })}
      now={() => CLAUDE_NOW}
    />
  );
  await screen.findByText(/Claude: last observed/);
  expect(screen.queryByText(/Incomplete/)).toBeNull();
  expect(screen.queryByText(/Out of date/i)).toBeNull();
  // Balances stay visible as last-seen values, never as a current amount.
  expect(screen.getAllByText(/60% last seen/).length).toBeGreaterThan(0);
  expect(screen.getAllByText(/80% last seen/).length).toBeGreaterThan(0);
  expect(screen.queryByText("60% left")).toBeNull();
  expect(screen.queryByText(/limit has 60% left/)).toBeNull();
});

test("an aged headline gives the same answer as a fresh one, dated", async () => {
  const observedAt = CLAUDE_NOW - 141_000;
  renderPage(
    <ConductorPage
      loadClaude={async () => ({ status: "ok", text: staleClaudeText(observedAt, CLAUDE_NOW) })}
      now={() => CLAUDE_NOW}
    />
  );
  const heading = await screen.findByRole("heading", {
    name: "All 80% of the Fable allowance was usable at the last reading.",
  });
  expect(heading.nextElementSibling?.textContent).toMatch(BASIS);
  expect(heading.nextElementSibling?.textContent).toContain("had 60% left");
});

test("a fresh-to-stale transition of the same observation keeps the same planner", async () => {
  startFakeClock();
  const observedAt = CLAUDE_NOW - 1000;
  const late = CLAUDE_NOW + 200_000;
  let time = CLAUDE_NOW + 10;
  // Same observation each read; it turns stale only once the clock has moved past it.
  const load = async (): Promise<ClaudeFetch> =>
    time < late ? ok(observedAt) : { status: "ok", text: staleClaudeText(observedAt, time) };
  renderPage(<ConductorPage loadClaude={load} now={() => time} refreshMs={REFRESH_MS} />);
  await screen.findByText(FRESH_COMPARISON);
  fireEvent.change(screen.getByLabelText(/Fable weekly per run/), { target: { value: "3" } });
  time = late + 10;
  await passTime(REFRESH_MS * 4);
  expect(screen.queryByText(/Incomplete/)).toBeNull();
  expect(screen.getByRole("status").textContent).toMatch(BASIS);
  expect((screen.getByLabelText(/Fable weekly per run/) as HTMLInputElement).value).toBe("3");
});

test("the stamp does not promise comparisons when the data is incomplete", async () => {
  const reading = JSON.parse(claudeText(CLAUDE_NOW - 141_000)) as {
    observations: { headroomPercent: number | null; usedPercent: number | null }[];
  };
  for (const obs of reading.observations) {
    obs.headroomPercent = null;
    obs.usedPercent = null;
  }
  renderPage(
    <ConductorPage
      loadClaude={async () => ({ status: "ok", text: JSON.stringify(reading) })}
      now={() => CLAUDE_NOW}
    />
  );
  const stamp = await screen.findByText(/Claude: last observed/);
  expect(stamp.textContent).not.toMatch(/comparisons resume/);
});

const findBalance = async (text: string) => {
  const section = await screen.findByRole("region", { name: "Subscription capacity" });
  return within(section).findByText(text);
};
function codexSample(usedPercent = 17, observedAt = CLAUDE_NOW): ClaudeFetch {
  return {
    status: "ok",
    text: JSON.stringify({
      kind: "assessment",
      provider: "openai",
      assessedAt: CLAUDE_NOW,
      collection: { status: "collected" },
      observations: [
        {
          allowance: { limitId: "codex", scope: "none", durationMinutes: 10080 },
          observedAt,
          expiresAt: observedAt + 90000,
          resetAt: CLAUDE_NOW + 86400000,
          usedPercent,
          headroomPercent: 100 - usedPercent,
          reported: true,
          availability: "answered",
          applicability: "applies",
          freshness: "fresh",
          demandPercentPoints: null,
          gaps: ["missing-demand"],
        },
      ],
    }),
  };
}

test("loads weekly Codex limits automatically while Claude is unavailable", async () => {
  renderPage(
    <ConductorPage
      loadClaude={async () => ({ status: "unavailable", reason: "no-reading" })}
      loadCodex={async () => codexSample()}
      now={() => CLAUDE_NOW}
    />
  );
  expect(screen.queryByText("Example only")).toBeNull();
  expect(await findBalance("83% left")).toBeDefined();
  expect(screen.getByText("Import manually")).toBeDefined();
  expect(screen.getByText(/Codex did not report a five-hour/)).toBeDefined();
  expect(screen.queryByText("Example only")).toBeNull();
});

test("a Codex change updates the balance without discarding the selected plan or edits", async () => {
  startFakeClock();
  let sample = codexSample();
  renderPage(
    <ConductorPage
      loadClaude={usable(CLAUDE_NOW)}
      loadCodex={async () => sample}
      refreshMs={REFRESH_MS}
      now={() => CLAUDE_NOW}
    />
  );
  const button = await screen.findByRole("button", { name: "Plan with Codex" });
  fireEvent.click(button);
  const input = screen.getByLabelText("Codex weekly per run") as HTMLInputElement;
  fireEvent.change(input, { target: { value: "7" } });
  sample = codexSample(29);
  await findBalance("71% left");
  expect(button.getAttribute("aria-pressed")).toBe("true");
  expect((screen.getByLabelText("Codex weekly per run") as HTMLInputElement).value).toBe("7");
  expect(screen.queryByText("83% left")).toBeNull();
});

test("a refused Codex reread clears its balances without removing Claude", async () => {
  startFakeClock();
  let sample = codexSample();
  renderPage(
    <ConductorPage
      loadClaude={usable(CLAUDE_NOW)}
      loadCodex={async () => sample}
      refreshMs={REFRESH_MS}
      now={() => CLAUDE_NOW}
    />
  );
  await findBalance("83% left");
  sample = { status: "unavailable", reason: "denied" };
  await screen.findByText(/doesn’t have access to Codex/);
  expect(screen.queryByText("83% left")).toBeNull();
  expect(screen.getByText(/Claude: last observed/)).toBeDefined();
});

test("a manual Codex reading overrides automatic updates until cleared", async () => {
  startFakeClock();
  renderPage(
    <ConductorPage
      loadClaude={null}
      loadCodex={async () => codexSample()}
      refreshMs={REFRESH_MS}
      now={() => CLAUDE_NOW}
    />
  );
  await findBalance("83% left");
  const manual = codexSample(35);
  if (manual.status !== "ok") throw new Error("missing sample");
  fireEvent.change(screen.getByLabelText("Local assessment"), {
    target: { files: [new Blob([manual.text])] },
  });
  await findBalance("65% left");
  await passTime(REFRESH_MS * 3);
  expect(screen.queryByText("83% left")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Clear imported readings" }));
  expect(await findBalance("83% left")).toBeDefined();
});
test("a quiet Claude interval still leads with its dated balances", async () => {
  renderPage(
    <ConductorPage
      loadClaude={usable(CLAUDE_NOW - 141000)}
      loadCodex={async () => codexSample()}
      now={() => CLAUDE_NOW}
    />
  );
  await screen.findByText(/Claude: last observed/);
  await findBalance("83% left");
  expect(
    screen.getByRole("heading", { name: /Fable allowance was usable at the last reading/ })
  ).toBeDefined();
  expect(screen.queryByText("Some limits are unknown.")).toBeNull();
});

test("an old Codex observation remains visible and supports a dated plan", async () => {
  renderPage(
    <ConductorPage
      loadClaude={null}
      loadCodex={async () => codexSample(17, CLAUDE_NOW - 7200000)}
      now={() => CLAUDE_NOW}
    />
  );
  await screen.findByText(/Codex: last observed/);
  expect(screen.queryByText("Overdue")).toBeNull();
  expect(screen.queryByText(/No newer reading/)).toBeNull();
  expect(screen.getByText(/83% last seen$/, { selector: "div.text-right" })).toBeDefined();
  expect(screen.getByLabelText("Codex weekly per run")).toBeDefined();
  expect(screen.getByRole("status").textContent).toMatch(BASIS);
});

test("a Codex outage clears the observation but restores estimates and the count on recovery", async () => {
  startFakeClock();
  let sample = codexSample();
  renderPage(
    <ConductorPage
      loadClaude={null}
      loadCodex={async () => sample}
      refreshMs={REFRESH_MS}
      now={() => CLAUDE_NOW}
    />
  );
  await findBalance("83% left");
  const run = "Codex weekly per run";
  const review = "Codex weekly final review";
  const count = { name: "2 research runs" };
  fireEvent.change(screen.getByLabelText(run), { target: { value: "7" } });
  fireEvent.change(screen.getByLabelText(review), { target: { value: "4" } });
  fireEvent.click(screen.getByRole("button", count));
  sample = { status: "unavailable", reason: "network" };
  await screen.findByText(/Codex limits will update/);
  expect(screen.queryByText("83% left")).toBeNull();
  expect(screen.queryByLabelText(run)).toBeNull();
  sample = codexSample(29);
  await findBalance("71% left");
  expect((screen.getByLabelText(run) as HTMLInputElement).value).toBe("7");
  expect((screen.getByLabelText(review) as HTMLInputElement).value).toBe("4");
  expect(screen.getByRole("button", count).getAttribute("aria-pressed")).toBe("true");
  expect(screen.getByRole("status").textContent).toContain("run 10 would exceed it");
  expect(screen.getByLabelText("Codex weekly, 2 runs, 53 points left")).toBeDefined();
});

const stoppedNotice = "Automatic Claude checks have stopped.";
const stopped = (at: number): ClaudeFetch => ({
  status: "ok",
  text: claudeText(at),
  checksStopped: true,
});

test("a stopped checker is visible even with recent balances and clears on the same reading", async () => {
  startFakeClock();
  let result = stopped(CLAUDE_NOW);
  renderPage(
    <ConductorPage loadClaude={async () => result} now={() => CLAUDE_NOW} refreshMs={REFRESH_MS} />
  );
  await screen.findByText(stoppedNotice);
  expect(screen.getByText(FRESH_COMPARISON)).toBeDefined();
  result = ok(CLAUDE_NOW);
  await waitFor(() => expect(screen.queryByText(stoppedNotice)).toBeNull());
  expect(screen.getByText(FRESH_COMPARISON)).toBeDefined();
});

test("stopped checks leave dated balances visible without suggesting an automatic recovery", async () => {
  renderPage(
    <ConductorPage loadClaude={async () => stopped(CLAUDE_NOW - 141_000)} now={() => CLAUDE_NOW} />
  );
  await screen.findByText(stoppedNotice);
  expect(screen.queryByText(/Comparisons resume with the next reading/)).toBeNull();
  expect(screen.getByText(AGED_COMPARISON)).toBeDefined();
  expect(screen.getAllByText(/60% last seen/).length).toBeGreaterThan(0);
  expect(screen.getByText(/Claude: last observed/).textContent).not.toMatch(
    /checked in the background|comparisons resume/
  );
  fireEvent.paste(screen.getByLabelText("Paste local reading"), {
    clipboardData: { getData: () => claudeText(CLAUDE_NOW, { automaticChecks: "running" }) },
  });
  await screen.findByText(/Claude: last observed.*Imported/);
  // Host collection status remains visible independently of the imported balances.
  expect(screen.getByText(stoppedNotice)).toBeDefined();
});

test("a stopped checker preserves overdue and incomplete reading details", async () => {
  const reading = JSON.parse(claudeText(CLAUDE_NOW - 2 * 3_600_000)) as {
    observations: { headroomPercent: number | null; usedPercent: number | null }[];
  };
  reading.observations[0]!.headroomPercent = null;
  reading.observations[0]!.usedPercent = null;
  renderPage(
    <ConductorPage
      loadClaude={async () => ({
        status: "ok",
        checksStopped: true,
        text: JSON.stringify(reading),
      })}
      now={() => CLAUDE_NOW}
    />
  );
  await screen.findByText(stoppedNotice);
  const stamp = screen.getByText(/Claude: last observed/).textContent;
  expect(stamp).toContain("No newer reading has arrived in over an hour.");
  expect(stamp).toContain("Some limits can’t be compared yet.");
  expect(stamp).not.toMatch(/checked in the background|comparisons resume/);
});

test("loss of access removes the stopped notice along with the reading", async () => {
  startFakeClock();
  let result = stopped(CLAUDE_NOW);
  renderPage(
    <ConductorPage loadClaude={async () => result} now={() => CLAUDE_NOW} refreshMs={REFRESH_MS} />
  );
  await screen.findByText(stoppedNotice);
  result = { status: "unavailable", reason: "denied" };
  await screen.findByText(/isn’t verified as the owner/);
  expect(screen.queryByText(stoppedNotice)).toBeNull();
  expect(screen.queryByText(/Claude: last observed/)).toBeNull();
});

describe("balances observed at different times", () => {
  const range =
    /Based on balances last seen between Dec 21(,| at) 10:05\sPM and Dec 22(,| at) 12:07\sAM, the oldest 2 h 6 min ago/;

  // Pinned zone: the range must cross midnight on every machine.
  async function open(weekly: string, fable: string) {
    const now = Date.parse("2026-12-22T00:11:00-05:00");
    const reading = JSON.parse(claudeText(now)) as {
      observations: { observedAt: number; expiresAt: number }[];
    };
    [weekly, fable].forEach((time, i) => {
      const observedAt = Date.parse(time);
      Object.assign(reading.observations[i]!, { observedAt, expiresAt: observedAt + 90_000 });
    });
    renderPage(
      <ConductorPage
        loadClaude={async () => ({ status: "ok", text: JSON.stringify(reading) })}
        now={() => now}
      />
    );
    await screen.findByText(/Claude: last observed/);
  }

  async function inZone(run: () => Promise<void>) {
    const zone = process.env.TZ;
    process.env.TZ = "America/New_York";
    try {
      await run();
    } finally {
      process.env.TZ = zone ?? "Etc/UTC";
    }
  }

  const region = (name: string) => screen.getByRole("region", { name, hidden: true });

  test("every view gives the range and the planner ages each aged row", () =>
    inZone(async () => {
      await open("2026-12-21T22:05:00-05:00", "2026-12-22T00:07:00-05:00");
      const summary = region("Subscription capacity");
      expect(summary.querySelector("h2 + p")?.textContent).toMatch(range);
      expect(within(summary).getByText("Measured 2h 6m ago")).toBeDefined();
      expect(within(summary).getByText("Measured 4m ago")).toBeDefined();
      expect(region("Renewal comparison").textContent).toMatch(range);
      expect(screen.getByRole("status").textContent).toMatch(range);
      const chart = region("Capacity after final review");
      expect(chart.textContent).toContain("60% last seen · 2 h 6 min ago");
      expect(chart.textContent).toContain("80% last seen · 4 min ago");
      // The reset comparison needs one shared observation time, so it stays withheld.
      expect(screen.getByText(/Reset comparison unavailable/)).toBeDefined();
      expect(document.body.textContent).not.toContain("Based on your balance at");
    }));

  test("an aged balance beside a current one is the only one dated", () =>
    inZone(async () => {
      await open("2026-12-22T00:07:00-05:00", "2026-12-22T00:10:59-05:00");
      const covers = /Last-seen balances are from 12:07\sAM, 4 min ago/;
      const summary = region("Subscription capacity");
      expect(summary.querySelector("h2 + p")?.textContent).toMatch(covers);
      expect(summary.querySelector("h2 + p")?.textContent).toContain("limit had 60% left");
      expect(summary.querySelector("h2 + p")?.textContent).toContain(
        "80% of the Fable allowance is left, but the two weekly readings were taken at different times."
      );
      expect(region("Renewal comparison").textContent).toMatch(covers);
      expect(screen.getByRole("status").textContent).toMatch(covers);
      expect(document.body.textContent).not.toContain("Based on your balance at");
      const chart = region("Capacity after final review");
      expect(chart.textContent).toContain("60% last seen · 4 min ago");
      expect(chart.textContent).toContain("80% available");
      expect(chart.textContent).not.toContain("80% last seen");
    }));
});

// Renewal summary, run count, fractional reset points and field order (mt#5774).
interface Limit {
  scope?: string;
  minutes?: number;
  left?: number;
  resetAt: number | null;
  run?: number;
  availability?: "offline";
}

function assessmentOf(provider: "openai" | "anthropic", limits: Limit[], observedAt = CLAUDE_NOW) {
  const codex = provider === "openai";
  return JSON.stringify({
    kind: "assessment",
    provider,
    assessedAt: CLAUDE_NOW,
    collection: { status: "collected" },
    observations: limits.map((limit) => ({
      allowance: {
        limitId: codex ? "codex" : "claude",
        scope: limit.scope ?? (codex ? "none" : "all"),
        durationMinutes: limit.minutes ?? 10080,
      },
      share: limit.scope === "model:fable" ? 0.5 : null,
      observedAt,
      expiresAt: observedAt + 90_000,
      resetAt: limit.resetAt,
      freshness: "fresh",
      availability: limit.availability ?? "answered",
      applicability: "applies",
      reported: true,
      headroomPercent: limit.left ?? 50,
      usedPercent: 100 - (limit.left ?? 50),
      demandPercentPoints: limit.run ?? null,
      gaps: limit.run === undefined ? ["missing-demand"] : [],
    })),
  });
}

function paste(text: string) {
  fireEvent.paste(screen.getByLabelText("Paste local reading"), {
    clipboardData: { getData: () => text },
  });
}

const HOURS = 3_600_000;
const renewals = () =>
  screen.getByRole("region", { name: "Renewal comparison", hidden: true }).textContent;

async function importBoth(claude: Limit[], codex: Limit[], observedAt = CLAUDE_NOW) {
  renderPage(<ConductorPage loadClaude={null} now={() => CLAUDE_NOW} />);
  paste(assessmentOf("anthropic", claude, observedAt));
  await screen.findByText(/Claude: last observed/);
  paste(assessmentOf("openai", codex, observedAt));
  await screen.findByText(/Codex: last observed/);
}

test("a passed renewal beside a later one is never summarised as no known renewals", async () => {
  await importBoth(
    [{ minutes: 300, resetAt: CLAUDE_NOW - 1000 }, { resetAt: CLAUDE_NOW + 72 * HOURS }],
    [{ resetAt: CLAUDE_NOW + 144 * HOURS }],
    CLAUDE_NOW - 120_000
  );
  expect(renewals()).not.toContain("No known renewals");
  expect(renewals()).toContain("A scheduled renewal has passed for Claude · All models · 5h.");
  expect(renewals()).toContain("Next scheduled: Claude · All models weekly");
});

test("names the renewals scheduled in the look-ahead and the next one outside it", async () => {
  await importBoth(
    [
      { resetAt: CLAUDE_NOW + 14 * HOURS },
      { scope: "model:fable", resetAt: CLAUDE_NOW + 14 * HOURS },
    ],
    [{ resetAt: CLAUDE_NOW + 144 * HOURS }]
  );
  expect(renewals()).not.toContain("No known renewals");
  expect(renewals()).toContain("Next scheduled: Claude · All models weekly, Claude · Fable weekly");
  fireEvent.click(screen.getByRole("button", { name: "24h", hidden: true }));
  expect(renewals()).toContain(
    "Scheduled to renew in the next 24h: Claude · All models weekly, Claude · Fable weekly."
  );
});

test("the headline's next renewal is the earliest across providers", async () => {
  await importBoth(
    [{ minutes: 300, resetAt: CLAUDE_NOW + 2 * HOURS }],
    [{ resetAt: CLAUDE_NOW + 144 * HOURS }]
  );
  const summary = screen.getByRole("region", { name: "Subscription capacity" });
  expect(summary.querySelector("h2")?.textContent).toContain("Claude · All models · 5h");
  expect(summary.querySelector("h2 + p")?.textContent).toContain("Next scheduled renewal in 2h");
});

test("accepts a large run count, states how many fit and charts the entered count", async () => {
  renderPage(<ConductorPage loadClaude={null} now={() => CLAUDE_NOW} />);
  paste(assessmentOf("openai", [{ left: 86, run: 1, resetAt: CLAUDE_NOW + 48 * HOURS }]));
  fireEvent.change(await screen.findByLabelText("Codex weekly final review"), {
    target: { value: "20" },
  });
  const status = () => screen.getByRole("status").textContent;
  // One selected while more would fit must not read as "only one fits".
  expect(status()).toContain("66 runs fit alongside final review");
  expect(status()).toContain("Your 1 run fits.");
  const field = screen.getByRole("spinbutton", { name: "Research runs", hidden: true });
  fireEvent.change(field, { target: { value: "68" } });
  expect(status()).toContain("66 runs fit alongside final review");
  expect(status()).toContain("68 runs do not fit: Codex weekly would be 2 points short.");
  for (const name of [
    "Codex weekly, 66 runs, 0 points left",
    "Codex weekly, 67 runs, 1 point short",
    "Codex weekly, 68 runs, 2 points short",
  ]) {
    expect(screen.getByRole("button", { name, hidden: true })).toBeDefined();
  }
  fireEvent.change(field, { target: { value: "1000" } });
  expect(status()).toContain("1000 runs do not fit");
  expect(
    screen.getByRole("button", { name: "Codex weekly, 1000 runs, 934 points short", hidden: true })
  ).toBeDefined();
  // An unfinished or fractional entry keeps the last whole count.
  for (const value of ["", "2.5", "-1"]) {
    fireEvent.change(field, { target: { value } });
    expect(status()).toContain("1000 runs do not fit");
  }
});

test("compares a fraction of a Fable point and fills the exact usable amount", async () => {
  renderPage(<ConductorPage loadClaude={null} now={() => CLAUDE_NOW} />);
  const resetAt = CLAUDE_NOW + 48 * HOURS;
  paste(
    assessmentOf("anthropic", [
      { left: 23.1, resetAt },
      { scope: "model:fable", left: 1.9, resetAt },
    ])
  );
  // The example has its own field, so wait for the import to replace it.
  await screen.findByText(/Claude: last observed/);
  const field = screen.getByRole("spinbutton", {
    name: "Additional Fable points",
  }) as HTMLInputElement;
  fireEvent.change(field, { target: { value: "1.5" } });
  const reset = screen.getByRole("region", { name: "Fable reset comparison" });
  expect(reset.textContent).toContain("Uses 0.75 shared points.");
  expect(within(reset).getByText("0.4%")).toBeDefined();
  fireEvent.click(screen.getByRole("button", { name: "Try the current limit (1.9)" }));
  expect(field.value).toBe("1.9");
});

test("points at the final review field without a direction and names fields in order", async () => {
  renderPage(<ConductorPage loadClaude={null} now={() => CLAUDE_NOW} />);
  paste(assessmentOf("openai", [{ left: 86, resetAt: CLAUDE_NOW + 48 * HOURS }]));
  await screen.findByLabelText("Codex weekly final review");
  expect(screen.getByText("Enter a final review estimate")).toBeDefined();
  expect(document.body.textContent).not.toContain("estimate below");
  const status = screen.getByRole("status").textContent ?? "";
  expect(status.indexOf("per-run")).toBeGreaterThanOrEqual(0);
  expect(status.indexOf("per-run")).toBeLessThan(status.indexOf("final review"));
});

async function planCodex(left: number, run: number, review: string, entered: string) {
  renderPage(<ConductorPage loadClaude={null} now={() => CLAUDE_NOW} />);
  paste(assessmentOf("openai", [{ left, run, resetAt: CLAUDE_NOW + 48 * HOURS }]));
  fireEvent.change(await screen.findByLabelText("Codex weekly final review"), {
    target: { value: review },
  });
  fireEvent.change(screen.getByRole("spinbutton", { name: "Research runs", hidden: true }), {
    target: { value: entered },
  });
  return () => screen.getByRole("status").textContent;
}

test("says a run that is barely too large does not fit, in every part of the verdict", async () => {
  const status = await planCodex(0.3, 0.100000001, "0", "3");
  expect(status()).toContain("2 runs fit alongside final review");
  expect(status()).toContain("3 runs do not fit");
  expect(status()).not.toContain("Your 3 runs fit");
  expect(status()).toContain("less than 0.00000001 points short");
  expect(
    screen.getByRole("button", {
      name: "Codex weekly, 3 runs, less than 0.00000001 points short",
      hidden: true,
    })
  ).toBeDefined();
});

test("counts an exact decimal fit as fitting", async () => {
  const status = await planCodex(0.3, 0.1, "0", "3");
  expect(status()).toContain("3 runs fit alongside final review");
  expect(status()).toContain("Your 3 runs fit.");
});

test("offers no run count past the limit and says more than that fit", async () => {
  const status = await planCodex(86, 0.001, "20", "13");
  expect(status()).toContain("More than 10,000 runs fit alongside final review");
  expect(status()).toContain("Your 13 runs fit.");
  expect(
    screen.queryByRole("button", { name: /^6600[01] research runs$/, hidden: true })
  ).toBeNull();
  const field = screen.getByRole("spinbutton", { name: "Research runs", hidden: true });
  expect((field as HTMLInputElement).value).toBe("13");
});

const marks = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)];

test("draws the example reset as its own marks above 12 runs, inside the plot", () => {
  renderPage(<ConductorPage loadClaude={null} />);
  fireEvent.click(screen.getByRole("checkbox", { name: /Compare/ }));
  expect(marks("[data-reset-mark]")).toHaveLength(0);
  expect(document.body.textContent).toContain("Dashed line");
  fireEvent.change(screen.getByRole("spinbutton", { name: "Research runs", hidden: true }), {
    target: { value: "13" },
  });
  // Three allowances at zero, the last fit, the first miss and the entered count.
  expect(marks("[data-reset-mark]")).toHaveLength(12);
  expect(document.body.textContent).not.toContain("Dashed line");
  expect(screen.getByText("Hollow marks · With reset")).toBeDefined();
  expect(
    screen.getByRole("button", {
      name: /^Fable weekly, 13 runs, .*short, with reset .*short$/,
      hidden: true,
    })
  ).toBeDefined();
  for (const mark of marks("[data-mark], [data-reset-mark]")) {
    const top = parseFloat(mark.style.top);
    expect(top).toBeGreaterThanOrEqual(16);
    expect(top).toBeLessThanOrEqual(84);
  }
});

test("lists a schedule from a reading with a problem as not verified", async () => {
  const resetAt = CLAUDE_NOW + 1 * HOURS;
  renderPage(<ConductorPage loadClaude={null} now={() => CLAUDE_NOW} />);
  paste(
    assessmentOf("anthropic", [
      { resetAt: CLAUDE_NOW + 14 * HOURS },
      { scope: "model:fable", resetAt, availability: "offline" },
    ])
  );
  await screen.findByText(/Claude: last observed/);
  expect(renewals()).toContain("Last reported, not verified: Claude · Fable weekly, Dec");
  expect(renewals()).toContain("No verified renewal is scheduled in the next 2h.");
  expect(renewals()).toContain("Next scheduled: Claude · All models weekly");
  expect(renewals()).not.toContain("No known renewals");
  fireEvent.click(screen.getByRole("button", { name: "24h", hidden: true }));
  expect(renewals()).toContain("Scheduled to renew in the next 24h: Claude · All models weekly.");
});

test("never says there are no renewals when the only dates are unverified", async () => {
  renderPage(<ConductorPage loadClaude={null} now={() => CLAUDE_NOW} />);
  paste(assessmentOf("anthropic", [{ resetAt: CLAUDE_NOW + HOURS, availability: "offline" }]));
  await screen.findByText(/Claude: last observed/);
  expect(renewals()).toContain("Last reported, not verified: Claude · All models weekly");
  expect(renewals()).not.toMatch(/No renewal times|Nothing is scheduled|Scheduled to renew/);
});

test("keeps the verdict and the chart in agreement on very small estimates", async () => {
  const status = await planCodex(0.000001004, 0.000000001, "0", "1004");
  expect(status()).toContain("1004 runs fit alongside final review");
  expect(status()).toContain("Your 1004 runs fit.");
  expect(
    screen.getByRole("button", { name: "Codex weekly, 1004 runs, 0 points left", hidden: true })
  ).toBeDefined();
});

describe("usable Fable under the shared week (mt#5798)", () => {
  interface Weekly {
    left?: number;
    share?: number | null;
    observedAt?: number;
    resetAt?: number;
    availability?: string;
  }
  interface Reading {
    fable?: Weekly;
    shared?: Weekly | null;
    at?: number;
    fiveHour?: boolean;
  }
  const row = (scope: string, at: number, weekly: Weekly, minutes = 10080) => ({
    allowance: { limitId: "claude", scope, durationMinutes: minutes },
    share: weekly.share ?? null,
    observedAt: weekly.observedAt ?? at,
    expiresAt: (weekly.observedAt ?? at) + 90000,
    resetAt: weekly.resetAt ?? CLAUDE_NOW + (minutes === 300 ? 3_600_000 : 86_400_000),
    freshness: "fresh",
    availability: weekly.availability ?? "answered",
    applicability: "applies",
    reported: true,
    headroomPercent: weekly.left ?? 50,
    usedPercent: 100 - (weekly.left ?? 50),
    demandPercentPoints: null,
    gaps: ["missing-demand"],
  });
  const text = ({ fable = {}, shared = {}, at = CLAUDE_NOW, fiveHour }: Reading) =>
    JSON.stringify({
      kind: "assessment",
      provider: "anthropic",
      assessedAt: CLAUDE_NOW,
      collection: { status: "collected" },
      observations: [
        ...(shared ? [row("all", at, { left: 40, ...shared })] : []),
        row("model:fable", at, { left: 20, share: 0.5, ...fable }),
        ...(fiveHour ? [row("all", at, { left: 70 }, 300)] : []),
      ],
    });

  async function open(reading: Reading) {
    renderPage(
      <ConductorPage
        loadClaude={async () => ({ status: "ok", text: text(reading) })}
        now={() => CLAUDE_NOW}
      />
    );
    await screen.findByText(/Claude: last observed/);
  }

  const region = (name: string) => screen.getByRole("region", { name, hidden: true });
  const summary = () => region("Subscription capacity");
  const headline = () =>
    [summary().querySelector("h2"), summary().querySelector("h2 + p")]
      .map((element) => element?.textContent ?? "")
      .join(" ");
  // The headline, and the Fable weekly row in both lists that show its balance.
  function expectRows(line: string) {
    for (const name of ["Subscription capacity", "Renewal comparison"]) {
      expect(within(region(name)).getByText(line)).toBeDefined();
    }
  }

  test("90 Fable and 10 shared points: 20 usable, the shared week binds", async () => {
    await open({ fable: { left: 90 }, shared: { left: 10 } });
    expect(headline()).toContain("The shared week limits Fable to 20 more points.");
    expectRows("20% usable. The shared week is the lower limit.");
  });

  test("20 Fable and 40 shared points: all usable, Fable's own limit is the lower one", async () => {
    await open({});
    expect(headline()).toContain("All 20% of the Fable allowance is usable.");
    expect(headline()).toContain("Fable’s own limit is the lower one.");
    expectRows("All 20% usable. Fable’s own limit is the lower one.");
  });

  test("says so when both limits allow the same amount", async () => {
    await open({ shared: { left: 10 } });
    expect(headline()).toContain("All 20% of the Fable allowance is usable.");
    expect(headline()).toContain("Both limits allow exactly the same amount.");
    expectRows("All 20% usable. Both limits allow the same amount.");
  });

  const unknowns: [string, Reading, string][] = [
    ["no Fable share", { fable: { share: null } }, "no Fable share was reported"],
    [
      "different reading times",
      { shared: { observedAt: CLAUDE_NOW - 60_000 } },
      "the two weekly readings were taken at different times",
    ],
    [
      "different renewals",
      { shared: { resetAt: CLAUDE_NOW + 3_600_000 } },
      "the two weekly limits renew at different times",
    ],
    [
      "a passed renewal",
      { fable: { resetAt: CLAUDE_NOW - 1000 }, shared: { resetAt: CLAUDE_NOW - 1000 } },
      "a renewal has passed",
    ],
    [
      "an unusable shared reading",
      { shared: { availability: "offline" } },
      "a weekly reading is missing or can\u2019t be used",
    ],
    ["no shared week", { shared: null }, "a weekly reading is missing or can\u2019t be used"],
    ["contradicting readings", { shared: { left: 80 } }, "the readings contradict each other"],
  ];

  test.each(unknowns)("says the usable amount is unknown: %s", async (_name, reading, reason) => {
    await open(reading);
    expectRows("Usable amount unknown: " + reason + ".");
    const shown = headline();
    expect(shown).toContain("How much Fable you can use is unknown");
    expect(shown).toContain(reason);
    expect(shown).not.toContain("remains this week");
  });

  test("an hour-old reading is worded as the last reading", async () => {
    await open({ at: CLAUDE_NOW - 3_600_000 });
    expect(headline()).toContain("All 20% of the Fable allowance was usable at the last reading.");
    expectRows("All 20% usable at the last reading. Fable’s own limit is the lower one.");
  });

  test("an hour-old unknown answer keeps the last-reading wording", async () => {
    await open({ at: CLAUDE_NOW - 3_600_000, fable: { share: null } });
    expect(headline()).toContain(
      "20% of the Fable allowance was left at the last reading, but no Fable share was reported."
    );
  });

  test("adds no usable line when no Fable is left", async () => {
    await open({ fable: { left: 0 } });
    expect(document.body.textContent).not.toMatch(/% usable|Usable amount/);
  });

  test("keeps the line when Fable is left and the shared week is used up", async () => {
    await open({ fable: { left: 20 }, shared: { left: 0 } });
    expectRows("0% usable. The shared week is the lower limit.");
  });

  test("quotes Claude's shared week when a ChatGPT account is listed first", async () => {
    renderPage(
      <ConductorPage
        loadClaude={null}
        loadCodex={async () => codexSample()}
        now={() => CLAUDE_NOW}
      />
    );
    await screen.findByText(/Codex: last observed/);
    fireEvent.paste(screen.getByLabelText("Paste local reading"), {
      clipboardData: { getData: () => text({}) },
    });
    await screen.findByText(/Claude: last observed/);
    expect(headline()).toContain("The shared Claude limit has 40% left.");
    expect(headline()).not.toContain("83%");
  });

  test("adds no usable line for a ChatGPT account", async () => {
    renderPage(
      <ConductorPage
        loadClaude={null}
        loadCodex={async () => codexSample()}
        now={() => CLAUDE_NOW}
      />
    );
    await screen.findByText(/Codex: last observed/);
    expect(document.body.textContent).not.toMatch(/usable/i);
  });

  test("mentions a five-hour renewal only when a five-hour limit was reported", async () => {
    await open({});
    expect(headline()).not.toContain("five-hour");
    cleanup();
    await open({ fiveHour: true });
    expect(headline()).toContain("A five-hour renewal leaves both weekly limits unchanged.");
  });

  test("leaves the five-hour sentence off when the shared week is the lower limit", async () => {
    await open({ fable: { left: 90 }, shared: { left: 10 }, fiveHour: true });
    expect(headline()).toContain("limits Fable to 20 more points");
    expect(headline()).not.toContain("five-hour");
  });

  test("never shows the usable amount rounded up", async () => {
    await open({ fable: { left: 90 }, shared: { left: 0.503 } });
    expect(headline()).toContain("The shared week limits Fable to 1 more points.");
    expectRows("1% usable. The shared week is the lower limit.");
  });

  test("an offered reset changes nothing in the usable amount", async () => {
    await open({ fable: { left: 90 }, shared: { left: 10 } });
    for (const name of ["Available later", "Expires first", "None left", "Unknown"]) {
      fireEvent.click(screen.getByRole("button", { name }));
      expect(headline()).toContain("limits Fable to 20 more points");
      expectRows("20% usable. The shared week is the lower limit.");
    }
  });
});

test("shows weekly Codex alone ahead of the collapsed forecast", async () => {
  renderPage(
    <ConductorPage
      now={() => CLAUDE_NOW}
      loadClaude={null}
      loadCodex={async () => codexSample()}
      loadPlan={async () => ({ state: "cant-tell", reason: "network", detail: null })}
    />
  );
  const overview = within(screen.getByRole("region", { name: "Remaining allowance" }));
  const codex = within(overview.getByRole("group", { name: "Codex" }));
  await codex.findByText("83%");
  expect(codex.queryByText("5 hours")).toBeNull();
  expect(screen.getByText("Forecast and pace").closest("details")?.open).toBe(false);
});

test("marks the last Codex balance stale separately from missing Claude data", async () => {
  renderPage(
    <ConductorPage
      now={() => CLAUDE_NOW}
      loadClaude={null}
      loadCodex={async () => codexSample(17, CLAUDE_NOW - 120000)}
    />
  );
  const overview = within(screen.getByRole("region", { name: "Remaining allowance" }));
  await overview.findByText(/Stale/);
  expect(overview.getByText("No reading")).toBeDefined();
});
