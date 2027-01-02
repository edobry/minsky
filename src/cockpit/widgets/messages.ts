/**
 * Messages widget (mt#4874) — cross-session peer messages, both halves.
 *
 * Backs the cockpit `/messages` page. Claude Code's cross-session messaging
 * leaves BOTH halves of every message in the JSONL Minsky already ingests: the
 * sender's `SendMessage` tool call, and the receiver's user line or queued command carrying a
 * structured `origin` object. This widget reads both and correlates them; it
 * adds no capture layer, and it parses no envelope text.
 *
 * ## Where each half lives — and why neither is where you would guess
 *
 * **Sent.** The message TEXT is only in `agent_transcript_turns.tool_calls`.
 * `agent_tool_call_projection` looks like the natural source and is not: it
 * stores an `arg_fingerprint` — "a stable short hash of the (normalized)
 * tool-call input — NEVER the raw arguments" (its own schema docblock), so the
 * text cannot be recovered from it. But the projection IS the right INDEX: it
 * exists precisely so a consumer can find tool calls "without ever reading the
 * raw jsonb column", which for this table holds whole Write/Edit file bodies.
 * So the sender path is two steps — find the turns via the projection, then
 * fetch only those turns by primary key.
 *
 * **Received.** The envelope is NOT in `agent_transcript_turns`. That table has
 * `user_origin` (mt#4289) but not `origin`; the structured object survives only
 * on the raw line in `transcript_lines` (ADR-045). A peer turn or a queued
 * peer in the attachment table identifies a receiving conversation. Read
 * both representations from the same raw source so ordinals are comparable.
 *
 * ## The coverage gap this reports rather than hides
 *
 * The two receiver sources disagree, in BOTH directions (measured 2026-09-02):
 *
 * ```
 * 12 turns classified user_origin = 'peer'
 * 11 raw lines carrying origin.kind = 'peer'
 * 10 of those envelopes reachable from a session that also has a peer turn
 *  2 sessions have a peer turn but no envelope in transcript_lines
 *  1 session has an envelope but no peer turn
 * ```
 *
 * The first gap is ingest coverage — `transcript_lines` only backfills forward
 * from mt#4573 (mt#4590 owns the backfill). The second is the turns-first
 * design's own blind spot. The attachment index now also discovers
 * queue-only conversations. Receivers absent from both indexes are unseen.
 *
 * Per `src/cockpit/types.ts`'s mt#2758 convention, a widget must not let one
 * source's shortfall resolve to the same empty value as genuine no-data. This
 * one reports the shortfall as explicit COUNTS on the payload
 * ({@link MessagesCoverage}) rather than the convention's `queryFailureCount`
 * pair, and the difference is deliberate: this widget degrades as a WHOLE on any
 * query failure (one try/catch, no per-source catch-to-empty), so it has no
 * failure-vs-no-data blind spot to instrument. What it does have is a known DATA
 * gap, which a failure counter would not describe.
 *
 * ## What this deliberately does not compute
 *
 * `sent - received` is not rendered as an undelivered count, here or on the
 * page. The gap is real and its composition is unmeasured: a send to a subagent
 * lands in that subagent's transcript, and whether that transcript was ingested
 * is a different question from whether the message was delivered. The vendor
 * documentation additionally names held, refused, expired, over-size, burst and
 * loop-throttled outcomes. So an unpaired send reports as "no delivery record
 * found" and is never totalled into a failure.
 *
 * @see mt#4874 — this widget
 * @see @minsky/domain/transcripts/peer-message-correlation — the pairing rules
 * @see @minsky/domain/transcripts/peer-message-origin — the envelope projection
 */
import { and, desc, eq, inArray, or, sql } from "drizzle-orm";
import type { WidgetModule, WidgetContext, WidgetData } from "../types";
import { getContextInspectorDb, describeWidgetDegradedReason } from "../db-providers";
import { agentTranscriptTurnsTable } from "@minsky/domain/storage/schemas/agent-transcript-turns-schema";
import { agentToolCallProjectionTable } from "@minsky/domain/storage/schemas/agent-tool-call-projection-schema";
import { agentTranscriptsTable } from "@minsky/domain/storage/schemas/agent-transcripts-schema";
import { agentTranscriptAttachmentsTable } from "@minsky/domain/storage/schemas/agent-transcript-attachments-schema";
import { QUEUED_COMMAND_ATTACHMENT_TYPE } from "@minsky/domain/transcripts/queued-message";
import { transcriptLinesTable } from "@minsky/domain/storage/schemas/transcript-lines-schema";
import { readPeerMessageOrigin } from "@minsky/domain/transcripts/peer-message-origin";
import {
  correlatePeerMessages,
  distinctPeerReceipts,
  SEND_MESSAGE_TOOL_NAME,
  type PeerMessageFeed,
  type PeerReceipt,
  type SentPeerMessage,
} from "@minsky/domain/transcripts/peer-message-correlation";
import { ALL_PROJECTS_PARAM, resolveCockpitProjectScope } from "../project-scope";
import { isAllProjects } from "@minsky/domain/project/scope";
import { readPeerMessageNetwork } from "@minsky/domain/transcripts/peer-message-network";
import type { PeerNetworkSnapshot } from "@minsky/domain/transcripts/peer-network-projection";
import type { ScopeResolverDb } from "@minsky/domain/project/scope-resolver";
import type { ConversationId } from "@minsky/domain/ids";

// ---------------------------------------------------------------------------
// Payload — mirrored by the frontend hook/page.
// ---------------------------------------------------------------------------

/**
 * What this view can and cannot see, as numbers rather than prose.
 *
 * Rendered on the page itself (SC10), not merely recorded here: a coverage
 * limit the operator cannot see is one they will read a partial feed as a
 * complete one.
 */
export interface MessagesCoverage {
  /** Turns classified `user_origin = 'peer'` — deliveries we know occurred. */
  peerTurns: number;
  /** Readable user-line origins before folding copies, never queued records. */
  envelopesRead: number;
  /** Shortfall against classified turns, calculated separately for each receiver. */
  envelopesMissing: number;
  /** Queued peer records, including those lacking a readable raw origin. */
  queuedRecords?: number;
  queuedMissing?: number;
  /** Repeated raw representations removed before send/receive matching. */
  duplicateReceipts?: number;
  /** `SendMessage` blocks read from the scanned turns. */
  sendsRead: number;
  /** Distinct turns the tool-call index named as containing a send, in scope. */
  senderTurnsNamed: number;
  /**
   * Of those, how many carried NO `SendMessage` block when their `tool_calls`
   * were actually read — the tool-call index pointing at the wrong turn
   * (mt#4892). Detectable half only: a turn the index FAILED to name is
   * invisible from this query path, so this is a floor on the drift, never a
   * measure of it.
   */
  senderTurnsWithoutSend: number;
  /** How many projection rows the sender scan looked at. */
  senderScanLimit: number;
  /**
   * True when the scan filled its limit, so older sends exist beyond this view.
   * Surfaced rather than left implicit — a silent cap reads as completeness.
   */
  senderScanTruncated: boolean;
}

export type MessagesPayload = { network?: PeerNetworkSnapshot } & (
  | { status: "no-data"; coverage: MessagesCoverage }
  | { status: "ok"; feed: PeerMessageFeed; coverage: MessagesCoverage }
);

/**
 * How many projection rows the sender scan reads, newest-first.
 *
 * Sized above the whole observed population (348 `SendMessage` blocks in
 * production, 2026-09-02) so today's page is complete, while staying a bounded
 * scan as the corpus grows. `senderScanTruncated` reports the day it stops
 * being enough.
 */
export const SENDER_SCAN_LIMIT = 500;

// ---------------------------------------------------------------------------
// Pure readers — exported so the jsonb shapes are testable without a database.
// ---------------------------------------------------------------------------

/** One `SendMessage` block lifted out of a turn's `tool_calls` array. */
export interface SendMessageBlock {
  ordinal: number;
  recipient: string | null;
  message: string | null;
}

function readStringField(source: unknown, key: string): string | null {
  if (!source || typeof source !== "object") return null;
  const value = (source as Record<string, unknown>)[key];
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Read every `SendMessage` block out of one turn's `tool_calls`.
 *
 * Fails open per block, matching `peer-message-origin`'s posture: a malformed
 * entry is skipped, never allowed to throw and take the whole feed down with
 * it. A block with no `input.message` is still RETURNED — production has one —
 * because a send that happened is a fact about the world even when its payload
 * cannot be read; dropping it would under-report the sender side.
 *
 * `ordinal` is this block's index within the array, matching
 * `agent_tool_call_projection.ordinal`'s definition. It is re-derived from the
 * turn rather than carried over from the projection so the two cannot drift.
 */
export function readSendMessageBlocks(toolCalls: unknown): SendMessageBlock[] {
  if (!Array.isArray(toolCalls)) return [];
  const blocks: SendMessageBlock[] = [];
  toolCalls.forEach((entry, ordinal) => {
    if (!entry || typeof entry !== "object") return;
    if (readStringField(entry, "name") !== SEND_MESSAGE_TOOL_NAME) return;
    const input = (entry as Record<string, unknown>)["input"];
    blocks.push({
      ordinal,
      // The sender addresses an agent id or name; `to` and `recipient` are both
      // observed on the stored input, so neither alone is sufficient.
      recipient: readStringField(input, "to") ?? readStringField(input, "recipient"),
      message: readStringField(input, "message"),
    });
  });
  return blocks;
}

function toMs(value: Date | string | null): number | null {
  if (value === null) return null;
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * A raw line's own `timestamp`, in epoch ms.
 *
 * The delivery time must come from the LINE, not from its turn: a turn spans
 * everything between two prompts, so its boundaries would place a delivery
 * anywhere in that span and blur exactly the correlation this feeds.
 */
function readLineTimestampMs(line: unknown): number | null {
  if (!line || typeof line !== "object") return null;
  const raw = (line as Record<string, unknown>)["timestamp"];
  if (typeof raw !== "string") return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

// ---------------------------------------------------------------------------
// Widget
// ---------------------------------------------------------------------------

/** The slice of a Drizzle db this widget needs — narrow so tests can inject a fake. */
export interface MessagesDb {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  select(fields?: any): any;
}

interface ReceiverRef {
  agentSessionId: string;
}

interface TurnRef extends ReceiverRef {
  turnIndex: number;
}

interface QueuedRef extends ReceiverRef {
  records: number;
}

interface PeerLine extends ReceiverRef {
  lineOrdinal: number;
  line: unknown;
}

/** Keep the two source counts separate from the number of unique receipts. */
function projectReceipts(turns: ReceiverRef[], queued: QueuedRef[], lines: PeerLine[]) {
  const empty = () => ({ turns: 0, users: 0, queued: 0, rawQueued: 0, readableQueued: 0 });
  const receivers = new Map<string, ReturnType<typeof empty>>();
  function count({ agentSessionId }: ReceiverRef, source: "turns" | "queued", amount = 1) {
    const entry = receivers.get(agentSessionId) ?? empty();
    entry[source] += amount;
    receivers.set(agentSessionId, entry);
  }
  for (const turn of turns) count(turn, "turns");
  for (const ref of queued) count(ref, "queued", ref.records);

  const records: PeerReceipt[] = [];
  for (const { agentSessionId, lineOrdinal, line } of lines) {
    const counts = receivers.get(agentSessionId);
    if (!counts) continue;
    const isQueued = readStringField(line, "type") === "attachment";
    if (isQueued) counts.rawQueued++;
    const origin = readPeerMessageOrigin(line);
    if (!origin) continue;
    if (isQueued) counts.readableQueued++;
    else counts.users++;
    records.push({
      agentSessionId,
      lineOrdinal,
      origin,
      queued: isQueued,
      lineUuid: readStringField(line, "uuid"),
      receivedAtMs: readLineTimestampMs(line),
    });
  }

  let envelopesRead = 0,
    envelopesMissing = 0,
    queuedRecords = 0,
    queuedMissing = 0;
  for (const counts of receivers.values()) {
    envelopesRead += counts.users;
    envelopesMissing += Math.max(0, counts.turns - counts.users);
    const expected = Math.max(counts.queued, counts.rawQueued);
    queuedRecords += expected;
    queuedMissing += expected - counts.readableQueued;
  }

  const received = distinctPeerReceipts(records);
  return {
    received,
    coverage: {
      peerTurns: turns.length,
      envelopesRead,
      envelopesMissing,
      queuedRecords,
      queuedMissing,
      duplicateReceipts: records.length - received.length,
    },
  };
}

export function createMessagesWidget(
  getDb: () => Promise<MessagesDb | null>,
  getProjectScopeDb?: () => Promise<ScopeResolverDb | null>,
  readNetwork = readPeerMessageNetwork
): WidgetModule {
  return {
    id: "messages",
    title: "Messages",
    updateMode: { type: "polling", intervalMs: 60_000 },
    async fetch(ctx: WidgetContext): Promise<WidgetData> {
      try {
        const db = await getDb();
        if (!db) return { state: "degraded", reason: "DB not connected" };

        const includeHistory = ctx.query?.view === "network";
        const projectScope = await resolveCockpitProjectScope(ctx.query?.project, {
          getDb: getProjectScopeDb,
        });

        // An unresolved slug normally falls back to all projects. Require
        // an explicit selection for this private history, including "all".
        if (
          includeHistory &&
          isAllProjects(projectScope) &&
          ctx.query?.project !== ALL_PROJECTS_PARAM
        ) {
          return { state: "degraded", reason: "Choose a known project to view message history." };
        }

        // --- Sender side, step 1: the projection is the index, never the source.
        // Deliberately unjoined so this stays the plain index scan the mt#4874
        // partial index was measured against; project scoping is applied below
        // from the session->project map both halves need anyway.
        const sendRefs = (await db
          .select({
            agentSessionId: agentToolCallProjectionTable.agentSessionId,
            turnIndex: agentToolCallProjectionTable.turnIndex,
          })
          .from(agentToolCallProjectionTable)
          .where(eq(agentToolCallProjectionTable.toolName, SEND_MESSAGE_TOOL_NAME))
          .orderBy(desc(agentToolCallProjectionTable.timestamp))
          .limit(SENDER_SCAN_LIMIT)) as TurnRef[];

        const senderScanTruncated = sendRefs.length >= SENDER_SCAN_LIMIT;

        // --- Receiver side, step 1: which turns were classified as deliveries.
        const peerTurnRows = (await db
          .select({
            agentSessionId: agentTranscriptTurnsTable.agentSessionId,
            turnIndex: agentTranscriptTurnsTable.turnIndex,
          })
          .from(agentTranscriptTurnsTable)
          .where(eq(agentTranscriptTurnsTable.userOrigin, "peer"))) as TurnRef[];

        // Start with in-scope conversations, even if neither turn index has
        // seen them. A lateral count uses the (agent_session_id, attachment_type)
        // index before reading JSON, including when viewing all projects.
        const chats = agentTranscriptsTable;
        const attachments = agentTranscriptAttachmentsTable;
        const knownIds = [...new Set([...sendRefs, ...peerTurnRows].map((r) => r.agentSessionId))];
        const queuedCount = sql<number>`peer_queue.records`;
        const scopeRows = (await db
          .select({
            agentSessionId: chats.agentSessionId,
            projectId: chats.projectId,
            queuedRecords: queuedCount,
          })
          .from(chats)
          .innerJoin(
            sql`lateral (
              select count(*)::integer as records from ${attachments}
              where ${attachments.agentSessionId} = ${chats.agentSessionId}
                and ${attachments.attachmentType} = ${QUEUED_COMMAND_ATTACHMENT_TYPE}
                and ${attachments.rawJsonlType} = 'attachment'
                and ${attachments.content}->'attachment'->'origin'->>'kind' = 'peer'
            ) as peer_queue`,
            sql`true`
          )
          .where(
            and(
              isAllProjects(projectScope) ? undefined : eq(chats.projectId, projectScope),
              or(
                inArray(chats.agentSessionId, knownIds as ConversationId[]),
                sql`${queuedCount} > 0`
              )
            )
          )) as Array<{
          agentSessionId: string;
          projectId: string | null;
          queuedRecords: number;
        }>;

        const inScope = new Set<string>();
        const scopedQueue: QueuedRef[] = [];
        for (const row of scopeRows) {
          if (isAllProjects(projectScope) || row.projectId === projectScope) {
            inScope.add(row.agentSessionId);
            if (row.queuedRecords > 0) {
              scopedQueue.push({ agentSessionId: row.agentSessionId, records: row.queuedRecords });
            }
          }
        }

        const scopedSendRefs = sendRefs.filter((r) => inScope.has(r.agentSessionId));
        const scopedPeerTurns = peerTurnRows.filter((r) => inScope.has(r.agentSessionId));

        // --- Sender side, step 2: fetch ONLY the scanned turns, by primary key.
        const sent: SentPeerMessage[] = [];
        let senderTurnsNamed = 0;
        let senderTurnsWithoutSend = 0;
        if (scopedSendRefs.length > 0) {
          const turnRows = (await db
            .select({
              agentSessionId: agentTranscriptTurnsTable.agentSessionId,
              turnIndex: agentTranscriptTurnsTable.turnIndex,
              toolCalls: agentTranscriptTurnsTable.toolCalls,
              startedAt: agentTranscriptTurnsTable.startedAt,
              endedAt: agentTranscriptTurnsTable.endedAt,
            })
            .from(agentTranscriptTurnsTable)
            .where(
              and(
                inArray(agentTranscriptTurnsTable.agentSessionId, [
                  ...new Set(scopedSendRefs.map((r) => r.agentSessionId)),
                ]),
                inArray(agentTranscriptTurnsTable.turnIndex, [
                  ...new Set(scopedSendRefs.map((r) => r.turnIndex)),
                ])
              )
            )) as Array<{
            agentSessionId: string;
            turnIndex: number;
            toolCalls: unknown;
            startedAt: Date | string | null;
            endedAt: Date | string | null;
          }>;

          // The two `inArray`s above are a CROSS product of session ids and turn
          // indexes, not the pair list — drizzle has no portable row-value `IN`.
          // So the result is a superset and must be narrowed back to the pairs
          // the projection actually named, or a turn that merely shares an index
          // with a sending turn in another session would be read as a send.
          const wanted = new Set(scopedSendRefs.map((r) => `${r.agentSessionId}:${r.turnIndex}`));
          senderTurnsNamed = wanted.size;
          // Which of the named turns actually carried a send. The tool-call
          // index can point at the WRONG turn after a renumber (mt#4892), and
          // the authoritative answer is the turn's own `tool_calls` — so a
          // named turn that yields nothing is drift, not an empty result.
          const turnsWithSend = new Set<string>();
          for (const row of turnRows) {
            const key = `${row.agentSessionId}:${row.turnIndex}`;
            if (!wanted.has(key)) continue;
            for (const block of readSendMessageBlocks(row.toolCalls)) {
              turnsWithSend.add(key);
              sent.push({
                agentSessionId: row.agentSessionId,
                turnIndex: row.turnIndex,
                ordinal: block.ordinal,
                recipient: block.recipient,
                message: block.message,
                startedAtMs: toMs(row.startedAt),
                endedAtMs: toMs(row.endedAt),
              });
            }
          }
          senderTurnsWithoutSend = senderTurnsNamed - turnsWithSend.size;
        }

        // --- Receiver side, step 2: read the envelope off the RAW line.
        const scopedReceiverSessionIds = [
          ...new Set([...scopedPeerTurns, ...scopedQueue].map((r) => r.agentSessionId)),
        ];
        let lineRows: PeerLine[] = [];
        if (scopedReceiverSessionIds.length > 0) {
          lineRows = (await db
            .select({
              agentSessionId: transcriptLinesTable.agentSessionId,
              lineOrdinal: transcriptLinesTable.lineOrdinal,
              line: transcriptLinesTable.line,
            })
            .from(transcriptLinesTable)
            .where(
              and(
                inArray(transcriptLinesTable.agentSessionId, scopedReceiverSessionIds),
                or(
                  and(
                    eq(transcriptLinesTable.lineType, "user"),
                    sql`${transcriptLinesTable.line}->'origin'->>'kind' = 'peer'`
                  ),
                  and(
                    eq(transcriptLinesTable.lineType, "attachment"),
                    sql`${transcriptLinesTable.line}->'attachment'->>'type' = ${QUEUED_COMMAND_ATTACHMENT_TYPE}`,
                    sql`${transcriptLinesTable.line}->'attachment'->'origin'->>'kind' = 'peer'`
                  )
                )
              )
            )) as PeerLine[];
        }

        const { received, coverage: receiptCoverage } = projectReceipts(
          scopedPeerTurns,
          scopedQueue,
          lineRows
        );
        const coverage: MessagesCoverage = {
          ...receiptCoverage,
          sendsRead: sent.length,
          senderTurnsNamed,
          senderTurnsWithoutSend,
          senderScanLimit: SENDER_SCAN_LIMIT,
          senderScanTruncated,
        };

        const history = includeHistory ? { network: await readNetwork(db, projectScope) } : {};
        if (sent.length === 0 && received.length === 0) {
          return { state: "ok", payload: { status: "no-data", coverage, ...history } };
        }

        const feed = correlatePeerMessages(sent, received);
        return {
          state: "ok",
          payload: { status: "ok", feed, coverage, ...history } satisfies MessagesPayload,
        };
      } catch (err) {
        return { state: "degraded", reason: describeWidgetDegradedReason("messages", err) };
      }
    },
  };
}

export const messagesWidget: WidgetModule = createMessagesWidget(getContextInspectorDb);
