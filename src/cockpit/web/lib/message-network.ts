import type { PeerMessageFeedEntry } from "@minsky/domain/transcripts/peer-message-correlation";

import type {
  PeerNetworkEndpoint,
  PeerNetworkReceipt,
  PeerNetworkSnapshot,
} from "@minsky/domain/transcripts/peer-network-projection";

type Source = "claude" | PeerNetworkReceipt["source"];
export type MessageSourceFilter = "all" | Source;

export interface ConversationTraffic {
  endpoint?: PeerNetworkEndpoint;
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
  senders: Partial<Record<(typeof SENDER_KINDS)[number], number>>;
}

type FeedReceipt = PeerMessageFeedEntry & { counterpartSessionId: string };

// A network observation never masquerades as a row of the transcript feed.
interface StoredReceipt {
  history: PeerNetworkReceipt;
  key: string;
  at: string | null;
  agentSessionId: string;
  counterpartSessionId: string;
  origin?: never;
  fromKind?: never;
  body?: never;
}
type Receipt = FeedReceipt | StoredReceipt;

export interface MessageNetwork {
  nodes: ConversationTraffic[];
  links: TrafficLink[];
  receipts: Receipt[];
  sources: Record<Source, number>;
  pairs: number;
  mutual: number;
  uncertainAgents: number;
  /** Available days and omitted row counts always describe the full feed. */
  days: string[];
  excluded: { unmatched: number; ambiguous: number; incomplete: number };
}

const SENDER_KINDS = [
  "session",
  "agent",
  "uncertainAgent",
  "unknown",
  "native-envelope",
  "sender-call",
  "recorded",
] as const;

// A mixed-version Cockpit can still receive a Desktop address marked as a worker.
// Flag the conflict without inferring an identity or changing the upstream classification.
export function reportedSender(row: PeerMessageFeedEntry | StoredReceipt) {
  if ("history" in row) return row.history.evidence;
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

export function formatTrafficCount(count: number, noun: string): string {
  return `${count.toLocaleString("en-US")} ${noun}${count === 1 ? "" : "s"}`;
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
): row is FeedReceipt {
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
    // A stored node's own id can be a JSON key. Show the end of the endpoint's id instead.
    const id = node.endpoint?.id ?? node.id;
    if ((counts.get(label) ?? 0) > 1) node.name = `${label} · ${id.slice(-6)}`;
    let index = 2;
    while (used.has(node.name)) node.name = `${label} · ${index++}`;
    used.add(node.name);
  }
}

/** One directed observation per matched receipt. No second pass at matching. */
export function buildMessageNetwork(
  entries: readonly PeerMessageFeedEntry[],
  day = "",
  snapshot?: PeerNetworkSnapshot,
  filter: MessageSourceFilter = "all"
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
  const sources: Record<Source, number> = {
    claude: 0,
    "codex-receipt": 0,
    "antigravity-mailbox": 0,
    minsky: 0,
  };
  function include(row: Receipt, source: Source) {
    const date = row.at?.slice(0, 10);
    if (date) days.add(date);
    if (day && day !== date) return;
    sources[source]++;
    if (filter === "all" || filter === source) receipts.push(row);
  }

  for (const row of entries) {
    if (!isReceipt(row, byKey)) continue;
    excluded.incomplete -= 2;
    include(row, "claude");
  }

  const endpoints = new Map<string, PeerNetworkEndpoint>();
  // A paired Claude feed row carries a bare conversation ID. Join it only
  // when one scoped transcript can account for that ID in this response.
  const claudeProjects = new Map<string, string | null>();
  for (const endpoint of snapshot?.endpoints ?? []) {
    if (endpoint.app !== "claude" || !endpoint.available) continue;
    const prior = claudeProjects.get(endpoint.id);
    const project = prior === undefined || prior === endpoint.projectId ? endpoint.projectId : null;
    claudeProjects.set(endpoint.id, project);
  }
  function register(entry: PeerNetworkEndpoint) {
    const id =
      entry.app === "claude" && entry.available && claudeProjects.get(entry.id) === entry.projectId
        ? entry.id
        : JSON.stringify([entry.projectId, entry.app, entry.id]);
    endpoints.set(id, entry);
    return id;
  }
  const seen = new Set<string>();
  if (snapshot) {
    for (const history of snapshot.receipts) {
      const from = snapshot.endpoints[history.from];
      const to = snapshot.endpoints[history.to];
      if (
        !from ||
        !to ||
        from.projectId !== to.projectId ||
        (from.app === to.app && from.id === to.id)
      ) {
        excluded.incomplete++;
        continue;
      }
      const target = register(to);
      const key = JSON.stringify([
        target,
        history.receiptId ?? [history.requestId, history.attemptId, history.observationId],
      ]);
      if (seen.has(key)) continue;
      seen.add(key);
      include(
        {
          history,
          key,
          at: history.at,
          agentSessionId: target,
          counterpartSessionId: register(from),
        },
        history.source
      );
    }
  }
  receipts.sort((a, b) => byId(b.at ?? "", a.at ?? "") || byId(a.key, b.key));

  const participants = new Map<string, ConversationTraffic>();
  const contacts = new Map<string, TrafficLink>();
  function participant(id: string): ConversationTraffic {
    let node = participants.get(id);
    if (!node) {
      node = { id, name: "", sent: 0, received: 0, contacts: 0 };
      const endpoint = endpoints.get(id);
      if (endpoint) {
        const provider = endpoint.app.charAt(0).toUpperCase() + endpoint.app.slice(1);
        node.endpoint = endpoint;
        node.name = endpoint.title?.trim() || `${provider} · ${endpoint.id.slice(-6)}`;
      }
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
    link.senders[kind] = (link.senders[kind] ?? 0) + 1;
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
    sources,
    pairs,
    mutual,
    uncertainAgents,
    days: [...days].sort().reverse(),
    excluded,
  };
}
