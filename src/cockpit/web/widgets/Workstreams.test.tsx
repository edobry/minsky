/**
 * Workstream card names, links and controls (mt#5659). Widths are measured in a
 * real browser by scripts/measure-cockpit-narrow-titles.ts.
 *
 * Run via: bun run test:components
 */
import { describe, test, expect, afterEach, mock } from "bun:test";
import { render, screen, cleanup, fireEvent } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { jsonResponse } from "../test-utils/query-client";
import { Workstreams } from "./Workstreams";

const originalFetch = global.fetch;

afterEach(() => {
  cleanup();
  global.fetch = originalFetch;
});

describe("Workstreams card", () => {
  test("keeps the titles, both links and the collapse control for a single project", () => {
    global.fetch = mock(async () =>
      jsonResponse({ asks: [], total: 0 })
    ) as unknown as typeof fetch;
    const data = {
      state: "ok" as const,
      payload: {
        workstreams: [
          {
            parentId: "mt#10",
            parentTitle: "Make the season report trustworthy",
            parentStatus: "IN-PROGRESS",
            children: [{ id: "mt#11", title: "Keep harvest totals correct", status: "BLOCKED" }],
            activeChildCount: 1,
            doneChildCount: 0,
            blockedChildCount: 1,
            lastActivityAt: null,
          },
        ],
      },
    };
    render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <MemoryRouter>
          <Workstreams data={data} />
        </MemoryRouter>
      </QueryClientProvider>
    );

    expect(screen.getByText("Make the season report trustworthy")).toBeDefined();
    expect(screen.getByRole("link", { name: "mt#10" }).getAttribute("href")).toBe("/tasks/mt%2310");
    const child = screen.getByText("Keep harvest totals correct").closest("a");
    expect(child?.getAttribute("href")).toBe("/tasks/mt%2311");
    expect(child?.textContent).toContain("BLOCKED");

    fireEvent.click(screen.getByRole("button", { name: "Collapse workstream" }));
    expect(screen.queryByText("Keep harvest totals correct")).toBeNull();
    expect(screen.getByRole("button", { name: "Expand workstream" })).toBeDefined();
  });
});
