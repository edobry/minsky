import type {
  PeerDeliveryAttempt,
  PeerMessageRecord,
} from "../storage/schemas/peer-messages-schema";

type Source = PeerMessageRecord["source"];
type Outcome = PeerDeliveryAttempt["outcome"];
type Observation = { message: PeerMessageRecord; attempt: PeerDeliveryAttempt | null };
interface KnownConversation {
  projectId: string | null;
  id: string;
  harness: string;
  title: string | null;
}

export interface PeerNetworkEndpoint {
  projectId: string;
  app: string;
  id: string;
  available: boolean;
  title: string | null;
}

export interface PeerNetworkReceipt {
  source: Source;
  evidence: PeerMessageRecord["senderEvidence"];
  /** Indexes refer only to this response's endpoint directory. */
  from: number;
  to: number;
  at: string | null;
  requestId: string | null;
  attemptId: string;
  receiptId: string | null;
  /** The stored record of a native arrival without a receipt id. It is not a request id. */
  observationId?: string;
  intended?: { app: string; id: string };
}

function counters() {
  const outcomes: Record<Outcome, number> = {
    started: 0,
    accepted: 0,
    "timed-out": 0,
    failed: 0,
    unknown: 0,
    received: 0,
  };
  return {
    messages: 0,
    attempts: 0,
    withoutAttempt: 0,
    outcomes,
    missingEndpoint: 0,
    self: 0,
    undated: 0,
  };
}

export interface PeerNetworkSnapshot {
  endpoints: PeerNetworkEndpoint[];
  receipts: PeerNetworkReceipt[];
  coverage: Record<Source, ReturnType<typeof counters>>;
  truncated: boolean;
}

function harness(app: string): string | undefined {
  if (app === "claude") return "claude_code";
  if (app === "codex" || app === "antigravity") return app;
  return undefined;
}

export function projectPeerNetwork(
  rows: readonly Observation[],
  available: readonly KnownConversation[],
  truncated = false
): PeerNetworkSnapshot {
  const coverage = {
    minsky: counters(),
    "codex-receipt": counters(),
    "antigravity-mailbox": counters(),
  };
  const entries = new Map(available.map((row) => [row.id, row]));
  const directory = new Map<string, number>();
  const endpoints: PeerNetworkEndpoint[] = [];
  const receipts: PeerNetworkReceipt[] = [];

  function endpoint(projectId: string, app: string, id: string) {
    const key = JSON.stringify([projectId, app, id]);
    const prev = directory.get(key);
    if (prev !== undefined) return prev;
    const c = entries.get(id);
    const known = c?.projectId === projectId && c.harness === harness(app);
    const index = endpoints.length;
    endpoints.push({ projectId, app, id, available: known, title: known ? c.title : null });
    directory.set(key, index);
    return index;
  }

  const messages = new Set<string>();
  const attempts = new Set<string>();
  for (const { message: m, attempt: a } of rows) {
    const { source, projectId, senderApp, senderId } = m;
    const stats = coverage[source];
    const key = JSON.stringify([projectId, m.id]);
    if (!messages.has(key)) {
      messages.add(key);
      stats.messages++;
      if (!a) stats.withoutAttempt++;
    }
    if (!a) continue;
    if (a.projectId !== projectId || a.messageId !== m.id)
      throw new Error("Unbound delivery attempt");
    const identity = JSON.stringify([projectId, m.id, a.id]);
    if (attempts.has(identity)) continue;
    attempts.add(identity);
    stats.attempts++;
    stats.outcomes[a.outcome]++;
    if (a.outcome !== "received") continue;
    // A role, a display name or a mailbox acceptance never draws an edge.
    if (
      !senderApp ||
      !senderId ||
      m.senderEvidence === "unknown" ||
      !harness(senderApp) ||
      !harness(a.targetApp)
    ) {
      stats.missingEndpoint++;
      continue;
    }
    if (senderApp === a.targetApp && senderId === a.targetId) {
      stats.self++;
      continue;
    }
    if (a.receivedAt === null) stats.undated++;
    const changed = m.recipientApp !== a.targetApp || m.recipientId !== a.targetId;
    const native = source === "codex-receipt";
    receipts.push({
      source,
      evidence: m.senderEvidence,
      from: endpoint(projectId, senderApp, senderId),
      to: endpoint(projectId, a.targetApp, a.targetId),
      at: a.receivedAt?.toISOString() ?? null,
      requestId: native ? null : m.id,
      attemptId: a.id,
      receiptId: a.receiptId,
      ...(native && a.receiptId === null ? { observationId: m.id } : {}),
      ...(changed ? { intended: { app: m.recipientApp, id: m.recipientId } } : {}),
    });
  }
  return { endpoints, receipts, coverage, truncated };
}
