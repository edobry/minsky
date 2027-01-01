import { afterEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { onlineManager, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { createTestQueryScope, jsonResponse } from "../test-utils/query-client";
import { RunDetail } from "./RunDetail";

const reader = "20000000-0000-4000-8000-400000000000";
const sibling = "30000000-0000-4000-8000-400000000000";
const tax = {
  id: "ask-tax",
  shortId: "ask#18",
  title: "Round tax per line or per order?",
  question: "How should the invoice total be rounded?",
  routingTarget: "operator",
};
const review = {
  id: "ask-review",
  shortId: "ask#19",
  title: "Check the invoice",
  question: "Which totals still need review?",
  routingTarget: "reviewer",
};
const originalFetch = globalThis.fetch;
const originalEvents = globalThis.EventSource;
const originalOnline = onlineManager.isOnline();

const queries = createTestQueryScope();

afterEach(async () => {
  cleanup();
  await queries.clear();
  onlineManager.setOnline(originalOnline);
  globalThis.fetch = originalFetch;
  globalThis.EventSource = originalEvents;
});

function openReader(asks = [tax, review], post?: Promise<Response>) {
  const client = queries.create({ gcTime: 0, disableMutationRetry: true });
  // Match the app cache lifetime so a short outage cannot rely on an already stale result.
  client.setQueryDefaults(["asks"], { staleTime: 30_000 });
  const workspace = {
    session: { sessionId: "workspace", taskId: "mt#184", taskTitle: "Check the invoice tax" },
  };
  const state = {
    asks,
    incomplete: false,
    unavailable: false,
    answered: false,
    target: "operator",
  };
  const reads: string[] = [];
  const writes: { url: string; body: string }[] = [];
  for (const id of [reader, sibling]) {
    client.setQueryData(["conversation-overview", id], {
      agentSessionId: id,
      label: "Invoice totals",
      conversationMeta: { harness: "claude_code", relatedTaskIds: ["mt#184"] },
      workspace,
    });
  }
  globalThis.EventSource = class extends EventTarget {
    close() {
      // The fixture never opens a network connection.
    }
  } as unknown as typeof EventSource;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if ((init?.method ?? "GET") !== "GET") {
      writes.push({ url, body: String(init?.body) });
      if (post) return post;
      state.asks = state.asks.filter((a) => a.id !== tax.id);
      state.answered = true;
      return jsonResponse({});
    }
    reads.push(url);
    if (url.startsWith("/api/cockpit/context-inspector/snapshot?")) {
      return jsonResponse({ agentSessionId: url.includes(sibling) ? sibling : reader, blocks: [] });
    }
    if (url.endsWith("/overview")) {
      const agentSessionId = url.includes(sibling) ? sibling : reader;
      return jsonResponse({
        agentSessionId,
        label: "Invoice totals",
        conversationMeta: { harness: "claude_code", relatedTaskIds: ["mt#184"] },
        workspace,
      });
    }
    if (url === `/api/conversation/${reader}/waiting-asks`) {
      return jsonResponse({ asks: state.asks, incomplete: state.incomplete }, !state.unavailable);
    }
    if (url === `/api/conversation/${sibling}/waiting-asks`) {
      return jsonResponse({ asks: [review], incomplete: false });
    }
    if (url === "/api/asks/ask-tax")
      return jsonResponse({
        ask: {
          ...tax,
          kind: "direction.decide",
          state: state.answered ? "closed" : "suspended",
          requestor: "Claude",
          routingTarget: state.target,
          metadata: {},
          options: [
            { label: "Per line", value: "line" },
            { label: "Per order", value: "order" },
          ],
          createdAt: "2026-01-01T12:00:00Z",
          windowMissedCount: 0,
        },
      });
    return jsonResponse({ blocks: [], asks: [], total: 0 });
  }) as typeof globalThis.fetch;
  const wrapper = (id: string) => (
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/conversation/alias"]}>
        <RunDetail
          keySpace="conversation"
          id="alias"
          resolvedConversationId={id}
          chrome={<h1>Invoice totals</h1>}
          renderActiveConversationTail={() => (
            <textarea aria-label="Reply" defaultValue="Still editing" />
          )}
        />
      </MemoryRouter>
    </QueryClientProvider>
  );
  const { rerender } = render(wrapper(reader));
  return {
    state,
    reads,
    writes,
    switchReader: () => rerender(wrapper(sibling)),
    refresh: () => client.invalidateQueries({ queryKey: ["asks"] }),
  };
}

const waiting = (count: number) => screen.findByRole("button", { name: `Waiting on ${count}` });
const choose = async () => {
  fireEvent.click(await screen.findByRole("button", { name: tax.title }));
  fireEvent.click(await screen.findByRole("radio", { name: /Per line/ }));
  return screen.getByRole("button", { name: /^Send: .*Per line/ });
};

describe("waiting Asks in a conversation", () => {
  test("the count lists this reader’s questions by responder, with no action for others", async () => {
    const { writes, reads } = openReader();
    const trigger = await waiting(2);
    trigger.focus();
    fireEvent.click(trigger);
    const panel = await screen.findByRole("dialog", { name: "Waiting Asks" });
    const list = within(panel);
    expect(list.getAllByRole("heading").map((el) => el.textContent)).toEqual(
      expect.arrayContaining(["Needs you", "Waiting on others"])
    );
    expect(panel.textContent?.indexOf("Needs you")).toBeLessThan(
      panel.textContent?.indexOf("Waiting on others") ?? 0
    );
    // Show the responder with the short id, separately from the question.
    expect(list.getByText("Reviewer · ask#19")).toBeTruthy();
    const task = list.getByRole("link", { name: /mt#184.*Check the invoice tax/ });
    expect(task.getAttribute("href")).toBe("/tasks/mt%23184");
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(list.getByRole("button", { name: new RegExp(review.title) }));
    expect(list.getByText(review.question)).toBeTruthy();
    expect(list.queryByRole("radio")).toBeNull();
    expect(reads).not.toContain("/api/asks/ask-review");
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    expect(writes).toEqual([]);
  });

  test("uses the resolved address, never the shared task or a drive alias", async () => {
    const { switchReader, reads, writes } = openReader();
    await waiting(2);
    fireEvent.click(screen.getByRole("button", { name: tax.title }));
    await screen.findByRole("radio", { name: /Per order/ });
    switchReader();
    await waiting(1);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByText(tax.title)).toBeNull();
    expect(reads).not.toContain("/api/conversation/alias/waiting-asks");
    expect(writes).toEqual([]);
  });

  test("distinguishes a verified empty result, incomplete attribution and failed refresh", async () => {
    const { state, reads, refresh } = openReader([]);
    await waitFor(() => expect(reads).toContain(`/api/conversation/${reader}/waiting-asks`));
    expect(screen.queryByText(/Waiting on|Ask status unavailable/)).toBeNull();
    state.incomplete = true;
    await refresh();
    await screen.findByText("Ask status unavailable");
    state.asks = [tax];
    await refresh();
    await waiting(1);
    await screen.findByText("Some Asks may be missing");
    state.unavailable = true;
    await refresh();
    await screen.findByText(/Last known/);
    expect(screen.getByText(tax.title)).toBeTruthy();
  });

  test("choosing is inert, sending goes to the Ask once and leaves the ordinary reply intact", async () => {
    const { writes } = openReader();
    const send = await choose();
    expect(writes).toEqual([]);
    fireEvent.click(send);
    await waiting(1);
    expect(writes).toHaveLength(1);
    expect(writes[0]?.url).toBe("/api/asks/ask-tax/resolve");
    expect(writes[0]?.body).toContain("line");
    expect((screen.getByRole("textbox", { name: "Reply" }) as HTMLTextAreaElement).value).toBe(
      "Still editing"
    );
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  test.each(["answer", "withdrawal"])(
    "the final Ask returns focus to the conversation tab after %s",
    async (outcome) => {
      const { state, writes, refresh } = openReader([tax]);
      const tab = screen.getByRole("tab", { name: /conversation/i });
      const send = await choose();
      send.focus();
      if (outcome === "answer") {
        fireEvent.click(send);
      } else {
        state.asks = [];
        await refresh();
      }
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      await waitFor(() => expect(screen.queryByText(tax.title)).toBeNull());
      await waitFor(() => expect(document.activeElement === tab).toBe(true));
      expect(writes).toHaveLength(outcome === "answer" ? 1 : 0);
      expect(tab.getAttribute("aria-selected")).toBe("true");
    }
  );

  test("a second Ask arriving cannot steal keyboard focus from an answer in progress", async () => {
    const { state, writes, refresh } = openReader([tax]);
    const send = await choose();
    send.focus();
    expect(document.activeElement).toBe(send);
    state.asks = [{ ...tax, id: "another", title: "New first Ask" }, tax];
    await act(async () => {
      await refresh();
    });
    await waiting(2);
    expect(document.activeElement).toBe(send);
    expect(writes).toEqual([]);
  });

  test("withdrawal or resolution elsewhere removes the stale answer without dropping the other Ask", async () => {
    const { state, writes, refresh } = openReader();
    await choose();
    state.asks = [review];
    state.answered = true;
    await refresh();
    await waiting(1);
    expect(screen.queryByRole("button", { name: /^Send: / })).toBeNull();
    expect(screen.getByText(review.title)).toBeTruthy();
    expect(writes).toEqual([]);
  });

  test("a response elsewhere between selection and submission stops even the first post", async () => {
    const { state, writes } = openReader();
    const send = await choose();
    state.answered = true;
    state.asks = [review];
    fireEvent.click(send);
    await waiting(1);
    expect(writes).toEqual([]);
    expect(screen.queryByRole("button", { name: /^Send: / })).toBeNull();
  });

  test("a stale operator designation cannot enable an answer for a different recipient", async () => {
    const { state, reads, writes } = openReader([tax]);
    state.target = "policy";
    fireEvent.click(await screen.findByRole("button", { name: tax.title }));
    await waitFor(() => expect(reads).toContain("/api/asks/ask-tax"));
    await screen.findByText(/no longer needs your answer/i);
    expect(screen.queryByRole("radio")).toBeNull();
    expect(writes).toEqual([]);
  });

  test.each(["disconnect", "failed refresh"])(
    "a lost resolve reply stays visible across a %s and recovery",
    async (outage) => {
      const post = Promise.withResolvers<Response>();
      const { state, writes, refresh } = openReader([tax], post.promise);
      fireEvent.click(await choose());
      await waitFor(() => expect(writes).toHaveLength(1));
      if (outage === "disconnect") act(() => onlineManager.setOnline(false));
      else {
        state.unavailable = true;
        await refresh();
      }
      const panel = within(screen.getByRole("dialog"));
      await panel.findByText(/last known/i);
      const saving = panel.queryByText("Saving your response…");
      expect(panel.queryByRole("button", { name: /^Send: / })).toBeNull();
      post.reject(new TypeError("Failed to fetch"));
      const uncertain = /It is not known whether your response was saved/;
      await panel.findByText(uncertain);
      expect(saving).toBeTruthy();
      expect(panel.getByText(tax.question)).toBeTruthy();
      expect(panel.queryByRole("radio")).toBeNull();

      state.unavailable = false;
      act(() => onlineManager.setOnline(true));
      await refresh();
      await panel.findByRole("radio", { name: /Per line/ });
      expect(panel.getByText(uncertain)).toBeTruthy();
      expect(writes).toHaveLength(1);
    }
  );

  test("reconnecting rechecks a fresh list and dismisses a withdrawn Ask", async () => {
    const { state, reads, writes } = openReader([tax]);
    fireEvent.click(await waiting(1));
    const panel = within(await screen.findByRole("dialog"));
    const endpoint = `/api/conversation/${reader}/waiting-asks`;
    const count = () => reads.filter((url) => url === endpoint).length;
    const before = count();
    act(() => onlineManager.setOnline(false));
    await panel.findByText("Offline · last known");
    state.asks = [];
    act(() => onlineManager.setOnline(true));
    await waitFor(() => expect(count()).toBeGreaterThan(before));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.queryByText(tax.title)).toBeNull();
    expect(writes).toEqual([]);
  });

  test("going offline preserves the reading and returning never sends the chosen answer", async () => {
    const { writes } = openReader();
    await choose();
    act(() => onlineManager.setOnline(false));
    // Both the pinned reading and the open panel must identify stale data.
    await within(screen.getByRole("dialog")).findByText("Offline · last known");
    expect(screen.getByRole("status").textContent).toBe("Offline · last known");
    expect(screen.queryByRole("button", { name: /^Send: / })).toBeNull();
    expect(screen.getByRole("button", { name: tax.title })).toBeTruthy();
    expect(within(screen.getByRole("dialog")).getByText(tax.question)).toBeTruthy();
    act(() => onlineManager.setOnline(true));
    await waiting(2);
    expect(writes).toEqual([]);
  });
});
