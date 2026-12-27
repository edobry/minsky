/** SlowedJobsNotice (mt#5968): when it warns, and when it says nothing. */
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { createTestQueryClient, jsonResponse } from "../test-utils/query-client";
import { SlowedJobsNotice } from "./SlowedJobsNotice";

const REGION = "Slowed down by macOS";
const originalFetch = globalThis.fetch;
let health: Record<string, unknown> = {};
let reachable = true;
let requests = 0;

beforeEach(() => {
  health = {};
  reachable = true;
  requests = 0;
  globalThis.fetch = mock(async () => {
    requests++;
    return jsonResponse(health, reachable);
  }) as unknown as typeof globalThis.fetch;
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

function renderNotice() {
  render(
    <QueryClientProvider client={createTestQueryClient()}>
      <SlowedJobsNotice />
    </QueryClientProvider>
  );
}

async function expectNothing() {
  renderNotice();
  await waitFor(() => expect(requests).toBeGreaterThan(0));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(screen.queryByRole("region", { name: REGION })).toBeNull();
}

describe("SlowedJobsNotice", () => {
  test("names every slowed job and what to do", async () => {
    health = {
      launchJobs: { state: "slowed", slowed: ["Minsky Cockpit", "com.minsky.claude-bridge"] },
    };
    renderNotice();
    const notice = await screen.findByRole("region", { name: REGION });
    expect(notice.textContent).toContain(
      "macOS is slowing down Minsky Cockpit, com.minsky.claude-bridge"
    );
    expect(notice.textContent).toContain("ProcessType Interactive");
    // launchd keeps the settings a job was loaded with, so starting it again changes nothing.
    expect(notice.textContent).toContain("loaded again (launchctl bootout, then bootstrap)");
    expect(notice.textContent).not.toContain("has to be started again");
  });

  test("says nothing when no job is slowed down", async () => {
    health = { launchJobs: { state: "ok", slowed: [] } };
    await expectNothing();
  });

  test("says nothing when the jobs were not checked, or the server is older", async () => {
    health = { launchJobs: { state: "not-checked", slowed: [] } };
    await expectNothing();
    cleanup();
    health = {};
    await expectNothing();
  });

  test("says nothing when the server does not answer", async () => {
    reachable = false;
    await expectNothing();
  });
});
