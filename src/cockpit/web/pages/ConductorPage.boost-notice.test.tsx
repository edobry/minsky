/**
 * The Conductor page's line about a usage boost that Claude Code announces (mt#5799).
 * Every reading and notice is made up, and the clock is injected.
 */
import { afterAll, afterEach, expect, test } from "bun:test";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ComponentProps } from "react";
// These assertions exercise the original detail tools at their new URL.
import { ConductorDetails } from "./conductor-page.fixtures";
import type { BoostNotice, ClaudeFetch } from "../lib/conductor-claude";
import { startFakeClock, stopFakeClock } from "../test-utils/fake-clock";

const NOW = Date.parse("2026-12-22T16:00:00Z");
const BOOST_END = Date.parse("2027-01-04T00:00:00Z");
const REFRESH_MS = 20;
const DATED = { kind: "dated", endsAt: BOOST_END, maxFactor: 2 } as const;
const ANY_NOTICE = /Claude is offering|Claude Code is showing/;
const STAMP = /Claude: last observed/;

const readingText = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    kind: "assessment",
    provider: "anthropic",
    assessedAt: NOW,
    collection: { status: "collected" },
    ...extra,
    observations: [
      {
        allowance: { limitId: "claude", scope: "all", durationMinutes: 10080 },
        share: null,
        observedAt: NOW,
        expiresAt: NOW + 90_000,
        resetAt: NOW + 86_400_000,
        freshness: "fresh",
        availability: "answered",
        applicability: "applies",
        reported: true,
        headroomPercent: 60,
        usedPercent: 40,
        demandPercentPoints: null,
        gaps: ["missing-demand"],
      },
    ],
  });

const answering = (notice?: BoostNotice) => async (): Promise<ClaudeFetch> => ({
  status: "ok",
  text: readingText(),
  ...(notice && { notice }),
});

function open(props: ComponentProps<typeof ConductorDetails>) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ConductorDetails
        loadGrok={null}
        loadAntigravity={null}
        loadCodex={null}
        loadPlan={null}
        now={() => NOW}
        {...props}
      />
    </QueryClientProvider>
  );
}

const zoneBefore = process.env.TZ;
afterEach(() => {
  cleanup();
  stopFakeClock();
  process.env.TZ = zoneBefore ?? "Etc/UTC";
});

// The last reader unmount queues its zero-delay query collection. Let it
// finish on the real clock before the file-level timer check.
afterAll(() => Bun.sleep(1));

const gone = () => waitFor(() => expect(screen.queryByText(ANY_NOTICE)).toBeNull());

// Keep both local offsets and the zone abbreviation on the shared 24-hour clock.
test.each([
  ["America/New_York", /until Jan 3(,| at) 19:00 EST\. Conductor/],
  ["America/Los_Angeles", /until Jan 3(,| at) 16:00 PST\. Conductor/],
])("a dated boost gives its end in the viewer's own zone: %s", async (zone, end) => {
  process.env.TZ = zone;
  open({ loadClaude: answering(DATED) });
  const line = await screen.findByText(ANY_NOTICE);
  expect(line.textContent).toMatch(end);
  expect(line.textContent).toMatch(/^Claude is offering up to 2x usage until /);
  expect(line.textContent).toEndWith(
    "Conductor hasn’t recorded it. Tell a chat whether your account has it."
  );
});

test("the line sits with the reading's own status, in small text and no warning colour", async () => {
  open({ loadClaude: answering(DATED) });
  const line = await screen.findByText(ANY_NOTICE);
  const status = line.closest("p");
  expect(status?.textContent).toMatch(/^Claude: last observed/);
  expect(status?.className).toContain("text-xs text-muted-foreground");
  expect(line.outerHTML).not.toContain("warn");
});

test("wording alone is quoted as plain text, without a request, markup or link", async () => {
  const text = '+50% <b>weekly</b> <a href="https://example.com">limits</a> https://example.com';
  open({ loadClaude: answering({ kind: "wording", text }) });
  const line = await screen.findByText(ANY_NOTICE);
  expect(line.textContent).toBe(`Claude Code is showing: “${text}”`);
  expect(line.querySelector("a, b")).toBeNull();
  expect(line.outerHTML).not.toContain("warn");
});

test("only the host supplies a notice even when the reading embeds a different offer", async () => {
  open({ loadClaude: answering() });
  await screen.findByText(STAMP);
  expect(screen.queryByText(ANY_NOTICE)).toBeNull();
  cleanup();

  open({
    loadClaude: async () => ({
      status: "ok",
      notice: DATED,
      text: readingText({ notice: { kind: "wording", text: "fake offer" } }),
    }),
  });
  await screen.findByText(ANY_NOTICE);
  expect(screen.getByText(ANY_NOTICE).textContent).toContain("2x");
  expect(screen.queryByText(/fake offer/)).toBeNull();
  cleanup();

  open({ loadClaude: null });
  // The empty state explains why estimates are unavailable even if Antigravity has data.
  expect(screen.getByText("Workload estimates need a Claude or Codex reading.")).toBeDefined();
  expect(screen.queryByText(ANY_NOTICE)).toBeNull();
});

test("the line goes when the reading fails, when it is decided and when the boost ends", async () => {
  startFakeClock();
  let time = NOW;
  let load = answering(DATED);
  open({ loadClaude: () => load(), now: () => time, refreshMs: REFRESH_MS });
  await screen.findByText(ANY_NOTICE);

  load = async () => ({ status: "unavailable", reason: "network" });
  await gone();
  // The last balances stay, so it is the notice that went and not the page.
  expect(screen.getByText(STAMP)).toBeDefined();

  load = answering(DATED);
  await screen.findByText(ANY_NOTICE);
  load = answering();
  await gone();

  load = answering(DATED);
  await screen.findByText(ANY_NOTICE);
  time = BOOST_END;
  await gone();
});
