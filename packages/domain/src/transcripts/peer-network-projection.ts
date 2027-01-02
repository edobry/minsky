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

/** A native Codex observation has no common request id. Its evidence stays on the receipt. */
export interface PeerNetworkRequest {
  projectId: string;
  source: Exclude<Source, "codex-receipt">;
  requestId: string;
  intended: { app: string; id: string };
  attempts: {
    id: string;
    targetApp: string;
    targetId: string;
    outcome: Outcome;
    attemptedAt: string | null;
    acceptedAt: string | null;
    receivedAt: string | null;
    receiptId: string | null;
  }[];
}

export interface PeerNetworkSnapshot {
  requests: PeerNetworkRequest[];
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
  const address = (project: string | null, provider: string | undefined, id: string) =>
    JSON.stringify([project, provider, id]);
  const entries = new Map(
    available.map((row) => [address(row.projectId, row.harness, row.id), row])
  );
  const directory = new Map<string, number>();
  const endpoints: PeerNetworkEndpoint[] = [];
  const receipts: PeerNetworkReceipt[] = [];

  function endpoint(projectId: string, app: string, id: string) {
    const key = address(projectId, harness(app), id);
    const prev = directory.get(key);
    if (prev !== undefined) return prev;
    const conversation = entries.get(key);
    const index = endpoints.length;
    endpoints.push({
      projectId,
      app,
      id,
      available: conversation !== undefined,
      title: conversation?.title ?? null,
    });
    directory.set(key, index);
    return index;
  }

  const requests = new Map<string, PeerNetworkRequest>();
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
      if (source !== "codex-receipt") {
        requests.set(key, {
          projectId,
          source,
          requestId: m.id,
          intended: { app: m.recipientApp, id: m.recipientId },
          attempts: [],
        });
      }
    }
    if (!a) continue;
    if (a.projectId !== projectId || a.messageId !== m.id)
      throw new Error("Unbound delivery attempt");
    const identity = JSON.stringify([projectId, m.id, a.id]);
    if (attempts.has(identity)) continue;
    attempts.add(identity);
    stats.attempts++;
    stats.outcomes[a.outcome]++;
    // Record attempts before checking eligibility for a receipt or a graph edge.
    requests.get(key)?.attempts.push({
      id: a.id,
      targetApp: a.targetApp,
      targetId: a.targetId,
      outcome: a.outcome,
      attemptedAt: a.attemptedAt?.toISOString() ?? null,
      acceptedAt: a.acceptedAt?.toISOString() ?? null,
      receivedAt: a.receivedAt?.toISOString() ?? null,
      receiptId: a.receiptId,
    });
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
  return { endpoints, receipts, requests: [...requests.values()], coverage, truncated };
}
