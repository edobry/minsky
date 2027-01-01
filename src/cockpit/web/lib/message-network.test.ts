import { describe, expect, test } from "bun:test";
import type { PeerMessageFeedEntry } from "@minsky/domain/transcripts/peer-message-correlation";
import { buildMessageNetwork, contactsFor } from "./message-network";

import { projectPeerNetwork } from "@minsky/domain/transcripts/peer-network-projection";
import { decodePeerHistory } from "@minsky/domain/transcripts/peer-message-history";
const PROJECT = "11111111-1111-4111-8111-111111111111";
const A = "22222222-2222-4222-8222-222222222222";
const B = "33333333-3333-4333-8333-333333333333";
const CUTOFF = "2026-12-26T19:52:03.000Z";
const RECEIVED = "2026-12-26T19:42:56.000Z";
const ITEM = `fco_${"z".repeat(36)}`;
const native = { kind: "codex", senderId: A, recipientId: B, itemId: ITEM, receivedAt: RECEIVED };
const mailbox = {
  kind: "antigravity",
  requestId: `${Date.parse(RECEIVED) + 465}-abcd1234`,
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

const BEFORE = "2026-12-24T23:59:59.000Z";
const AFTER = "2026-12-25T00:00:01.000Z";
const ALPHA = "conversation-alpha";
const BETA = "conversation-beta";

function pair(key: string, from = ALPHA, to = BETA, name = "East") {
  const sent = {
    key,
    direction: "sent",
    at: BEFORE,
    agentSessionId: from,
    counterpartSessionId: to,
    body: "Received",
    recipient: "other",
    origin: null,
    fromKind: null,
    correlation: { state: "paired", counterpartKey: `${key}-receipt` },
  } satisfies PeerMessageFeedEntry;
  const receipt = {
    ...sent,
    key: sent.correlation.counterpartKey,
    direction: "received",
    at: AFTER,
    agentSessionId: to,
    counterpartSessionId: from,
    recipient: null,
    origin: {
      from: "worker",
      name,
      fromKind: "agent",
      msgId: null,
      peerPid: null,
      fromMode: null,
      senderTaskId: null,
      hopChain: null,
      body: sent.body,
    },
    fromKind: "agent",
    correlation: { state: "paired", counterpartKey: key },
  } satisfies PeerMessageFeedEntry;
  return [sent, receipt] as const;
}

describe("buildMessageNetwork", () => {
  test("counts receipts once, keeps repeat traffic and separates directions", () => {
    const rows = [...pair("one"), ...pair("two"), ...pair("three", BETA, ALPHA, "West")];
    const network = buildMessageNetwork(rows);

    expect(network.nodes).toEqual([
      { id: ALPHA, name: "East", sent: 2, received: 1, contacts: 1 },
      { id: BETA, name: "West", sent: 1, received: 2, contacts: 1 },
    ]);
    expect(network.pairs).toBe(1);
    expect(network.mutual).toBe(1);
    expect(network.receipts).toHaveLength(3);
    expect(network.links.map(({ from, to, count }) => [from, to, count])).toEqual([
      [ALPHA, BETA, 2],
      [BETA, ALPHA, 1],
    ]);
    expect(buildMessageNetwork(rows.reverse())).toEqual(network);
  });

  test("counts repeated session, agent and untyped receipts separately in one direction", () => {
    const [sent, receipt] = pair("peer");
    const [other, untyped] = pair("untyped");
    const network = buildMessageNetwork([
      sent,
      { ...receipt, fromKind: "session", origin: { ...receipt.origin, fromKind: "session" } },
      other,
      { ...untyped, fromKind: null, origin: null },
      ...pair("one"),
      ...pair("two"),
    ]);

    expect(network.links).toEqual([
      {
        from: ALPHA,
        to: BETA,
        count: 4,
        senders: { session: 1, agent: 2, unknown: 1, uncertainAgent: 0 },
      },
    ]);
  });

  test("flags only incompatible agent labels and leaves the source and totals intact", () => {
    const [send, source] = pair("old");
    const [second, other] = pair("new");
    const address = "local_2282b1c1-db03-47d9-884c-a38f15937d74";
    const old = { ...source, origin: { ...source.origin, from: address } };
    const current = {
      ...other,
      fromKind: "session",
      origin: { ...other.origin, fromKind: "session", from: address },
    } as const;
    const network = buildMessageNetwork([send, old, second, current, ...pair("worker")]);

    expect(network.links[0]).toMatchObject({
      count: 3,
      senders: { agent: 1, session: 1, uncertainAgent: 1, unknown: 0 },
    });
    expect(network.receipts.find((r) => r.key === old.key)?.fromKind).toBe("agent");
    expect(network.uncertainAgents).toBe(1);
    expect(buildMessageNetwork([second, current]).uncertainAgents).toBe(0);
  });

  test("assigns a midnight crossing to the receipt day even when the send was yesterday", () => {
    const rows = pair("crossing");
    const previous = buildMessageNetwork(rows, "2026-12-24");
    const current = buildMessageNetwork(rows, "2026-12-25");
    expect(previous.receipts).toEqual([]);
    expect(current.days).toEqual(["2026-12-25"]);
    expect(current.receipts).toEqual([rows[1]]);
    expect(current.mutual).toBe(0);
  });

  test("distinguishes missing sides, ambiguity and contradictory or missing endpoints", () => {
    const [sent, received] = pair("unclear");
    const [first, second] = pair("broken");
    const rows: PeerMessageFeedEntry[] = [
      { ...sent, correlation: { state: "ambiguous", candidateCount: 2 } },
      { ...received, body: "[from East] approved", correlation: { state: "unmatched" } },
      first,
      { ...second, counterpartSessionId: "elsewhere" },
      pair("orphan")[1],
      ...pair("blank", ""),
      ...pair("self", ALPHA, ALPHA),
    ];

    const network = buildMessageNetwork(rows);

    expect(network.nodes).toEqual([]);
    expect(network.receipts).toEqual([]);
    expect(network.excluded).toEqual({ ambiguous: 1, unmatched: 1, incomplete: 7 });
  });

  test("uses IDs for identity even when two senders use the same label", () => {
    const network = buildMessageNetwork([...pair("a"), ...pair("b", "third", BETA)]);
    const receiver = network.nodes.find((n) => n.id === BETA);
    expect(receiver).toMatchObject({ contacts: 2, received: 2, sent: 0 });
    expect(network.nodes.map((n) => n.id).sort()).toEqual([ALPHA, BETA, "third"]);
    expect(new Set(network.nodes.map((n) => n.name)).size).toBe(3);
    expect(network.pairs).toBe(2);
  });

  test("keeps undated evidence in the all-dates view without inventing a day", () => {
    const rows = pair("old").map((row) => ({ ...row, at: null }));
    expect(buildMessageNetwork(rows).receipts).toHaveLength(1);
    expect(buildMessageNetwork(rows).days).toEqual([]);
    expect(buildMessageNetwork(rows, "2026-12-25").receipts).toEqual([]);
    expect(buildMessageNetwork([]).links).toEqual([]);
  });
});

describe("stored network history", () => {
  test("uses conversation ids to distinguish duplicate titles", () => {
    const history = audit();
    for (const endpoint of history.endpoints) {
      if (endpoint.app === "codex") endpoint.title = "Review";
    }
    const network = buildMessageNetwork([], "", history, "codex-receipt");
    expect(network.nodes.map((node) => node.name).sort()).toEqual([
      "Review · 222222",
      "Review · 333333",
    ]);
  });

  test("counts distinct native observations with the same attempt id when receipt ids are absent", () => {
    const decoded = decodePeerHistory(
      { ...manifest, receipts: [native, { ...native, itemId: `fco_${"y".repeat(36)}` }] },
      PROJECT
    );
    const rows = decoded.messages.map((message, i) => {
      const attempt = decoded.attempts[i];
      if (!attempt) throw new Error("Expected one attempt for each test message");
      return { message, attempt: { ...attempt, id: "first", receiptId: null } };
    });
    const snapshot = projectPeerNetwork([...rows, ...rows], []);
    const graph = buildMessageNetwork([], "", snapshot);
    expect(snapshot.receipts.map((r) => r.requestId)).toEqual([null, null]);
    expect(graph.receipts).toHaveLength(2);
    expect(new Set(graph.receipts.map((r) => r.key)).size).toBe(2);
    expect(graph.links.map((link) => link.count)).toEqual([2]);
  });

  test("joins only an available Claude transcript and never invents a feed row or message body", () => {
    const entries = pair("original", A, B, "Waves");
    const graph = buildMessageNetwork(entries, "", audit());
    expect(graph.receipts).toHaveLength(3);
    expect(graph.nodes).toHaveLength(5);
    expect(graph.sources).toEqual({
      claude: 1,
      "codex-receipt": 1,
      "antigravity-mailbox": 1,
      minsky: 0,
    });
    expect(graph.nodes.find((x) => x.id === A)?.sent).toBe(2);
    expect(graph.nodes.filter((x) => x.endpoint?.app === "codex")).toHaveLength(2);
    expect(graph.nodes.filter((x) => x.endpoint?.available)).toHaveLength(1);
    expect(graph.receipts.filter((r) => r.body)).toEqual([entries[1]]);
    expect(buildMessageNetwork(entries, "", audit(false)).nodes).toHaveLength(6);
    expect(
      contactsFor(graph, A)
        .flatMap((c) => c.byKind)
        .map((k) => k.kind)
        .sort()
    ).toEqual(["agent", "sender-call"]);
  });

  test("does not guess which project a bare Claude feed ID belongs to", () => {
    // The feed has no project on the individual pair. Never assign it to
    // either endpoint when the all-projects directory has two candidates.
    const { messages, attempts } = decodePeerHistory({ ...manifest, receipts: [mailbox] }, PROJECT);
    const [message] = messages;
    const [attempt] = attempts;
    if (!message || !attempt) throw new Error("Missing fixture");
    const projects = [PROJECT, "44444444-4444-4444-8444-444444444444"];
    const history = projectPeerNetwork(
      projects.map((projectId) => ({
        message: { ...message, projectId },
        attempt: { ...attempt, projectId },
      })),
      projects.map((projectId) => ({ projectId, id: A, harness: "claude_code", title: null }))
    );
    const graph = buildMessageNetwork(pair("original", A, B), "", history);
    expect(graph.receipts).toHaveLength(3);
    expect(graph.nodes).toHaveLength(6);
    expect(graph.nodes.find((n) => n.id === A)?.sent).toBe(1);
    expect(graph.nodes.filter((n) => n.endpoint?.app === "claude")).toHaveLength(2);
  });

  test("filters receipts and directions by day and origin, even when the feed has no entries", () => {
    const entries = pair("original", A, B, "Waves");
    const history = audit();
    const native = buildMessageNetwork(entries, "", history, "codex-receipt");
    expect(native.nodes).toHaveLength(2);
    expect(native.receipts).toHaveLength(1);
    expect(native.days).toEqual(["2026-12-26", "2026-12-25"]);
    const later = buildMessageNetwork(entries, "2026-12-26", history);
    expect(later.receipts).toHaveLength(2);
    expect(later.sources.claude).toBe(0);
    expect(buildMessageNetwork(entries, "", history, "claude").links).toHaveLength(1);
    expect(buildMessageNetwork([], "", history).receipts).toHaveLength(2);
  });

  test("counts repeated evidence once per destination, omits invalid references and cross-project edges", () => {
    const history = audit();
    const first = history.receipts[0];
    if (!first) throw new Error("Expected receipt fixture");
    const copy = {
      ...history,
      receipts: [...history.receipts, ...history.receipts, { ...first, from: -1 }],
    };
    const network = buildMessageNetwork([], "", copy);
    expect(network.receipts).toHaveLength(2);
    expect(network.excluded.incomplete).toBe(1);
    const cross = {
      ...history,
      endpoints: history.endpoints.map((e, i) =>
        i === first.from ? { ...e, projectId: "elsewhere" } : e
      ),
    };
    expect(buildMessageNetwork([], "", cross).receipts).toHaveLength(1);
  });
});
