import { afterEach, beforeEach } from "bun:test";
import { cleanup, render } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { stopFakeClock } from "../test-utils/fake-clock";
import { createTestQueryScope } from "../test-utils/query-client";
import { TabsProvider } from "../lib/tabs";
import type { AskItem } from "../widgets/AskDetail";
import { AskPage } from "./AskPage";

export function makeAsk(overrides: Partial<AskItem> = {}): AskItem {
  return {
    id: "0147caa5-e208-4fac-9b1c-0479787a9a24",
    kind: "direction.decide",
    state: "suspended",
    title: "Calibration-review disposition",
    question: "Which disposition should the calibration review take?",
    requestor: "agent",
    routingTarget: "operator",
    createdAt: "2026-07-08T03:18:00.000Z",
    suspendedAt: "2026-07-08T03:18:05.000Z",
    windowMissedCount: 0,
    metadata: {},
    ...overrides,
  };
}

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

export function setupAskPageTests() {
  const queries = createTestQueryScope();
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(async () => {
    cleanup();
    stopFakeClock();
    await queries.clear();
    globalThis.fetch = originalFetch;
  });

  function renderAskPage(
    askId: string,
    queryClient = queries.create({ gcTime: 0, disableMutationRetry: true }),
    rereadMs?: number
  ) {
    return render(
      <MemoryRouter initialEntries={[`/ask/${askId}`]}>
        <QueryClientProvider client={queryClient}>
          <TabsProvider>
            <Routes>
              <Route path="/ask/:id" element={<AskPage rereadMs={rereadMs} />} />
            </Routes>
          </TabsProvider>
        </QueryClientProvider>
      </MemoryRouter>
    );
  }

  return { queries, renderAskPage };
}
