/**
 * MessagesPage tests (mt#4874).
 *
 * The cases that matter here are the ones where the page must NOT render a
 * plausible-looking nothing:
 *
 * - a live query failure must be visibly an error, never an empty feed (this
 *   corner of the cockpit rendered healthy zeros for five weeks while every
 *   query under it threw — mt#2076 / mt#2757);
 * - an empty feed must still state its coverage limits, because an operator
 *   looking at one is exactly the person who cannot tell "no traffic" from "no
 *   coverage";
 * - an unpaired send must read as "no delivery record found" and must not be
 *   totalled into an undelivered count.
 *
 * Run via: bun run test:components
 */
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import userEvent from "@testing-library/user-event";
import { passTime, startFakeClock, stopFakeClock } from "../test-utils/fake-clock";
import { render, screen, cleanup, waitFor, fireEvent } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { ProjectProvider } from "../lib/project-context";
import { MessagesPage } from "./MessagesPage";
import type { MessagesPayload } from "../../widgets/messages";
import type { PeerMessageFeedEntry } from "@minsky/domain/transcripts/peer-message-correlation";

import { projectPeerNetwork } from "@minsky/domain/transcripts/peer-network-projection";
import { decodePeerHistory } from "@minsky/domain/transcripts/peer-message-history";
const PROJECT = "11111111-1111-4111-8111-111111111111";
const A = "22222222-2222-4222-8222-222222222222";
const B = "33333333-3333-4333-8333-333333333333";
const CUTOFF = "2026-12-26T19:52:03.000Z";
const RECEIVED = "2026-12-26T19:42:56.000Z";
const ITEM = "fco_" + "z".repeat(36);
const native = { kind: "codex", senderId: A, recipientId: B, itemId: ITEM, receivedAt: RECEIVED };
const mailbox = {
  kind: "antigravity",
  requestId: Date.parse(RECEIVED) + 465 + "-abcd1234",
  senderId: A,
  senderApp: "claude",
  recipientId: B,
  step: 31,
  receivedAt: RECEIVED,
  acceptedAt: "2026-12-26T19:42:56.919Z",
};
const manifest = { version: 1, projectId: PROJECT, cutoff: CUTOFF, receipts: [native, mailbox] };

function audit(available = true) {
  const { messages, attempts } = decodePeerHistory(manifest, PROJECT);
  return projectPeerNetwork(
    messages.map((m, i) => ({ message: m, attempt: attempts[i] ?? null })),
    available ? [{ id: A, projectId: PROJECT, harness: "claude_code", title: "Alpha" }] : []
  );
}

const originalFetch = global.fetch;
const requests: string[] = [];

// Keep the map's layout frame and query timers local to each render.
beforeEach(startFakeClock);

afterEach(() => {
  cleanup();
  requests.length = 0;
  stopFakeClock();
  global.fetch = originalFetch;
});

function mockWidgetData(
  response: { state: "ok"; payload: MessagesPayload } | { state: "degraded"; reason: string }
) {
  global.fetch = (async (url: string) => {
    if (String(url).startsWith("/api/widget/messages/data")) {
      requests.push(String(url));
      return { ok: true, json: async () => response } as Response;
    }
    // Every other request (the entity-label index EntityRef consults) resolves
    // to an empty, well-formed body so a miss degrades rather than throws.
    return { ok: true, json: async () => ({}) } as Response;
  }) as unknown as typeof fetch;
}

function renderPage(entry = "/messages") {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <QueryClientProvider client={client}>
        <ProjectProvider>
          <MessagesPage />
        </ProjectProvider>
      </QueryClientProvider>
    </MemoryRouter>
  );
}

const COVERAGE = {
  peerTurns: 0,
  envelopesRead: 0,
  envelopesMissing: 0,
  queuedRecords: 0,
  queuedMissing: 0,
  duplicateReceipts: 0,
  sendsRead: 0,
  senderTurnsNamed: 0,
  senderTurnsWithoutSend: 0,
  senderScanLimit: 500,
  senderScanTruncated: false,
};

function sentEntry(overrides: Partial<PeerMessageFeedEntry> = {}): PeerMessageFeedEntry {
  return {
    key: "sent:sender:7:0",
    direction: "sent",
    at: "2026-09-01T12:00:10.000Z",
    agentSessionId: "11111111-1111-4111-8111-111111111111",
    counterpartSessionId: "22222222-2222-4222-8222-222222222222",
    body: "please pick up mt#4874",
    recipient: "agent-7",
    origin: null,
    fromKind: null,
    correlation: { state: "paired", counterpartKey: "received:receiver:412" },
    ...overrides,
  };
}

function receivedEntry(overrides: Partial<PeerMessageFeedEntry> = {}): PeerMessageFeedEntry {
  return {
    key: "received:receiver:412",
    direction: "received",
    at: "2026-09-01T12:00:12.000Z",
    agentSessionId: "22222222-2222-4222-8222-222222222222",
    counterpartSessionId: "11111111-1111-4111-8111-111111111111",
    body: "please pick up mt#4874",
    recipient: null,
    origin: {
      from: "uds:/tmp/cc-socks/16603.sock",
      fromKind: "session",
      peerPid: 16603,
      msgId: "e4f53555-0000-4000-8000-000000000000",
      name: "minsky-64",
      fromMode: "prompting",
      senderTaskId: null,
      hopChain: null,
      body: "please pick up mt#4874",
    },
    fromKind: "session",
    correlation: { state: "paired", counterpartKey: "sent:sender:7:0" },
    ...overrides,
  };
}

function okPayload(entries: PeerMessageFeedEntry[], coverage = COVERAGE): MessagesPayload {
  return {
    status: "ok",
    coverage: { ...coverage, sendsRead: entries.filter((e) => e.direction === "sent").length },
    feed: {
      entries,
      counts: {
        sent: entries.filter((e) => e.direction === "sent").length,
        received: entries.filter((e) => e.direction === "received").length,
        paired: entries.filter((e) => e.correlation.state === "paired").length,
        ambiguous: entries.filter((e) => e.correlation.state === "ambiguous").length,
        sentUnmatched: entries.filter(
          (e) => e.direction === "sent" && e.correlation.state === "unmatched"
        ).length,
        receivedUnmatched: entries.filter(
          (e) => e.direction === "received" && e.correlation.state === "unmatched"
        ).length,
      },
    },
  };
}

describe("MessagesPage — states that must not look like each other", () => {
  test("a live query failure renders an error, never an empty feed", async () => {
    mockWidgetData({ state: "degraded", reason: "the database connection failed mid-request." });
    renderPage();

    await waitFor(() => expect(screen.getByTestId("messages-error")).toBeDefined());
    expect(screen.getByText("Data unavailable")).toBeDefined();
    expect(screen.getByTestId("messages-error").textContent).toContain(
      "database connection failed"
    );
    // Not the empty state, and not a feed with zero rows.
    expect(screen.queryByTestId("messages-empty")).toBeNull();
    expect(screen.queryByTestId("messages-feed")).toBeNull();
  });

  test("an empty corpus renders a deliberate empty state AND its coverage limits", async () => {
    mockWidgetData({ state: "ok", payload: { status: "no-data", coverage: COVERAGE } });
    renderPage();

    await waitFor(() => expect(screen.getByTestId("messages-empty")).toBeDefined());
    expect(screen.getByText("No cross-session messages in this project")).toBeDefined();
    // SC10 — the limits are on the page in the empty state too.
    expect(screen.getByTestId("messages-coverage")).toBeDefined();
    expect(screen.getByTestId("messages-coverage").textContent).toContain("Local transcripts only");
    expect(screen.queryByTestId("messages-error")).toBeNull();
  });
});

describe("MessagesPage — the feed", () => {
  test("renders a correlated pair, one row each, with both directions labelled", async () => {
    mockWidgetData({ state: "ok", payload: okPayload([sentEntry(), receivedEntry()]) });
    renderPage();

    await waitFor(() => expect(screen.getByTestId("messages-feed")).toBeDefined());
    expect(screen.getByTestId("messages-row-sent:sender:7:0")).toBeDefined();
    expect(screen.getByTestId("messages-row-received:receiver:412")).toBeDefined();
    expect(screen.getByTestId("messages-direction-sent")).toBeDefined();
    expect(screen.getByTestId("messages-direction-received")).toBeDefined();
    expect(screen.getAllByTestId("messages-correlation-paired")).toHaveLength(2);
    // The feed has two sides. Its summary counts the matching receipt only once.
    const summary = screen.getByTestId("messages-counts").textContent;
    expect(summary).toContain("1 matched receipt");
    expect(summary).not.toContain("2 correlated");
    expect(summary).not.toContain("0 sends with no delivery record");
  });

  test("long feeds keep totals and make every older row accessible on demand", async () => {
    const entries = Array.from({ length: 103 }, (_, i) =>
      receivedEntry({
        key: "received:demo:" + i,
        body: "Receipt " + i,
        counterpartSessionId: null,
        correlation: { state: "unmatched" },
      })
    );
    mockWidgetData({ state: "ok", payload: okPayload(entries) });
    renderPage();
    const feed = await screen.findByTestId("messages-feed");
    expect(feed.children).toHaveLength(50);
    expect(screen.getByTestId("messages-counts").textContent).toContain("103 delivered");
    expect(screen.getByText("Receipt 0")).toBeDefined();
    expect(screen.queryByText("Receipt 50")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show 50 older rows" }));
    expect(feed.children).toHaveLength(100);
    expect(screen.getByText("Receipt 99")).toBeDefined();
    expect(screen.getByRole("button", { name: "Show 3 older rows" })).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Show all" }));
    expect(feed.children).toHaveLength(103);
    expect(screen.getByText("Receipt 102")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Show latest 50" }));
    expect(feed.children).toHaveLength(50);
    expect(screen.getByText("Receipt 0")).toBeDefined();
  });

  test("a paired row links BOTH conversations, not just its own (SC7)", async () => {
    mockWidgetData({ state: "ok", payload: okPayload([sentEntry(), receivedEntry()]) });
    renderPage();

    await waitFor(() => expect(screen.getByTestId("messages-feed")).toBeDefined());

    // One counterpart block per paired row, and each names the OTHER end.
    const counterparts = screen.getAllByTestId("messages-counterpart-conversation");
    expect(counterparts).toHaveLength(2);

    const sentRow = screen.getByTestId("messages-row-sent:sender:7:0");
    const receivedRow = screen.getByTestId("messages-row-received:receiver:412");
    // Both ends are reachable as links from either row.
    const hrefs = (row: HTMLElement) =>
      Array.from(row.querySelectorAll("a")).map((a) => a.getAttribute("href") ?? "");
    expect(hrefs(sentRow).some((h) => h.includes("11111111"))).toBe(true);
    expect(hrefs(sentRow).some((h) => h.includes("22222222"))).toBe(true);
    expect(hrefs(receivedRow).some((h) => h.includes("22222222"))).toBe(true);
    expect(hrefs(receivedRow).some((h) => h.includes("11111111"))).toBe(true);
  });

  test("an unpaired or ambiguous row links only its own conversation", async () => {
    mockWidgetData({
      state: "ok",
      payload: okPayload([
        sentEntry({ correlation: { state: "unmatched" }, counterpartSessionId: null }),
        receivedEntry({
          correlation: { state: "ambiguous", candidateCount: 2 },
          counterpartSessionId: null,
        }),
      ]),
    });
    renderPage();

    await waitFor(() => expect(screen.getByTestId("messages-feed")).toBeDefined());
    // Naming one of several candidates would be SC5's forbidden guess moved
    // into the UI, so no counterpart link is offered at all.
    expect(screen.queryByTestId("messages-counterpart-conversation")).toBeNull();
  });

  test("a session peer and an in-session agent are visually distinguished (SC8)", async () => {
    const agentPeer = receivedEntry({
      key: "received:receiver:500",
      fromKind: "agent",
      origin: {
        from: "implementer",
        fromKind: "agent",
        peerPid: null,
        msgId: null,
        name: "implementer",
        fromMode: null,
        senderTaskId: "mt#4874",
        hopChain: null,
        body: "on it",
      },
      body: "on it",
      correlation: { state: "unmatched" },
      counterpartSessionId: null,
    });
    mockWidgetData({ state: "ok", payload: okPayload([receivedEntry(), agentPeer]) });
    renderPage();

    await waitFor(() => expect(screen.getByTestId("messages-feed")).toBeDefined());
    expect(screen.getByTestId("messages-peer-kind-session")).toBeDefined();
    expect(screen.getByTestId("messages-peer-kind-agent")).toBeDefined();
  });

  test("a Desktop address and an old socket are both reported chat peers, without a verification claim", async () => {
    const desktop = receivedEntry();
    if (!desktop.origin) throw new Error("expected origin");
    desktop.origin = {
      ...desktop.origin,
      from: "local_41ea7118-90fa-48f1-9ae1-e4226ca36208",
      peerPid: null,
    };
    const socket = receivedEntry({ key: "received:receiver:15" });
    const unknown = receivedEntry({
      key: "received:receiver:16",
      fromKind: "unknown",
      origin: { ...desktop.origin, fromKind: "unknown", from: "other:address", name: "Worker" },
    });
    mockWidgetData({ state: "ok", payload: okPayload([desktop, socket, unknown]) });
    renderPage();
    await screen.findByTestId("messages-feed");
    expect(screen.getAllByText("Chat peer")).toHaveLength(2);
    expect(screen.getByText("Sender type unknown")).toBeDefined();
    expect(screen.getByTestId("messages-coverage").textContent).toContain(
      "Sender labels are unverified"
    );
    expect(screen.queryByTestId("messages-peer-kind-agent")).toBeNull();
  });

  test("an older widget response cannot report healthy queue coverage", async () => {
    const { queuedRecords, queuedMissing, duplicateReceipts, ...older } = COVERAGE;
    mockWidgetData({ state: "ok", payload: { status: "no-data", coverage: older } });
    renderPage();
    const notice = await screen.findByTestId("messages-coverage");
    expect(notice.textContent).toContain("Queued coverage unavailable");
    expect(notice.textContent).not.toContain("0 queued records");
    expect(screen.getByTestId("messages-empty").textContent).toContain("No readable messages");
  });

  test("queue gaps remain visible on an empty feed with no known user turns", async () => {
    mockWidgetData({
      state: "ok",
      payload: { status: "no-data", coverage: { ...COVERAGE, queuedRecords: 2, queuedMissing: 2 } },
    });
    renderPage();
    await screen.findByTestId("messages-empty");
    expect(screen.getByTestId("messages-coverage").textContent).toContain("2 of 2 queued records");
    expect(screen.getByTestId("messages-empty").textContent).toContain("No readable messages");
    expect(screen.queryByTestId("messages-envelope-gap")).toBeNull();
  });

  test("the queue, copied records and known user deliveries have separate counts", async () => {
    mockWidgetData({
      state: "ok",
      payload: okPayload([receivedEntry()], {
        ...COVERAGE,
        peerTurns: 2,
        envelopesRead: 1,
        envelopesMissing: 1,
        queuedRecords: 3,
        queuedMissing: 1,
        duplicateReceipts: 1,
      }),
    });
    renderPage();
    const notice = await screen.findByTestId("messages-coverage");
    expect(notice.textContent).toContain("1 of 2 known deliveries");
    expect(notice.textContent).toContain("1 of 3 queued records");
    expect(notice.textContent).toContain("1 repeat record counted once");
  });

  test("an unpaired send reads as 'no delivery record found' and is not totalled as undelivered", async () => {
    const unmatched = sentEntry({
      correlation: { state: "unmatched" },
      counterpartSessionId: null,
    });
    mockWidgetData({ state: "ok", payload: okPayload([unmatched]) });
    renderPage();

    await waitFor(() => expect(screen.getByTestId("messages-feed")).toBeDefined());
    expect(screen.getByTestId("messages-correlation-unmatched").textContent).toBe(
      "no delivery record found"
    );
    // The singular now agrees with its count. Missing evidence still is not a failure.
    expect(screen.getByTestId("messages-counts").textContent).toContain(
      "1 send with no delivery record"
    );
    // The words this page must never use about an unpaired send.
    const page = screen.getByTestId("messages-page").textContent ?? "";
    expect(page.toLowerCase()).not.toContain("undelivered");
    expect(page.toLowerCase()).not.toContain("lost");
    expect(page.toLowerCase()).not.toContain("failed to deliver");
  });

  test("an ambiguous pairing says so and names the candidate count, rather than picking one", async () => {
    const ambiguous = receivedEntry({
      correlation: { state: "ambiguous", candidateCount: 2 },
      counterpartSessionId: null,
    });
    mockWidgetData({ state: "ok", payload: okPayload([ambiguous]) });
    renderPage();

    await waitFor(() => expect(screen.getByTestId("messages-feed")).toBeDefined());
    expect(screen.getByTestId("messages-correlation-ambiguous").textContent).toContain(
      "2 identical candidates"
    );
  });

  test("receiver-side facts are displayed, and the row survives their absence", async () => {
    mockWidgetData({ state: "ok", payload: okPayload([receivedEntry()]) });
    renderPage();

    await waitFor(() => expect(screen.getByTestId("messages-origin-facts")).toBeDefined());
    const facts = screen.getByTestId("messages-origin-facts").textContent ?? "";
    expect(facts).toContain("pid: 16603");
    expect(facts).toContain("msg_id: e4f53555");

    cleanup();
    const bare = receivedEntry({
      origin: {
        from: "uds:/tmp/cc-socks/1.sock",
        fromKind: "session",
        peerPid: null,
        msgId: null,
        name: null,
        fromMode: null,
        senderTaskId: null,
        hopChain: null,
        body: null,
      },
      body: null,
    });
    mockWidgetData({ state: "ok", payload: okPayload([bare]) });
    renderPage();
    await waitFor(() => expect(screen.getByTestId("messages-body-unreadable")).toBeDefined());
  });

  test("a known delivery with no indexed envelope is surfaced as a coverage gap", async () => {
    mockWidgetData({
      state: "ok",
      payload: okPayload([receivedEntry()], {
        ...COVERAGE,
        peerTurns: 2,
        envelopesRead: 1,
        envelopesMissing: 1,
      }),
    });
    renderPage();

    await waitFor(() => expect(screen.getByTestId("messages-envelope-gap")).toBeDefined());
    expect(screen.getByTestId("messages-envelope-gap").textContent).toContain(
      "1 of 2 known deliveries"
    );
  });

  test("tool-call-index drift is surfaced, including that the undetectable half exists", async () => {
    mockWidgetData({
      state: "ok",
      payload: okPayload([sentEntry()], {
        ...COVERAGE,
        senderTurnsNamed: 341,
        senderTurnsWithoutSend: 9,
      }),
    });
    renderPage();

    await waitFor(() => expect(screen.getByTestId("messages-index-drift")).toBeDefined());
    const drift = screen.getByTestId("messages-index-drift").textContent ?? "";
    expect(drift).toContain("9 of 341 turns");
    expect(drift).toContain("mt#4892");
    // The claim must stay bounded: this counts only the drift this query path
    // CAN see, and the page has to say the count may be low rather than
    // presenting it as the measurement.
    expect(drift).toContain("may be higher than shown");
  });

  test("no drift bullet renders when the index and the transcripts agree", async () => {
    mockWidgetData({
      state: "ok",
      payload: okPayload([sentEntry()], { ...COVERAGE, senderTurnsNamed: 341 }),
    });
    renderPage();

    await waitFor(() => expect(screen.getByTestId("messages-feed")).toBeDefined());
    expect(screen.queryByTestId("messages-index-drift")).toBeNull();
  });

  test("a truncated sender scan is stated rather than silently capping the view", async () => {
    mockWidgetData({
      state: "ok",
      payload: okPayload([sentEntry()], { ...COVERAGE, senderScanTruncated: true }),
    });
    renderPage();

    await waitFor(() => expect(screen.getByTestId("messages-scan-truncated")).toBeDefined());
    expect(screen.getByTestId("messages-scan-truncated").textContent).toContain("newest 500 sends");
  });
});

describe("MessagesPage — communication network", () => {
  test("follows a contact to its supporting receipt and returns to both feed rows", async () => {
    const sent = sentEntry();
    const receipt = receivedEntry();
    mockWidgetData({ state: "ok", payload: okPayload([sent, receipt]) });
    renderPage();

    fireEvent.click(await screen.findByRole("link", { name: "Network" }));

    const graph = await screen.findByRole("img", { name: "Communication network" });
    expect(graph.querySelectorAll("circle[data-conversation]")).toHaveLength(2);
    expect(screen.getByTestId("network-totals").textContent).toContain("1 matched message");
    expect(screen.queryByTestId("messages-feed")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Inspect minsky-64" }));
    expect(screen.getByRole("heading", { name: "minsky-64" })).toBeDefined();
    expect(screen.getByTestId("network-detail").textContent).toContain("1 sent");
    expect(screen.getByTestId("network-detail").textContent).toContain("0 received");
    const evidence = screen.getByRole("list", { name: "Matching receipts" });
    expect(evidence.querySelectorAll("li")).toHaveLength(1);
    expect(evidence.textContent).toContain(receipt.body!);
    expect(evidence.textContent).toContain("minsky-64");
    expect(evidence.querySelector(`a[href*="${sent.agentSessionId}"]`)).not.toBeNull();
    expect(evidence.querySelector(`a[href*="${receipt.agentSessionId}"]`)).not.toBeNull();

    fireEvent.click(screen.getByRole("link", { name: "Feed" }));
    expect(await screen.findByTestId("messages-row-" + sent.key)).toBeDefined();
    expect(screen.getByTestId("messages-row-" + receipt.key)).toBeDefined();
  });

  test("qualifies a reported agent with a Desktop-style address without inventing another sender", async () => {
    const receipt = receivedEntry();
    const stale = receivedEntry({
      fromKind: "agent",
      origin: {
        ...receipt.origin!,
        fromKind: "agent",
        from: `local_${sentEntry().agentSessionId}`,
      },
    });
    mockWidgetData({ state: "ok", payload: okPayload([sentEntry(), stale]) });
    renderPage("/messages?view=network");

    fireEvent.click(await screen.findByRole("button", { name: "Inspect minsky-64" }));
    expect(screen.getByTestId("network-totals").textContent).toContain("1 matched message");
    expect(screen.getByText(/Desktop addresses/).textContent).toContain("1 receipt");
    expect(screen.getByRole("button", { name: /^Messages with / }).textContent).toContain(
      "Agent (uncertain)"
    );
    expect(screen.getByRole("list", { name: "Matching receipts" }).textContent).toContain(
      "Agent (uncertain)"
    );
  });

  test("moves keyboard focus into the inspector and back to the filtered directory", async () => {
    mockWidgetData({ state: "ok", payload: okPayload([sentEntry(), receivedEntry()]) });
    const user = userEvent.setup({ document, advanceTimers: passTime });
    renderPage("/messages?view=network");
    const search = await screen.findByRole("searchbox", { name: "Find a conversation" });
    await user.type(search, "minsk");
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Inspect minsky-64" }));

    await user.keyboard("{Enter}");
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: "minsky-64" }));
    await user.tab({ shift: true });
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "All conversations" }));

    await user.keyboard("{Enter}");
    const restored = screen.getByRole("searchbox", { name: "Find a conversation" });
    expect(document.activeElement).toBe(restored);
    expect((restored as HTMLInputElement).value).toBe("minsk");
  });

  test("breaks down each direction by sender kind and labels individual receipts", async () => {
    const send = sentEntry();
    const receive = receivedEntry();
    const entries = [send, receive];
    const kinds = ["agent", null] as const;
    for (const kind of kinds) {
      const key = `send-${kind}`;
      const counterpartKey = `receive-${kind}`;
      const reverse = kind === null;
      const from = reverse ? receive.agentSessionId : send.agentSessionId;
      const to = reverse ? send.agentSessionId : receive.agentSessionId;
      entries.push(
        sentEntry({
          key,
          agentSessionId: from,
          counterpartSessionId: to,
          correlation: { state: "paired", counterpartKey },
        }),
        receivedEntry({
          key: counterpartKey,
          agentSessionId: to,
          counterpartSessionId: from,
          fromKind: kind,
          origin: kind
            ? { ...receive.origin!, fromKind: kind, from: "worker", name: "worker", peerPid: null }
            : null,
          correlation: { state: "paired", counterpartKey: key },
        })
      );
    }
    mockWidgetData({ state: "ok", payload: okPayload(entries) });
    renderPage("/messages?view=network");

    fireEvent.click(await screen.findByRole("button", { name: "Inspect minsky-64" }));
    const contact = screen.getByRole("button", { name: /^Messages with / });
    expect(contact.textContent).toContain("Session peer");
    expect(contact.textContent).toContain("In-session agent");
    expect(contact.textContent).toContain("Unknown kind");
    expect(contact.getAttribute("aria-description")).toBe(
      "Session peer 1 sent, 0 received. In-session agent 1 sent, 0 received. Unknown kind 0 sent, 1 received."
    );
    const labels = screen.getByRole("list", { name: "Matching receipts" });
    expect(
      [...labels.querySelectorAll("li")]
        .map((item) => item.textContent?.match(/Session peer|In-session agent|Unknown kind/)?.[0])
        .sort()
    ).toEqual(["In-session agent", "Session peer", "Unknown kind"]);
  });

  test("sends the selected project on the Network request", async () => {
    localStorage.setItem("cockpit.project.v1", "minsky");
    mockWidgetData({
      state: "ok",
      payload: { ...okPayload([sentEntry()]), network: audit() },
    });
    renderPage("/messages?view=network");
    expect(await screen.findByTestId("network-totals")).toBeDefined();
    expect(requests.find((url) => url.includes("view=network"))).toContain("project=minsky");
    localStorage.removeItem("cockpit.project.v1");
  });

  test("keeps project scope on a direct network link and exposes read failures", async () => {
    mockWidgetData({ state: "degraded", reason: "transcripts offline" });
    renderPage("/messages?view=network&project=blue");
    expect((await screen.findByRole("alert")).textContent).toContain("transcripts offline");
    expect(screen.queryByTestId("network-totals")).toBeNull();
    expect(screen.getByRole("link", { name: "Feed" }).getAttribute("href")).toBe(
      "/messages?project=blue"
    );
  });

  test("distinguishes unmapped evidence from an empty or failed feed", async () => {
    const entry = sentEntry({
      correlation: { state: "ambiguous", candidateCount: 2 },
      counterpartSessionId: null,
    });
    mockWidgetData({
      state: "ok",
      payload: okPayload([entry], { ...COVERAGE, senderScanTruncated: true }),
    });
    renderPage();
    fireEvent.click(await screen.findByRole("link", { name: "Network" }));

    expect(await screen.findByText("No matched conversations")).toBeDefined();
    expect(screen.queryByTestId("messages-empty")).toBeNull();
    expect(screen.getByTestId("network-coverage").textContent).toContain("1 ambiguous");
    expect(screen.getByTestId("messages-scan-truncated")).toBeDefined();
  });

  test("narrows the graph and evidence together when choosing a date or a contact", async () => {
    const first = receivedEntry();
    const next = receivedEntry({
      key: "next-receipt",
      agentSessionId: "third",
      at: "2026-09-02T10:00:00.000Z",
      body: "A later message",
      correlation: { state: "paired", counterpartKey: "next-send" },
    });
    mockWidgetData({
      state: "ok",
      payload: okPayload([
        sentEntry(),
        first,
        next,
        sentEntry({
          key: "next-send",
          counterpartSessionId: "third",
          correlation: { state: "paired", counterpartKey: next.key },
        }),
      ]),
    });
    renderPage();
    fireEvent.click(await screen.findByRole("link", { name: "Network" }));
    fireEvent.click(await screen.findByRole("button", { name: "Inspect minsky-64" }));
    fireEvent.click(screen.getByRole("button", { name: "Messages with third" }));
    expect(screen.getByRole("list", { name: "Matching receipts" }).textContent).toContain(
      next.body!
    );
    expect(screen.queryByText(first.body!)).toBeNull();

    fireEvent.change(screen.getByLabelText("Receipt date (UTC)"), {
      target: { value: "2026-09-01" },
    });
    expect(screen.getByTestId("network-totals").textContent).toContain("1 matched message");
    expect(screen.queryByText(next.body!)).toBeNull();
    expect(screen.queryByRole("button", { name: "Inspect third" })).toBeNull();
    expect(screen.getByRole("button", { name: "Inspect minsky-64" })).toBeDefined();
  });
});

describe("MessagesPage with stored receipts", () => {
  test("shows the network with an empty Claude feed, filters by source and explains a Codex receipt without a transcript", async () => {
    mockWidgetData({
      state: "ok",
      payload: { status: "no-data", coverage: COVERAGE, network: audit() },
    });
    renderPage("/messages?view=network");
    await waitFor(() => expect(requests.length).toBe(1));
    const params = new URL(requests[0]!, "http://localhost").searchParams;
    expect(params.get("view")).toBe("network");
    expect(params.get("project")).toBe("all");
    expect((await screen.findByTestId("network-totals")).textContent).toContain("2 receipts");
    expect(screen.queryByTestId("messages-empty")).toBeNull();
    const coverage = screen.getByTestId("network-coverage").textContent;
    expect(coverage).toContain("Codex · 1 receiver record · 2026-12-26 UTC");
    expect(coverage).toContain(
      "Antigravity · 1 message · 1 recorded attempt · 1 received · 2026-12-26 UTC"
    );
    expect(screen.getByTestId("network-totals").textContent).toContain("2 arrows");
    expect(screen.getByTestId("messages-coverage").textContent).not.toContain(
      "Local transcripts only"
    );
    const codex = screen.getByRole("button", { name: "Codex 1" });
    fireEvent.click(codex);
    expect(codex.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByTestId("network-totals").textContent).toContain(
      "1 receipt · 2 conversations"
    );
    fireEvent.click(screen.getByRole("button", { name: "Inspect Codex · 222222" }));
    expect(screen.getByText("No linked transcript")).toBeDefined();
    expect(screen.getByText("codex · " + A)).toBeDefined();
    expect(screen.queryByText("Open conversation")).toBeNull();
    const list = screen.getByRole("list", { name: "Matching receipts" });
    expect(list.textContent).toContain("Codex envelope");
    expect(list.textContent).toContain("Original request ID unknown");
    expect(list.textContent).toContain(ITEM);
    expect(list.textContent).not.toContain("Message text unavailable");
    fireEvent.click(screen.getByRole("button", { name: "Antigravity 1" }));
    expect(screen.queryByRole("list", { name: "Matching receipts" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Inspect Alpha" }));
    expect(screen.getByText("Open conversation")).toBeDefined();
    expect(screen.getByText("Request · antigravity:" + mailbox.requestId)).toBeDefined();
    expect(screen.getByText("Receipt · step:31")).toBeDefined();
  });

  test("limits the receipt heading to the selected source while retaining the date choices", async () => {
    const network = audit();
    network.receipts[1]!.at = "2026-12-20T23:10:02.000Z";
    mockWidgetData({ state: "ok", payload: { status: "no-data", coverage: COVERAGE, network } });
    renderPage("/messages?view=network");
    const details = await screen.findByTestId("network-coverage");
    expect(details.textContent).toContain("Observed receipts · 2026-12-20 to 2026-12-26 UTC");
    fireEvent.click(screen.getByRole("button", { name: "Codex 1" }));
    expect(details.textContent).toContain("Observed receipts · 2026-12-26 UTC");
    expect(screen.getByLabelText("Receipt date (UTC)").textContent).toContain("2026-12-20");
    fireEvent.click(screen.getByRole("button", { name: "Antigravity 1" }));
    expect(details.textContent).toContain("Observed receipts · 2026-12-20 UTC");
  });

  test("shows gaps in stored dates and transcript links independently of the selected day", async () => {
    const network = audit();
    const receipt = network.receipts[0]!;
    for (const id of ["earlier", "another"]) {
      network.receipts.push({
        ...receipt,
        receiptId: id,
        attemptId: id,
        at: "2026-12-20T23:10:02.000Z",
      });
    }
    const codex = network.coverage["codex-receipt"];
    codex.messages = codex.attempts = codex.outcomes.received = 3;
    mockWidgetData({ state: "ok", payload: { status: "no-data", coverage: COVERAGE, network } });
    renderPage("/messages?view=network");
    const details = await screen.findByTestId("network-coverage");
    const range =
      "Codex · 3 receiver records · 2026-12-20 to 2026-12-26 UTC · 2 days with receipts";
    expect(details.textContent).toContain(range);
    expect(details.textContent).toContain("Linked transcripts · 1 of 4 conversations");
    fireEvent.change(screen.getByLabelText("Receipt date (UTC)"), {
      target: { value: "2026-12-20" },
    });
    expect(screen.getByTestId("network-totals").textContent).toContain("2 receipts");
    expect(details.textContent).toContain(range);
    expect(details.textContent).toContain("Linked transcripts · 1 of 4 conversations");
  });

  test("shows the actual date span for each source without assuming continuous coverage", async () => {
    const network = audit();
    const nativeReceipt = network.receipts[0]!;
    const mailboxReceipt = network.receipts[1]!;
    network.receipts = [
      nativeReceipt,
      { ...mailboxReceipt, at: null },
      {
        ...nativeReceipt,
        at: "2026-12-20T23:10:02.000Z",
        receiptId: "earlier",
        attemptId: "earlier",
      },
    ];
    const codex = network.coverage["codex-receipt"];
    codex.messages = codex.attempts = codex.outcomes.received = 2;
    network.coverage["antigravity-mailbox"].undated = 1;
    mockWidgetData({ state: "ok", payload: { status: "no-data", coverage: COVERAGE, network } });
    renderPage("/messages?view=network");
    const details = await screen.findByTestId("network-coverage");
    expect(details.textContent).toContain(
      "Codex · 2 receiver records · 2026-12-20 to 2026-12-26 UTC"
    );
    expect(details.textContent).toContain(
      "Antigravity · 1 message · 1 recorded attempt · 1 received · 1 undated receipt"
    );
    fireEvent.change(screen.getByLabelText("Receipt date (UTC)"), {
      target: { value: "2026-12-20" },
    });
    expect(screen.getByTestId("network-totals").textContent).toContain("1 arrow");
    expect(details.textContent).toContain(
      "Codex · 2 receiver records · 2026-12-20 to 2026-12-26 UTC"
    );
  });

  test("keeps source and date filters independent and limits stored history to the Network request", async () => {
    const network = { ...audit(), truncated: true };
    mockWidgetData({
      state: "ok",
      payload: { ...okPayload([sentEntry(), receivedEntry()]), network },
    });
    renderPage();
    await screen.findByTestId("messages-feed");
    expect(requests[0]).not.toContain("view=network");
    expect(screen.queryByRole("group", { name: "Message source" })).toBeNull();
    fireEvent.click(screen.getByRole("link", { name: "Network" }));
    expect((await screen.findByTestId("network-totals")).textContent).toContain("3 receipts");
    expect(requests.filter((url) => url.includes("view=network"))).toHaveLength(1);
    expect(requests.find((url) => url.includes("view=network"))).toContain("project=all");
    expect(screen.getByTestId("network-coverage").textContent).toContain("Partial history");
    fireEvent.click(screen.getByRole("button", { name: "Claude pairs 1" }));
    fireEvent.change(screen.getByLabelText("Receipt date (UTC)"), {
      target: { value: "2026-12-26" },
    });
    expect(screen.getByText("No matched conversations")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "All sources 2" }));
    expect(screen.getByTestId("network-totals").textContent).toContain("2 receipts");
    fireEvent.click(screen.getByRole("link", { name: "Feed" }));
    expect(await screen.findByTestId("messages-feed")).toBeDefined();
    expect(screen.queryByTestId("network-totals")).toBeNull();
  });

  test("explains why an accepted Antigravity request alone has no arrow", async () => {
    // mt#6729: the old explanation asserted an arrival even when only the mailbox accepted.
    const { messages, attempts } = decodePeerHistory(manifest, PROJECT);
    const network = projectPeerNetwork(
      messages.map((message, i) => {
        const attempt = attempts[i];
        if (!attempt) throw new Error("Missing test attempt");
        if (message.source !== "antigravity-mailbox") return { message, attempt };
        return {
          message,
          attempt: {
            ...attempt,
            id: "accepted-only",
            outcome: "accepted" as const,
            receiptId: null,
            receivedAt: null,
          },
        };
      }),
      []
    );
    mockWidgetData({ state: "ok", payload: { status: "no-data", coverage: COVERAGE, network } });
    renderPage("/messages?view=network");
    const summary = (await screen.findByTestId("network-coverage")).textContent;
    expect(summary).toContain(
      "An Antigravity arrow requires a matching step in the receiving chat."
    );
    expect(summary).not.toContain("Each Antigravity request has a matching receiver step");
    expect(screen.getByTestId("network-totals").textContent).toContain("1 receipt");
    fireEvent.click(screen.getByText("Delivery attempts by request"));
    const field = screen.getByRole("searchbox", { name: "Find a request or attempt ID" });
    fireEvent.change(field, { target: { value: "ACCEPTED-only" } });
    expect(screen.getByText("Accepted only · accepted-only")).toBeDefined();
    fireEvent.change(field, { target: { value: "no-such-attempt" } });
    expect(screen.getByText("No matching requests.")).toBeDefined();
    expect(screen.queryByText("Accepted only · accepted-only")).toBeNull();
    fireEvent.change(field, { target: { value: mailbox.requestId } });
    expect(screen.getByText("Accepted only · accepted-only")).toBeDefined();
  });

  test("keeps pending requests visible without adding receipts, even past the first page", async () => {
    const [first] = decodePeerHistory(manifest, PROJECT).messages;
    if (!first) throw new Error("Missing test message");
    const rows = Array.from({ length: 21 }, (_, i) => ({
      message: { ...first, id: "pending-" + i, source: "minsky" as const },
      attempt: null,
    }));
    const network = projectPeerNetwork(rows, []);
    mockWidgetData({ state: "ok", payload: { status: "no-data", coverage: COVERAGE, network } });
    renderPage("/messages?view=network");
    fireEvent.click(await screen.findByText("Delivery attempts by request"));
    expect(screen.getAllByText("No recorded attempts.")).toHaveLength(20);
    expect(screen.queryByText(/Request ID · pending-20$/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show more requests" }));
    expect(screen.getAllByText("No recorded attempts.")).toHaveLength(21);
    expect(screen.getByText(/Request ID · pending-20$/)).toBeDefined();
    expect(screen.queryByRole("button", { name: "Show more requests" })).toBeNull();
    expect(screen.getByTestId("network-totals").textContent).toContain("0 receipts");
  });

  test("shows one message and two attempts, including a timeout with no inferred delivery", async () => {
    // mt#6729: totals alone previously hid the first destination and attempt.
    const { messages, attempts } = decodePeerHistory(manifest, PROJECT);
    const [original] = messages;
    const [arrival] = attempts;
    if (!original || !arrival) throw new Error("Missing test receipt");
    const message = {
      ...original,
      id: "request",
      source: "minsky" as const,
      senderEvidence: "recorded" as const,
      recipientId: "original-holder",
    };
    const retry = { ...arrival, id: "retry", messageId: message.id };
    const timeout = {
      ...retry,
      id: "first",
      outcome: "timed-out" as const,
      targetId: "old-holder",
      receiptId: null,
      receivedAt: null,
    };
    const network = projectPeerNetwork(
      [
        { message, attempt: timeout },
        { message, attempt: retry },
      ],
      []
    );
    mockWidgetData({ state: "ok", payload: { status: "no-data", coverage: COVERAGE, network } });
    renderPage("/messages?view=network");
    const coverage = (await screen.findByTestId("network-coverage")).textContent;
    expect(coverage).toContain("1 message · 2 recorded attempts · 1 received · 1 timed out");
    fireEvent.click(screen.getByText("Delivery attempts by request"));
    const details = screen.getByRole("region", { name: "Recorded requests" });
    expect(details.textContent).toContain("Request ID · request");
    expect(details.textContent).toContain("Timed out · first");
    expect(details.textContent).toContain("Target · codex · old-holder");
    expect(details.textContent).toContain("Received · retry");
    expect(details.textContent).toContain(`Target · codex · ${B}`);
    expect(screen.getByTestId("network-totals").textContent).toContain(
      "1 receipt · 2 conversations"
    );
    fireEvent.click(screen.getByRole("button", { name: "Inspect Codex · 222222" }));
    expect(screen.getByText("Addressed to · codex · original-holder")).toBeDefined();
  });
});
