import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactElement } from "react";
import { ConductorPage } from "./ConductorPage";
import type { ClaudeFetch } from "../lib/conductor-claude";

function renderPage(page: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>{page}</QueryClientProvider>);
}

afterEach(cleanup);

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

test("drops expired advice and keeps the observed evidence without an empty chart", async () => {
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
  expect(screen.getByRole("status").textContent).toContain("1 run fits");
  time += 90000;
  fireEvent(document, new Event("visibilitychange"));
  expect(screen.getByRole("status").textContent).toContain("Fit unknown");
  expect(screen.getByText("48% last seen")).toBeDefined();
  expect(screen.queryByText("Research runs")).toBeNull();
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
  expect(screen.getByText(/No known renewals/)).toBeDefined();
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

const usable = (at: number) => async (): Promise<ClaudeFetch> => ({
  status: "ok",
  text: claudeText(at),
});

test("loads the Claude limits on open without any paste and hides the example", async () => {
  renderPage(<ConductorPage loadClaude={usable(CLAUDE_NOW)} now={() => CLAUDE_NOW} />);
  expect(await screen.findByText(/Fable accounts for about 5 of the 40/)).toBeDefined();
  expect(screen.queryByText("Example only")).toBeNull();
  expect(screen.getByText(/Claude: observed/)).toBeDefined();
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

test("labels an old reading out of date with its observed time, expiring while open", async () => {
  let time = CLAUDE_NOW;
  renderPage(<ConductorPage loadClaude={usable(CLAUDE_NOW)} now={() => time} />);
  await screen.findByText(/Claude: observed/);
  expect(screen.queryByText("Out of date")).toBeNull();
  time += 90000;
  fireEvent(document, new Event("visibilitychange"));
  expect((await screen.findAllByText("Out of date")).length).toBeGreaterThan(1);
  expect(screen.getByText(/Claude: observed/)).toBeDefined();
  expect(screen.getByText(/not used for planning/)).toBeDefined();
});

test("a Codex import leaves the loaded Claude rows alone and works when Claude is unavailable", async () => {
  const at = CLAUDE_NOW;
  renderPage(<ConductorPage loadClaude={usable(at)} now={() => at} />);
  await screen.findByText(/Claude: observed/);
  const codex = JSON.stringify({
    kind: "assessment",
    provider: "openai",
    assessedAt: at,
    collection: { status: "collected" },
    observations: [
      {
        allowance: { limitId: "codex", scope: "none", durationMinutes: 10080 },
        observedAt: at,
        expiresAt: at + 90000,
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
  fireEvent.paste(screen.getByLabelText("Paste local reading"), {
    clipboardData: { getData: () => codex },
  });
  expect(await screen.findByText(/Codex: observed/)).toBeDefined();
  expect(screen.getByText(/Claude: observed/)).toBeDefined();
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
  const codex = JSON.stringify({
    kind: "assessment",
    provider: "openai",
    assessedAt: at,
    collection: { status: "collected" },
    observations: [
      {
        allowance: { limitId: "codex", scope: "none", durationMinutes: 10080 },
        observedAt: at,
        expiresAt: at + 90000,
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
  fireEvent.paste(screen.getByLabelText("Paste local reading"), {
    clipboardData: { getData: () => codex },
  });
  expect(await screen.findByText(/Codex: observed/)).toBeDefined();
  expect(screen.queryByText("Example only")).toBeNull();
  expect(screen.getByText(/isn’t signed in/)).toBeDefined();
});

test("a late automatic response never replaces a Claude reading the user imported", async () => {
  let release: (value: ClaudeFetch) => void = () => {};
  const late = new Promise<ClaudeFetch>((resolve) => {
    release = resolve;
  });
  renderPage(<ConductorPage loadClaude={() => late} now={() => CLAUDE_NOW} />);
  fireEvent.paste(screen.getByLabelText("Paste local reading"), {
    clipboardData: { getData: () => claudeText(CLAUDE_NOW, { explanation: "manual" }) },
  });
  await screen.findByText(/Claude: observed/);
  release({ status: "ok", text: claudeText(CLAUDE_NOW + 1000) });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const stamps = screen.getAllByText(/Claude: observed/);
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
  let sawExample = false;
  const observer = new MutationObserver(() => {
    if (document.body.textContent?.includes("Example only")) sawExample = true;
  });
  observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  renderPage(<ConductorPage loadClaude={usable(CLAUDE_NOW)} now={() => CLAUDE_NOW} />);
  await screen.findByText(/Fable accounts for about 5 of the 40/);
  await new Promise((resolve) => setTimeout(resolve, 20));
  observer.disconnect();
  expect(sawExample).toBe(false);
  expect(document.body.textContent).not.toContain("Only imported readings");
});

test("clearing imports keeps the automatically loaded Claude reading", async () => {
  renderPage(<ConductorPage loadClaude={usable(CLAUDE_NOW)} now={() => CLAUDE_NOW} />);
  await screen.findByText(/Claude: observed/);
  expect(screen.queryByRole("button", { name: "Clear imported readings" })).toBeNull();
  fireEvent.paste(screen.getByLabelText("Paste local reading"), {
    clipboardData: {
      getData: () =>
        JSON.stringify({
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
        }),
    },
  });
  await screen.findByText(/Codex: observed/);
  fireEvent.click(screen.getByRole("button", { name: "Clear imported readings" }));
  expect(screen.queryByText(/Codex: observed/)).toBeNull();
  expect(screen.getByText(/Claude: observed/)).toBeDefined();
  expect(screen.queryByText("Example only")).toBeNull();
  expect(screen.queryByRole("button", { name: "Clear imported readings" })).toBeNull();
});

test("clearing a manual Claude import brings back the automatic reading, not the example", async () => {
  renderPage(<ConductorPage loadClaude={usable(CLAUDE_NOW)} now={() => CLAUDE_NOW} />);
  await screen.findByText(/Claude: observed/);
  fireEvent.paste(screen.getByLabelText("Paste local reading"), {
    clipboardData: { getData: () => claudeText(CLAUDE_NOW) },
  });
  fireEvent.click(await screen.findByRole("button", { name: "Clear imported readings" }));
  expect(screen.getByText(/Claude: observed/)).toBeDefined();
  expect(screen.queryByText("Example only")).toBeNull();
});
