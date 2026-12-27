/**
 * An addressed turn that lives on an UNFETCHED page (mt#5358).
 *
 * mt#4263 made the snapshot fetch tail-first and paged: the first request
 * returns the newest page, and older turns arrive only as the reader scrolls
 * up. Turn addresses (`?turn=N`, mt#3791) resolve against the blocks the client
 * holds, so an address older than the first page found nothing and rendered
 * "turn N not found" for a turn the server has. The fetcher now pages back to
 * the addressed turn before handing the thread over.
 *
 * These drive the real `ConversationFetcher` through the `{ sessionId }` prop,
 * with `fetch` stubbed to serve two pages of one 100-turn conversation.
 */
import { describe, test, expect, afterEach, beforeEach, mock } from "bun:test";
import { render, screen, cleanup, waitFor, fireEvent } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { passTime, startFakeClock, stopFakeClock } from "../test-utils/fake-clock";
import { ConversationView } from "./ConversationView";
import type {
  SessionContextSnapshot,
  SessionContextSnapshotBlock,
} from "@minsky/domain/context/types";
import type { ConversationId } from "@minsky/domain/ids";

const CONVERSATION = "conv-address-paging" as ConversationId;
const TOTAL = 100;
const PAGE = 50;

function turnBlock(i: number): SessionContextSnapshotBlock {
  const role = i % 2 === 0 ? "user" : "assistant";
  return {
    id: `block-${i}`,
    type: role === "user" ? "user-prompt" : "assistant-text",
    source: "observed",
    content: { role, content: `turn-${i} body` },
    timestamp: new Date(Date.UTC(2026, 5, 10, 12, 0, i)).toISOString(),
    turnIndex: i,
    rawJsonlType: role,
  };
}

/** One page of the conversation: turns `[from, from + PAGE)`. */
function page(from: number): SessionContextSnapshot {
  const blocks: SessionContextSnapshotBlock[] = [];
  for (let i = from; i < from + PAGE; i++) blocks.push(turnBlock(i));
  return {
    agentSessionId: CONVERSATION,
    harness: "claude_code",
    blocks,
    assembledAt: "2026-06-10T12:00:00.000Z",
    window: {
      totalTurns: TOTAL,
      returnedTurns: PAGE,
      oldestTurnIndex: from,
      nextBefore: from > 0 ? from : null,
      hasMore: from > 0,
    },
  };
}

/** The `before` cursor of every snapshot request made, `null` for the tail page. */
let snapshotCursors: Array<string | null> = [];
let originalFetch: typeof globalThis.fetch;

// Rendering a page of 50 turns, twice, is a second of work on a busy machine, and `waitFor` gives up
// after one second. On the fake clock that second is counted in steps of the page's own work.
beforeEach(startFakeClock);

beforeEach(() => {
  snapshotCursors = [];
  originalFetch = globalThis.fetch;
  globalThis.fetch = mock((input: string) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname === "/api/cockpit/context-inspector/snapshot") {
      const before = url.searchParams.get("before");
      snapshotCursors.push(before);
      const body = page(before === null ? TOTAL - PAGE : Number(before) - PAGE);
      return Promise.resolve(
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      );
    }
    // Auxiliary fetches (entity index, live tail) degrade to empty on a 404.
    return Promise.resolve(new Response("Not found", { status: 404 }));
  }) as unknown as typeof globalThis.fetch;
});

afterEach(() => {
  cleanup();
  stopFakeClock();
  globalThis.fetch = originalFetch;
});

function renderFetching(turnIndex?: number, onNotFound?: () => void) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ConversationView
        sessionId={CONVERSATION}
        turnTarget={turnIndex === undefined ? undefined : { turnIndex }}
        onNotFound={onNotFound}
      />
    </QueryClientProvider>
  );
}

describe("ConversationView — addressed turn on an unfetched page (mt#5358)", () => {
  test("pages back to the addressed turn instead of reporting it not found", async () => {
    renderFetching(10);
    await waitFor(() => expect(screen.getByText("turn-10 body")).toBeDefined());
    expect(screen.queryByTestId("turn-address-unresolved")).toBeNull();
    expect(snapshotCursors).toEqual([null, String(TOTAL - PAGE)]);
  });

  test("an address already on the first page fetches nothing more", async () => {
    renderFetching(75);
    await waitFor(() => expect(screen.getByText("turn-75 body")).toBeDefined());
    expect(snapshotCursors).toEqual([null]);
  });

  test("with no address, only the tail page is fetched", async () => {
    renderFetching();
    await waitFor(() => expect(screen.getByText("turn-99 body")).toBeDefined());
    expect(snapshotCursors).toEqual([null]);
  });
});

describe("ConversationView — a FAILED older page while paging to an address (PR #3929 R1)", () => {
  test("stops after one failed request and offers an explicit retry", async () => {
    let failOlder = true;
    globalThis.fetch = mock((input: string) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/api/cockpit/context-inspector/snapshot") {
        const before = url.searchParams.get("before");
        snapshotCursors.push(before);
        // 400: a status `snapshotRetry` refuses to retry, so any further
        // request is the effect looping, not the query's own retry policy.
        if (before !== null && failOlder) {
          return Promise.resolve(new Response("bad", { status: 400 }));
        }
        const body = page(before === null ? TOTAL - PAGE : Number(before) - PAGE);
        return Promise.resolve(
          new Response(JSON.stringify(body), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          })
        );
      }
      return Promise.resolve(new Response("Not found", { status: 404 }));
    }) as unknown as typeof globalThis.fetch;

    renderFetching(10);
    await waitFor(() => expect(screen.getByTestId("turn-address-page-failed")).toBeDefined());
    // Give a looping effect time to show itself before asserting it did not.
    await passTime(300);
    expect(snapshotCursors).toEqual([null, String(TOTAL - PAGE)]);

    failOlder = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.getByText("turn-10 body")).toBeDefined());
    expect(snapshotCursors).toEqual([null, String(TOTAL - PAGE), String(TOTAL - PAGE)]);
  });
});

describe("ConversationView — an older-page 404 is not a missing conversation (PR #3929 R2)", () => {
  test("shows the retry panel and never reports the conversation not found", async () => {
    globalThis.fetch = mock((input: string) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/api/cockpit/context-inspector/snapshot") {
        const before = url.searchParams.get("before");
        snapshotCursors.push(before);
        if (before !== null) {
          return Promise.resolve(
            new Response(JSON.stringify({ error: "not found", code: "not_found" }), {
              status: 404,
              headers: { "Content-Type": "application/json" },
            })
          );
        }
        return Promise.resolve(
          new Response(JSON.stringify(page(TOTAL - PAGE)), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          })
        );
      }
      return Promise.resolve(new Response("Not found", { status: 404 }));
    }) as unknown as typeof globalThis.fetch;

    const onNotFound = mock(() => {});
    renderFetching(10, onNotFound);
    await waitFor(() => expect(screen.getByTestId("turn-address-page-failed")).toBeDefined());
    await passTime(200);
    expect(onNotFound).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Retry" })).toBeDefined();
  });

  test("a 404 on the FIRST page still reports the conversation not found", async () => {
    // The control: the gate must narrow not-found to the first page, not
    // remove it — mt#2769's tab pruning depends on this path.
    globalThis.fetch = mock(() =>
      Promise.resolve(
        new Response(JSON.stringify({ error: "not found", code: "not_found" }), {
          status: 404,
          headers: { "Content-Type": "application/json" },
        })
      )
    ) as unknown as typeof globalThis.fetch;

    const onNotFound = mock(() => {});
    renderFetching(undefined, onNotFound);
    await waitFor(() => expect(onNotFound).toHaveBeenCalled());
  });
});
