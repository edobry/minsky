/**
 * The open Asks a conversation filed and is waiting on.
 *
 * `findOpenAskForConversation` in `./read.ts` reaches Asks through the workspace,
 * so it can return an Ask another conversation filed there. This read uses only
 * the filer identity the server stamped on the Ask.
 */
import { and, asc, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { conversationIdFromAgentId, serializeAgentId } from "../agent-identity/format";
import { KNOWN_KINDS } from "../agent-identity/kinds";
import { CODEX_HARNESS } from "../transcripts/transcript-source";
import { OPEN_ASK_STATES } from "../ask/state-machine";
import type { AskKind, AskState } from "../ask/types";
import { asksTable } from "../storage/schemas/ask-schema";
import {
  ADOPTED_WAIT_METADATA_KEY,
  BLOCKING_WAIT_KEY,
  CONVERSATION_WAIT_METADATA_KEY,
} from "../ask/edit";

export interface ConversationWaitingAsksTarget {
  /** The transcript's harness-native conversation id. */
  agentSessionId: string;
  /** The transcript's `harness` value. */
  harness: string;
  /** The transcript's project, or null when it was never resolved. */
  projectId: string | null;
}

export interface ConversationWaitingAsk {
  id: string;
  shortId: string | null;
  title: string;
  question: string;
  routingTarget: string | null;
}

export interface ConversationWaitingAsks {
  asks: ConversationWaitingAsk[];
  /** True when more Asks may be waiting than `asks` shows. An empty list is then not a zero. */
  incomplete: boolean;
}

/** An Ask as read for this decision. Never returned: it names the filer. */
interface CandidateAsk extends ConversationWaitingAsk {
  filedByAgentId: string | null;
  projectId: string | null;
  kind: string;
  state: string;
  /** The marker as JSON text, so the string "true" stays distinct from the boolean. */
  waitMarker: string | null;
  adoptedMarker: string | null;
  hasReceipt: boolean;
}

/**
 * Harnesses whose transcript id is known to be the id in their `conv` agent id.
 * One that is missing here reads as incomplete, never as zero.
 */
const AGENT_KIND_BY_HARNESS: ReadonlyMap<string, string> = new Map([
  ["claude_code", KNOWN_KINDS.CLAUDE_CODE],
  [CODEX_HARNESS, KNOWN_KINDS.CODEX],
]);

const NOTICE_KIND: AskKind = "coordination.notify";
const ANSWERED_STATE: AskState = "responded";

/** Open Asks nobody has answered. `responded` is open in the state machine, but answered. */
const UNANSWERED_STATES: string[] = OPEN_ASK_STATES.filter((state) => state !== ANSWERED_STATE);

/** The agent id the server stamps for this conversation, or null when none can be named. */
function filerAgentId({ agentSessionId, harness }: ConversationWaitingAsksTarget): string | null {
  const kind = AGENT_KIND_BY_HARNESS.get(harness);
  // The agent id parser accepts both in an id, but no conversation id has them.
  if (!kind || /[\s:]/.test(agentSessionId)) return null;
  const agentId = serializeAgentId({ kind, scope: "conv", id: agentSessionId });
  return conversationIdFromAgentId(agentId) === agentSessionId ? agentId : null;
}

/** Decides from the rows alone, whatever the query already left out. Keeps their order. */
function projectWaitingAsks(
  candidates: CandidateAsk[],
  filer: string,
  projectId: string
): ConversationWaitingAsks {
  const operatorAsks: ConversationWaitingAsk[] = [];
  const otherAsks: ConversationWaitingAsk[] = [];
  let incomplete = false;

  for (const candidate of candidates) {
    if (candidate.filedByAgentId !== filer) continue;
    if (candidate.kind === NOTICE_KIND || !UNANSWERED_STATES.includes(candidate.state)) continue;
    const waiting = candidate.adoptedMarker === "true" || candidate.waitMarker === "true";
    // Only an operator receipt can start a later foreground wait. If its marker write
    // failed, the stored row still looks like an ordinary nonblocking create.
    // The receipt alone proves neither that a wait started nor that it did not.
    const canAdopt = candidate.routingTarget === "operator" && candidate.hasReceipt;
    if (!waiting && candidate.waitMarker === "false" && !canAdopt) continue;
    if (candidate.projectId !== null && candidate.projectId !== projectId) continue;
    if (candidate.projectId === null || !waiting) {
      incomplete = true;
      continue;
    }
    const { id, shortId, title, question, routingTarget } = candidate;
    const group = routingTarget === "operator" ? operatorAsks : otherAsks;
    group.push({ id, shortId, title, question, routingTarget });
  }

  return { asks: [...operatorAsks, ...otherAsks], incomplete };
}

/**
 * Read unanswered Asks this conversation waited for at filing or later: the operator's first, oldest first within each group.
 *
 * An Ask of this conversation without a usable marker or project is not shown
 * and makes the result incomplete. A database failure rejects.
 */
export async function readConversationWaitingAsks(
  db: PostgresJsDatabase,
  target: ConversationWaitingAsksTarget
): Promise<ConversationWaitingAsks> {
  const filer = filerAgentId(target);
  const { projectId } = target;
  if (!filer || !projectId) return { asks: [], incomplete: true };

  const marker = sql`${asksTable.metadata} -> ${CONVERSATION_WAIT_METADATA_KEY}::text`;
  const adopted = sql`${asksTable.metadata} -> ${ADOPTED_WAIT_METADATA_KEY}::text`;
  const candidates = await db
    .select({
      id: asksTable.id,
      shortId: asksTable.shortId,
      title: asksTable.title,
      question: asksTable.question,
      routingTarget: asksTable.routingTarget,
      filedByAgentId: asksTable.filedByAgentId,
      projectId: asksTable.projectId,
      kind: asksTable.kind,
      state: asksTable.state,
      waitMarker: sql<string | null>`(${marker})::text`,
      adoptedMarker: sql<string | null>`(${adopted})::text`,
      hasReceipt: sql<boolean>`(${asksTable.metadata} ->> ${BLOCKING_WAIT_KEY}::text) is not null`,
    })
    .from(asksTable)
    .where(
      and(
        eq(asksTable.filedByAgentId, filer),
        inArray(asksTable.state, UNANSWERED_STATES),
        ne(asksTable.kind, NOTICE_KIND),
        or(eq(asksTable.projectId, projectId), isNull(asksTable.projectId))
      )
    )
    .orderBy(asc(asksTable.createdAt), asc(asksTable.id));

  return projectWaitingAsks(candidates, filer, projectId);
}
