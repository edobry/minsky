import { DriveRequestContext } from "../hooks/useStartDrivenSession";
import { ProjectProvider } from "../lib/project-context";
import { describe, test, expect, afterEach, beforeEach } from "bun:test";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClientProvider } from "@tanstack/react-query";
import { createTestQueryClient } from "../test-utils/query-client";
import { AgentsPage } from "./AgentsPage";

describe("Agents page launch", () => {
  let launches: unknown[];
  beforeEach(() => {
    launches = [];
    const client = createTestQueryClient({ gcTime: 0, disableMutationRetry: true });
    client.setDefaultOptions({ queries: { enabled: false } });
    render(
      <QueryClientProvider client={client}>
        <DriveRequestContext.Provider
          value={async (url, init) => {
            if (url !== "/api/driven-session" || init.method !== "POST")
              throw Error("Unexpected drive request");
            launches.push(JSON.parse(String(init.body)));
            return Response.json({ sessionId: "demo", cwd: "/repo" });
          }}
        >
          <MemoryRouter>
            <ProjectProvider>
              <Routes>
                <Route path="/" element={<AgentsPage />} />
                <Route path="/driven/demo" element={<div>Drive destination</div>} />
              </Routes>
            </ProjectProvider>
          </MemoryRouter>
        </DriveRequestContext.Provider>
      </QueryClientProvider>
    );
  });
  afterEach(() => {
    cleanup();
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
