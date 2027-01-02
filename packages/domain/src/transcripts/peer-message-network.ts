import { and, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type { ConversationId } from "../ids";
import { isAllProjects, type ProjectScope } from "../project/scope";
import { agentTranscriptsTable as chats } from "../storage/schemas/agent-transcripts-schema";
import {
  peerMessagesTable as messages,
  peerMessageDeliveryAttemptsTable as attempts,
} from "../storage/schemas/peer-messages-schema";
import { projectPeerNetwork, type PeerNetworkSnapshot } from "./peer-network-projection";

// The in-memory graph budget is below 10,000 rows. Read one extra only
// to prove whether the result is partial, including messages with no attempt.
const ROW_LIMIT = 9_999;

export async function readPeerMessageNetwork(
  db: Pick<PostgresJsDatabase, "select">,
  scope: ProjectScope
): Promise<PeerNetworkSnapshot> {
  const fetched = await db
    .select({ message: messages, attempt: attempts })
    .from(messages)
    .leftJoin(
      attempts,
      and(eq(messages.projectId, attempts.projectId), eq(messages.id, attempts.messageId))
    )
    .where(isAllProjects(scope) ? undefined : eq(messages.projectId, scope))
    .orderBy(
      desc(
        sql`coalesce(${attempts.receivedAt}, ${attempts.acceptedAt}, ${attempts.attemptedAt}, ${messages.observedAt})`
      ),
      messages.projectId,
      messages.id,
      attempts.id
    )
    .limit(ROW_LIMIT + 1);
  const rows = fetched.slice(0, ROW_LIMIT);
  const ids = new Set<string>();
  for (const { message, attempt } of rows) {
    if (attempt?.outcome === "received" && message.senderId) {
      ids.add(message.senderId);
      ids.add(attempt.targetId);
    }
  }
  const available = ids.size
    ? await db
        .select({
          id: chats.agentSessionId,
          projectId: chats.projectId,
          harness: chats.harness,
          title: chats.title,
        })
        .from(chats)
        .where(
          and(
            isAllProjects(scope) ? undefined : eq(chats.projectId, scope),
            inArray(chats.agentSessionId, [...ids] as ConversationId[]),
            isNotNull(chats.transcript)
          )
        )
    : [];
  return projectPeerNetwork(rows, available, fetched.length > ROW_LIMIT);
}
