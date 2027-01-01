import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { createTestQueryScope, jsonResponse } from "../test-utils/query-client";
import { RunDetail } from "./RunDetail";

const WORKSPACE = "10000000-0000-4000-8000-100000000000";
const OWNER = "20000000-0000-4000-8000-100000000000";
const READER = "30000000-0000-4000-8000-100000000000";
const TASK_TITLE = "Calculate the correct tax for an invoice";
const owner = {
  state: "claimed",
  conversationId: "internal-invoice-owner",
  address: { agentSessionId: OWNER, harness: "codex", label: "Tax review" },
};
const linked = {
  sessionId: WORKSPACE,
  shortId: "ws#14",
  branch: "invoice-export",
  taskId: "mt#184",
  taskTitle: TASK_TITLE,
  agentId: "not-ownership-evidence",
};
const conversations = [
  { agentSessionId: OWNER, harness: "codex", label: "Tax review", startedAt: null },
  { agentSessionId: READER, harness: "claude_code", label: "Invoice export", startedAt: null },
];
const originalFetch = globalThis.fetch;
const originalEvents = globalThis.EventSource;

const clients = createTestQueryScope();

afterEach(async () => {
  cleanup();
  await clients.clear();
  globalThis.fetch = originalFetch;
  globalThis.EventSource = originalEvents;
});

function History() {
  const navigate = useNavigate();
  const { search } = useLocation();
  return (
    <>
      <output>{search}</output>
      <button onClick={() => navigate(-1)}>Go back</button>
    </>
  );
}

function openConversation(
  session: Record<string, unknown> | null,
  path = `/conversation/${READER}`,
  candidates = conversations,
  workspaceUnavailable = false
) {
  const client = clients.create({ gcTime: 0 });
  const workspace = session ? { session, commits: [], pr: null } : null;
  client.setQueryData(["workspace-detail", WORKSPACE], { ...workspace, conversations: candidates });
  for (const conversation of conversations) {
    client.setQueryData(["conversation-overview", conversation.agentSessionId], {
      agentSessionId: conversation.agentSessionId,
      label: conversation.label,
      conversationMeta: { harness: conversation.harness, relatedTaskIds: ["mt#999"] },
      workspace,
      workspaceUnavailable,
    });
  }
  const writes: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    if (method !== "GET") writes.push(String(input));
    if (String(input).includes("/api/asks")) return jsonResponse({ asks: [], total: 0 });
    const url = new URL(String(input), "http://localhost");
    if (url.pathname === "/api/cockpit/context-inspector/snapshot") {
      return jsonResponse({ agentSessionId: url.searchParams.get("sessionId"), blocks: [] });
    }
    return jsonResponse({ blocks: [] });
  }) as typeof globalThis.fetch;
  globalThis.EventSource = class extends EventTarget {
    close() {
      // The fixture never opens a network connection.
    }
  } as unknown as typeof EventSource;
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <History />
        <Routes>
          <Route
            path="/agents/:id/conversation"
            element={<RunDetail keySpace="workspace" id={WORKSPACE} />}
          />
          {conversations.map(({ agentSessionId }) => (
            <Route
              key={agentSessionId}
              path={`/conversation/${agentSessionId}`}
              element={
                <RunDetail key={agentSessionId} keySpace="conversation" id={agentSessionId} />
              }
            />
          ))}
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>
  );
  return {
    writes,
    updateCandidates(next: typeof conversations) {
      client.setQueryData(["workspace-detail", WORKSPACE], {
        ...workspace,
        session: { ...session, taskTitle: "First candidate changed" },
        conversations: next,
      });
    },
  };
}

const context = () => within(screen.getByRole("region", { name: "Conversation context" }));

describe("Conversation context", () => {
  test("the owner link keeps the reader, task and native conversation address distinct", () => {
    const { writes } = openConversation({ ...linked, taskOwner: owner });
    const header = context();
    expect(header.getByRole("link", { name: /mt#184.*Calculate/ }).getAttribute("href")).toBe(
      "/tasks/mt%23184"
    );
    expect(header.getByRole("link", { name: /invoice-export/ }).getAttribute("href")).toBe(
      `/agents/${WORKSPACE}`
    );
    const target = header.getByRole("link", { name: /Tax review/ });
    expect(target.getAttribute("href")).toBe(`/conversation/${OWNER}`);
    expect(header.getByText("Codex")).toBeDefined();
    expect(header.queryByText("This conversation")).toBeNull();
    fireEvent.click(target);
    expect(context().getByText("This conversation")).toBeDefined();
    expect(writes).toEqual([]);
  });

  test("Back restores a nondefault workspace conversation and its turn address", () => {
    const search = `?conversation=${READER}&turn=8`;
    const { writes } = openConversation(
      { ...linked, taskOwner: owner },
      `/agents/${WORKSPACE}/conversation${search}`
    );
    const readerAddress = () =>
      context()
        .getByRole("link", { name: /Current conversation/ })
        .getAttribute("href");
    expect(readerAddress()).toBe(`/conversation/${READER}`);
    fireEvent.click(context().getByRole("link", { name: /Tax review/ }));
    expect(context().getByText("This conversation")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Go back" }));
    expect(readerAddress()).toBe(`/conversation/${READER}`);
    expect(screen.getByText(search)).toBeDefined();
    expect(writes).toEqual([]);
  });

  test("the workspace link identifies the checkout even when branch names coincide", () => {
    openConversation(linked);
    const link = context().getByRole("link", { name: /ws#14.*invoice-export/ });
    expect(link.getAttribute("href")).toBe(`/agents/${WORKSPACE}`);
    expect(link.textContent).toContain("ws#14");
  });

  test("a legacy task with no claim data never inherits its workspace agent", () => {
    openConversation(linked);
    expect(context().getByText("Unavailable")).toBeDefined();
    expect(context().queryByText("Unclaimed")).toBeNull();
    expect(context().queryByText(linked.agentId)).toBeNull();
  });

  test("only an explicitly empty claim is unclaimed", () => {
    openConversation({ ...linked, taskOwner: { state: "unclaimed" } });
    expect(context().getByText("Unclaimed")).toBeDefined();
  });

  test("a claimed task without a verified destination offers no speculative link", () => {
    openConversation({ ...linked, taskOwner: { state: "unattributed" } });
    expect(context().getByText(/Claimed.*unknown/)).toBeDefined();
    expect(context().queryByRole("link", { name: /owner/i })).toBeNull();
  });

  test("an internal key alone is never put into a provider route", () => {
    openConversation({ ...linked, taskOwner: { ...owner, address: undefined } });
    expect(context().getByText(/Claimed/)).toBeDefined();
    expect(document.querySelector(`a[href*="${owner.conversationId}"]`)).toBeNull();
  });

  test("an untasked workspace keeps its address and ignores transcript mentions", () => {
    openConversation({ ...linked, shortId: null, branch: null, taskId: null, taskTitle: null });
    expect(context().getByText("No task linked")).toBeDefined();
    expect(context().queryByText("mt#999")).toBeNull();
    expect(context().getByRole("link").getAttribute("href")).toBe(`/agents/${WORKSPACE}`);
    expect(context().queryByText("Unclaimed")).toBeNull();
  });

  test("a different provider reusing the id cannot be presented as this conversation", () => {
    openConversation({
      ...linked,
      taskOwner: { ...owner, address: { ...owner.address, agentSessionId: READER } },
    });
    expect(context().queryByText("This conversation")).toBeNull();
    expect(context().getByText("Claimed · address unavailable")).toBeDefined();
    expect(context().queryByRole("link", { name: /Tax review/ })).toBeNull();
  });

  test("a disappeared workspace selection cannot silently select a sibling", () => {
    openConversation(linked, `/agents/${WORKSPACE}/conversation?conversation=removed`);
    expect(screen.getByText(/selected conversation is unavailable/)).toBeDefined();
    expect(screen.queryByRole("link", { name: /Current conversation/ })).toBeNull();
    expect(screen.getByRole("combobox", { name: "Conversation" })).toBeDefined();
  });

  test("a removed selection can be replaced even if only one candidate remains", () => {
    openConversation(
      linked,
      `/agents/${WORKSPACE}/conversation?conversation=removed`,
      conversations.slice(1)
    );
    expect(screen.getByText(/selected conversation is unavailable/)).toBeDefined();
    expect(screen.queryByRole("link", { name: /Current conversation/ })).toBeNull();
    expect(screen.getByRole("combobox", { name: "Conversation" })).toBeDefined();
  });

  test("refreshing a workspace in another order cannot redirect the reader", async () => {
    const { updateCandidates } = openConversation(
      linked,
      `/agents/${WORKSPACE}/conversation?turn=5`
    );
    const current = () => context().getByRole("link", { name: /Current conversation/ });
    expect(current().getAttribute("href")).toBe(`/conversation/${OWNER}`);
    updateCandidates([...conversations].reverse());
    await waitFor(() => expect(screen.getByText("First candidate changed")).toBeDefined());
    expect(current().getAttribute("href")).toBe(`/conversation/${OWNER}`);
  });

  test("a known claim time remains available without exposing an anonymous actor", () => {
    const claimedAt = "2026-12-28T17:12:31.000Z";
    openConversation({ ...linked, taskOwner: { state: "unattributed", claimedAt } });
    const time = context().getByTitle(claimedAt);
    expect(time.getAttribute("datetime")).toBe(claimedAt);
    expect(time.textContent).not.toContain(claimedAt);
    expect(context().getByText(/Claimed.*unknown/)).toBeDefined();
  });

  test("the original title stays available when a long task link is shortened visually", () => {
    const title = "Calculate the correct tax for an invoice ".repeat(12).trim();
    openConversation({ ...linked, taskTitle: title });
    const task = context().getByRole("link", { name: /mt#184/ });
    expect(task.getAttribute("title")).toBe(title);
    expect(task.textContent).toContain(title);
  });

  test("a task field missing from the response cannot be treated as an untasked workspace", () => {
    openConversation({ sessionId: WORKSPACE, branch: linked.branch });
    expect(context().getByText("Task unavailable")).toBeDefined();
    expect(context().queryByText("No task linked")).toBeNull();
    expect(context().getByRole("link", { name: /invoice-export/ })).toBeDefined();
  });

  test("a missing owner key cannot produce a destination from an address alone", () => {
    openConversation({ ...linked, taskOwner: { ...owner, conversationId: "" } });
    expect(context().getByText("Unavailable")).toBeDefined();
    expect(context().queryByRole("link", { name: /Tax review/ })).toBeNull();
  });

  test("a conflicting destination is unavailable even when the reader has a third identity", () => {
    const conflicting = conversations.map((conversation) =>
      conversation.agentSessionId === OWNER
        ? { ...conversation, harness: "claude_code" }
        : conversation
    );
    openConversation(
      { ...linked, taskOwner: owner },
      `/agents/${WORKSPACE}/conversation?conversation=${READER}`,
      conflicting
    );
    expect(context().queryByRole("link", { name: /Tax review/ })).toBeNull();
    expect(context().getByText("Claimed · address unavailable")).toBeDefined();
    expect(
      context()
        .getByRole("link", { name: /Current conversation/ })
        .getAttribute("href")
    ).toBe(`/conversation/${READER}`);
  });

  test("a failed lookup is not an unlinked workspace and keeps the transcript tab", () => {
    openConversation(null, `/conversation/${READER}`, conversations, true);
    const workspace = context().getByText("Workspace").parentElement;
    expect(workspace?.textContent).toContain("Unavailable");
    expect(context().queryByText("No workspace found")).toBeNull();
    expect(screen.getByRole("tab", { name: "conversation" }).getAttribute("aria-selected")).toBe(
      "true"
    );
  });

  test("an unresolved workspace leaves the conversation available", () => {
    openConversation(null);
    expect(context().getByText("No workspace found")).toBeDefined();
    expect(context().queryByRole("link", { name: /mt#/ })).toBeNull();
    // The existing tab uses its lowercase route label as the accessible name.
    expect(screen.getByRole("tab", { name: "conversation" }).getAttribute("aria-selected")).toBe(
      "true"
    );
  });
});
