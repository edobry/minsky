import { interceptDrivePosts } from "../test-utils/drive-post";
import { stubProjectsRoute, TEST_PROJECTS } from "../lib/test-support/projects";
import { ProjectProvider } from "../lib/project-context";
import { describe, test, expect, afterEach, beforeEach } from "bun:test";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClientProvider } from "@tanstack/react-query";
import { createTestQueryClient } from "../test-utils/query-client";
import { AgentsPage } from "./AgentsPage";

describe("Agents page launch", () => {
  let original: typeof globalThis.fetch;
  beforeEach(async () => {
    original = globalThis.fetch;
    stubProjectsRoute();

    const client = createTestQueryClient({ gcTime: 0, disableMutationRetry: true });
    client.setQueryDefaults(["agents"], { enabled: false });
    client.setQueryDefaults(["asks"], { enabled: false });
    render(
      <QueryClientProvider client={client}>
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
    await waitFor(() =>
      expect(client.getQueryData<typeof TEST_PROJECTS>(["projects"])).toEqual(TEST_PROJECTS)
    );
  });
  afterEach(() => {
    cleanup();
    globalThis.fetch = original;
  });
  test("the existing click starts the default drive", async () => {
    using capture = interceptDrivePosts();
    fireEvent.click(screen.getByRole("button", { name: "New conversation" }));
    await waitFor(() => expect(screen.getByText("Drive destination")).toBeDefined());
    expect(capture.posts).toEqual([{}]);
  });
  test("Codex can be retried from the initiating button after a pre-spawn refusal", async () => {
    const message = "Check the Cockpit service PATH for Bun and retry.";
    using capture = interceptDrivePosts(message);
    const start = () => {
      fireEvent.click(screen.getByRole("button", { name: "Choose subscription" }));
      fireEvent.click(screen.getByRole("button", { name: "Codex" }));
    };
    start();
    await waitFor(() => expect(screen.queryByText(message)).not.toBeNull());
    expect(screen.queryByText("Drive destination")).toBeNull();
    start();
    await waitFor(() => expect(screen.getByText("Drive destination")).toBeDefined());
    const route = { harnessKind: "codex", authMode: "subscription" };
    expect(capture.posts).toEqual([route, route]);
  });
  test("Codex uses the same destination with an explicit subscription", async () => {
    using capture = interceptDrivePosts();
    fireEvent.click(screen.getByRole("button", { name: "Choose subscription" }));
    fireEvent.click(screen.getByRole("button", { name: "Codex" }));
    await waitFor(() => expect(screen.getByText("Drive destination")).toBeDefined());
    expect(capture.posts).toEqual([{ harnessKind: "codex", authMode: "subscription" }]);
  });
});

test("the scoped drive interceptor passes unrelated requests through and restores fetch", async () => {
  const original = globalThis.fetch;
  {
    using capture = interceptDrivePosts();
    expect(globalThis.fetch).toBe(original);
    const response = await fetch("data:text/plain,unrelated");
    expect(await response.text()).toBe("unrelated");
    expect(capture.posts).toEqual([]);
  }
  expect(globalThis.fetch).toBe(original);
});
