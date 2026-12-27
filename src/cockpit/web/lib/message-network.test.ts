import { describe, expect, test } from "bun:test";
import type { PeerMessageFeedEntry } from "@minsky/domain/transcripts/peer-message-correlation";
import { buildMessageNetwork } from "./message-network";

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
