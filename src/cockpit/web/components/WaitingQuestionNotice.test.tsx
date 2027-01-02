/**
 * WaitingQuestionNotice (mt#5808): which open asks it shows for a run, and
 * when it shows nothing.
 */
import { describe, test, expect, beforeEach, afterEach, mock } from "bun:test";
import { render, screen, cleanup, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { createTestQueryScope, jsonResponse } from "../test-utils/query-client";
import { WaitingQuestionNotice } from "./WaitingQuestionNotice";

const SESSION = "10000000-0000-4000-8000-000000000001";
const OTHER_SESSION = "10000000-0000-4000-8000-000000000002";
const FIRST = "Should the ledger keep archived harvest records?";
const SECOND = "Which relay region receives the overnight readings first?";

type FixtureAsk = { id: string; title: string; parentSessionId?: string };

function ask(n: number, title: string, parentSessionId: string = SESSION): FixtureAsk {
  return { id: `00000000-0000-4000-8000-00000000000${n}`, title, parentSessionId };
}

let asks: FixtureAsk[] = [];
let fails = false;
let requests = 0;
const queries = createTestQueryScope();
const originalFetch = globalThis.fetch;

beforeEach(() => {
  asks = [];
  fails = false;
  requests = 0;
  globalThis.fetch = mock(async () => {
    requests++;
    return fails ? jsonResponse({}, false) : jsonResponse({ asks, total: asks.length });
  }) as unknown as typeof globalThis.fetch;
});

afterEach(async () => {
  cleanup();
  await queries.clear();
  globalThis.fetch = originalFetch;
});

function renderNotice(
  sessionId: string | null = SESSION,
  shownInConversation: readonly string[] = []
) {
  const client = queries.create();
  const view = render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <WaitingQuestionNotice sessionId={sessionId} shownInConversation={shownInConversation} />
      </MemoryRouter>
    </QueryClientProvider>
  );
  return { client, ...view };
}

/** Wait until the asks query has answered, so an empty render means "nothing to show". */
async function settled(client: ReturnType<typeof queries.create>) {
  await waitFor(() => expect(client.getQueryState(["asks"])?.status).not.toBe("pending"));
}

describe("WaitingQuestionNotice", () => {
  test("shows one question's full title, linking to it", async () => {
    asks = [ask(1, FIRST)];
    renderNotice();
    const link = await screen.findByRole("link", { name: FIRST });
    expect(link.getAttribute("href")).toBe(`/ask/${ask(1, FIRST).id}`);
    expect(screen.getByText("A question is waiting on you")).toBeTruthy();
  });

  test("lists every question waiting on the run", async () => {
    asks = [ask(1, FIRST), ask(2, SECOND)];
    renderNotice();
    await screen.findByRole("link", { name: FIRST });
    expect(screen.getAllByRole("link").map((l) => l.getAttribute("href"))).toEqual(
      asks.map((a) => `/ask/${a.id}`)
    );
    expect(screen.getByText("2 questions are waiting on you")).toBeTruthy();
  });

  test("keeps a sibling’s question under Workspace without duplicating a conversation Ask", async () => {
    const first = ask(1, FIRST);
    asks = [first, ask(2, SECOND)];
    renderNotice(SESSION, [first.id]);
    await screen.findByRole("link", { name: SECOND });
    expect(screen.getByText("Workspace")).toBeTruthy();
    expect(screen.queryByRole("link", { name: FIRST })).toBeNull();
    expect(screen.getByText("A question is waiting on you")).toBeTruthy();
  });

  test("renders nothing when no question is open", async () => {
    const { client, container } = renderNotice();
    await settled(client);
    expect(container.innerHTML).toBe("");
  });

  test("ignores a question bound to a different run, or to none", async () => {
    asks = [ask(1, FIRST, OTHER_SESSION), { ...ask(2, SECOND), parentSessionId: undefined }];
    const { client, container } = renderNotice();
    await settled(client);
    expect(container.innerHTML).toBe("");
  });

  test("renders nothing while loading", () => {
    asks = [ask(1, FIRST)];
    const { container } = renderNotice();
    expect(container.innerHTML).toBe("");
  });

  test("renders nothing when the query fails", async () => {
    fails = true;
    const { client, container } = renderNotice();
    await waitFor(() => expect(client.getQueryState(["asks"])?.status).toBe("error"));
    expect(container.innerHTML).toBe("");
  });

  test("does not fetch before the run's workspace is known", () => {
    renderNotice(null);
    expect(requests).toBe(0);
  });

  test("goes away when the question has closed on the next refresh", async () => {
    asks = [ask(1, FIRST)];
    const { client, container } = renderNotice();
    await screen.findByRole("link", { name: FIRST });
    asks = [];
    await client.invalidateQueries({ queryKey: ["asks"] });
    await waitFor(() => expect(container.innerHTML).toBe(""));
  });
});
