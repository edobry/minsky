import type { PeerMessageFeedEntry } from "@minsky/domain/transcripts/peer-message-correlation";

export interface ConversationTraffic {
  id: string;
  name: string;
  sent: number;
  received: number;
  contacts: number;
}

export interface TrafficLink {
  from: string;
  to: string;
  count: number;
  senders: Record<(typeof SENDER_KINDS)[number], number>;
}

type Receipt = PeerMessageFeedEntry & { counterpartSessionId: string };

export interface MessageNetwork {
  nodes: ConversationTraffic[];
  links: TrafficLink[];
  receipts: Receipt[];
  pairs: number;
  mutual: number;
  uncertainAgents: number;
  /** Available days and omitted row counts always describe the full feed. */
  days: string[];
  excluded: { unmatched: number; ambiguous: number; incomplete: number };
}

const SENDER_KINDS = ["session", "agent", "uncertainAgent", "unknown"] as const;

// A mixed-version Cockpit can still receive a Desktop address marked as a worker.
// Flag the conflict without inferring an identity or changing the upstream classification.
export function reportedSender(row: PeerMessageFeedEntry) {
  if (row.fromKind === "agent" && /^local_/i.test(row.origin?.from ?? "")) return "uncertainAgent";
  return row.fromKind ?? "unknown";
}

export function contactsFor(network: MessageNetwork, selectedId: string) {
  const sent = new Map<string, TrafficLink>();
  const received = new Map<string, TrafficLink>();
  for (const link of network.links) {
    if (link.from === selectedId) sent.set(link.to, link);
    if (link.to === selectedId) received.set(link.from, link);
  }
  return network.nodes
    .filter(({ id }) => sent.has(id) || received.has(id))
    .map(({ id, name }) => {
      const outbound = sent.get(id);
      const inbound = received.get(id);
      const byKind = SENDER_KINDS.map((kind) => ({
        kind,
        sent: outbound?.senders[kind] ?? 0,
        received: inbound?.senders[kind] ?? 0,
      })).filter((row) => row.sent + row.received > 0);
      return { id, name, out: outbound?.count ?? 0, incoming: inbound?.count ?? 0, byKind };
    })
    .sort((a, b) => b.out + b.incoming - a.out - a.incoming);
}

export function volume(node: ConversationTraffic): number {
  return node.sent + node.received;
}

function byId(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

// The correlated feed owns the pairing decision. Follow both pointers before
// filtering by day. A name, a recipient string or a matching body is not an ID.
function isReceipt(
  row: PeerMessageFeedEntry,
  byKey: Map<string, PeerMessageFeedEntry | null>
): row is Receipt {
  if (row.direction !== "received" || row.correlation.state !== "paired") return false;
  const send = byKey.get(row.correlation.counterpartKey);
  return Boolean(
    row.agentSessionId.trim() &&
      row.counterpartSessionId?.trim() &&
      row.agentSessionId !== row.counterpartSessionId &&
      byKey.get(row.key) === row &&
      send?.direction === "sent" &&
      send.correlation.state === "paired" &&
      send.correlation.counterpartKey === row.key &&
      send.agentSessionId === row.counterpartSessionId &&
      send.counterpartSessionId === row.agentSessionId
  );
}

function nameConversations(nodes: ConversationTraffic[]): void {
  const counts = new Map<string, number>();
  for (const node of nodes) {
    node.name ||= node.id.slice(0, 10);
    counts.set(node.name, (counts.get(node.name) ?? 0) + 1);
  }
  const used = new Set<string>();
  for (const node of nodes) {
    const label = node.name;
    if ((counts.get(label) ?? 0) > 1) node.name = `${label} · ${node.id.slice(-6)}`;
    let index = 2;
    while (used.has(node.name)) node.name = `${label} · ${index++}`;
    used.add(node.name);
  }
}

/** One directed observation per matched receipt. No second pass at matching. */
export function buildMessageNetwork(
  entries: readonly PeerMessageFeedEntry[],
  day = ""
): MessageNetwork {
  const byKey = new Map<string, PeerMessageFeedEntry | null>();
  const excluded = { unmatched: 0, ambiguous: 0, incomplete: 0 };
  for (const row of entries) {
    byKey.set(row.key, byKey.has(row.key) ? null : row);
    if (row.correlation.state === "paired") excluded.incomplete++;
    else excluded[row.correlation.state]++;
  }

  const days = new Set<string>();
  const receipts: Receipt[] = [];
  for (const row of entries) {
    if (!isReceipt(row, byKey)) continue;
    excluded.incomplete -= 2;
    const date = row.at?.slice(0, 10);
    if (date) days.add(date);
    if (!day || day === date) receipts.push(row);
  }
  receipts.sort((a, b) => byId(b.at ?? "", a.at ?? "") || byId(a.key, b.key));

  const participants = new Map<string, ConversationTraffic>();
  const contacts = new Map<string, TrafficLink>();
  function participant(id: string): ConversationTraffic {
    let node = participants.get(id);
    if (!node) {
      node = { id, name: "", sent: 0, received: 0, contacts: 0 };
      participants.set(id, node);
    }
    return node;
  }

  // Receipts are newest first. Prefer the most recent conversation label over a worker's.
  const namedPeers = new Set<string>();
  let pairs = 0;
  let mutual = 0;
  let uncertainAgents = 0;
  for (const receipt of receipts) {
    const from = receipt.counterpartSessionId;
    const to = receipt.agentSessionId;
    const sender = participant(from);
    const receiver = participant(to);
    const name = receipt.origin?.name?.trim();
    if (name && receipt.fromKind === "session" && !namedPeers.has(from)) {
      sender.name = name;
      namedPeers.add(from);
    } else if (name) {
      sender.name ||= name;
    }
    sender.sent++;
    receiver.received++;
    const key = JSON.stringify([from, to]);
    let link = contacts.get(key);
    if (!link) {
      link = {
        from,
        to,
        count: 0,
        senders: { session: 0, agent: 0, uncertainAgent: 0, unknown: 0 },
      };
      contacts.set(key, link);
      if (contacts.has(JSON.stringify([to, from]))) mutual++;
      else {
        pairs++;
        sender.contacts++;
        receiver.contacts++;
      }
    }
    link.count++;
    const kind = reportedSender(receipt);
    link.senders[kind]++;
    if (kind === "uncertainAgent") uncertainAgents++;
  }

  const nodes = [...participants.values()].sort(
    (a, b) => volume(b) - volume(a) || byId(a.id, b.id)
  );
  nameConversations(nodes);
  const links = [...contacts.values()].sort((a, b) => byId(a.from, b.from) || byId(a.to, b.to));
  return {
    nodes,
    links,
    receipts,
    pairs,
    mutual,
    uncertainAgents,
    days: [...days].sort().reverse(),
    excluded,
  };
}
