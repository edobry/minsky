/**
 * RunDetail shows the question waiting on a run (mt#5808): on every tab of the
 * workspace page, and on a conversation page that resolves to a workspace.
 */
import { describe, test, expect, beforeEach, afterEach, mock } from "bun:test";
import { render, screen, cleanup, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { createTestQueryScope, jsonResponse } from "../test-utils/query-client";
import { RunDetail, type RunKeySpace } from "./RunDetail";

const SESSION = "10000000-0000-4000-8000-000000000001";
const CONVERSATION = "20000000-0000-4000-8000-000000000001";
const ASK_ID = "00000000-0000-4000-8000-000000000001";
const TITLE = "Should the ledger keep archived harvest records?";

const workspace = {
  session: {
    sessionId: SESSION,
    shortId: "ws#1",
    taskId: null,
    taskTitle: null,
    status: null,
    liveness: "healthy",
    agentId: null,
    branch: null,
    repoName: null,
    repoUrl: null,
    createdAt: null,
    lastActivityAt: null,
    lastCommitHash: null,
    lastCommitMessage: null,
    commitCount: null,
  },
  commits: [],
  pr: null,
};

let resolvedWorkspace: typeof workspace | null = workspace;
const originalFetch = globalThis.fetch;

beforeEach(() => {
  resolvedWorkspace = workspace;
  globalThis.fetch = mock(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "/api/asks") {
      return jsonResponse({
        asks: [{ id: ASK_ID, title: TITLE, parentSessionId: SESSION }],
        total: 1,
      });
    }
    if (url === `/api/agents/${SESSION}`) {
      return jsonResponse({ ...workspace, conversation: null, conversations: [] });
    }
    if (url === `/api/conversation/${CONVERSATION}/overview`) {
      return jsonResponse({
        agentSessionId: CONVERSATION,
        label: "An invented conversation",
        conversationMeta: {
          cwd: null,
          harness: "claude_code",
          startedAt: null,
          endedAt: null,
          turnCount: 0,
          relatedTaskIds: [],
          relatedPrNumbers: [],
          lastActivityAt: null,
          titleAttemptedAt: null,
        },
        workspace: resolvedWorkspace,
      });
    }
    const { pathname, searchParams } = new URL(url, "http://localhost");
    if (pathname === "/api/cockpit/context-inspector/snapshot") {
      return jsonResponse({ agentSessionId: searchParams.get("sessionId"), blocks: [] });
    }
    return jsonResponse({ error: "no fixture" }, false);
  }) as unknown as typeof globalThis.fetch;
});

const clients = createTestQueryScope();

afterEach(async () => {
  cleanup();
  await clients.clear();
  globalThis.fetch = originalFetch;
});

function renderRun(keySpace: RunKeySpace, id: string, path: string) {
  // Expiry timers with the default five-minute cache lifetime would outlive the test.
  const client = clients.create({ gcTime: 0 });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <RunDetail id={id} keySpace={keySpace} />
      </MemoryRouter>
    </QueryClientProvider>
  );
  return client;
}

async function expectNoticeAboveTabs() {
  const link = await screen.findByRole("link", { name: TITLE });
  expect(link.getAttribute("href")).toBe(`/ask/${ASK_ID}`);
  const tabs = screen.getByRole("tablist");
  expect(link.compareDocumentPosition(tabs) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
}

describe("RunDetail waiting question", () => {
  for (const suffix of ["", "/conversation", "/context"]) {
    test(`workspace page, ${suffix || "/overview"} tab: shown above the tabs`, async () => {
      renderRun("workspace", SESSION, `/agents/${SESSION}${suffix}`);
      await expectNoticeAboveTabs();
    });
  }

  test("conversation page that resolves to a workspace: shown", async () => {
    renderRun("conversation", CONVERSATION, `/conversation/${CONVERSATION}/overview`);
    await expectNoticeAboveTabs();
  });

  test("conversation page with no workspace: nothing", async () => {
    resolvedWorkspace = null;
    const client = renderRun(
      "conversation",
      CONVERSATION,
      `/conversation/${CONVERSATION}/overview`
    );
    await waitFor(() =>
      expect(client.getQueryState(["conversation-overview", CONVERSATION])?.status).toBe("success")
    );
    expect(screen.queryByRole("link", { name: TITLE })).toBeNull();
  });
});
