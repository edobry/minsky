import { ProjectProvider } from "../lib/project-context";
import { describe, test, expect, afterEach, beforeEach } from "bun:test";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClientProvider } from "@tanstack/react-query";
import { createTestQueryClient } from "../test-utils/query-client";
import { AgentsPage } from "./AgentsPage";

describe("Agents page launch", () => {
  let originalFetch: typeof globalThis.fetch;
  let launches: unknown[];
  beforeEach(() => {
    launches = [];
    originalFetch = globalThis.fetch;
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      if (url === "/api/driven-session" && init?.method === "POST") {
        launches.push(JSON.parse(String(init.body)));
        return Response.json({ sessionId: "demo", cwd: "/repo" });
      }
      if (String(url).includes("/api/projects")) return Response.json([]);
      return Response.json({ payload: { agents: [], totalCount: 0 } });
    }) as unknown as typeof globalThis.fetch;
    render(
      <QueryClientProvider
        client={createTestQueryClient({ gcTime: 0, disableMutationRetry: true })}
      >
        <MemoryRouter>
          <ProjectProvider>
            <Routes>
              <Route path="/" element={<AgentsPage />} />
              <Route path="/driven/demo" element={<div>Drive destination</div>} />
            </Routes>
          </ProjectProvider>
        </MemoryRouter>
      </QueryClientProvider>
    );
  });
  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
  });
  test("the existing click starts the default drive", async () => {
    fireEvent.click(screen.getByRole("button", { name: "New conversation" }));
    await waitFor(() => expect(screen.getByText("Drive destination")).toBeDefined());
    expect(launches).toEqual([{}]);
  });
  test("Codex uses the same destination with an explicit subscription", async () => {
    fireEvent.click(screen.getByRole("button", { name: "Choose subscription" }));
    fireEvent.click(screen.getByRole("button", { name: "Codex" }));
    await waitFor(() => expect(screen.getByText("Drive destination")).toBeDefined());
    expect(launches).toEqual([{ harnessKind: "codex", authMode: "subscription" }]);
  });
});
