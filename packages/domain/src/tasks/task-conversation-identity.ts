import { UUID_RE } from "@minsky/shared/constants";
import { parseAgentId } from "../agent-identity/format";
import { KNOWN_KINDS } from "../agent-identity/kinds";
import { scrubValueDeep } from "../transcripts/credential-scrubber";
import { WORKER_CONVERSATION_PREFIX } from "../transcripts/turn-extractor";
import type { VerifiedConversation } from "./conversation-ownership";

/**
 * Installed per request by a transport that independently verifies the conversation doing the work.
 * Never derive this evidence from command arguments, caller metadata or the workspace creator.
 */
export type TaskConversationSource = (
  taskId: string
) => Promise<{ projectId: string; agentId: string } | null>;

/** Opt in only at a trusted service boundary. An empty configuration cannot start work. */
export interface TaskOwnershipConfig {
  source?: TaskConversationSource;
  now?: () => Date;
}

export interface VerifiedTaskConversation extends VerifiedConversation {
  harness: "claude_code" | "codex";
  agentSessionId: string;
}

/** Check the provider's address format after the caller has been independently verified. */
export function validTaskConversationId(
  harness: VerifiedTaskConversation["harness"],
  id: unknown
): id is string {
  if (typeof id !== "string") return false;
  if (UUID_RE.test(id)) return true;
  // Match ingestCodexConversation. Worker records are not conversations.
  return (
    harness === "codex" &&
    /^[a-zA-Z0-9_-]+$/.test(id) &&
    !id.startsWith(WORKER_CONVERSATION_PREFIX) &&
    scrubValueDeep(id).redactions.length === 0
  );
}

function conversationHarness(kind: string): VerifiedTaskConversation["harness"] | null {
  switch (kind) {
    case KNOWN_KINDS.CODEX:
      return "codex";
    case KNOWN_KINDS.CLAUDE_CODE:
      return "claude_code";
    default:
      return null;
  }
}

export async function resolveTaskConversation(
  taskId: string,
  source?: TaskConversationSource
): Promise<VerifiedTaskConversation | null> {
  const evidence = await source?.(taskId);
  if (!evidence) return null;
  const { projectId, agentId } = evidence;
  if (!projectId || projectId.trim() !== projectId) return null;
  const actor = parseAgentId(agentId);
  if (!actor || actor.scope !== "conv" || actor.parent) return null;
  const harness = conversationHarness(actor.kind);
  if (!harness || !validTaskConversationId(harness, actor.id)) return null;
  const agentSessionId = UUID_RE.test(actor.id) ? actor.id.toLowerCase() : actor.id;
  const address = { projectId, harness, agentSessionId };
  return { ...address, conversationId: taskConversationReference(address) };
}

/** Knowing this stable reference proves nothing about the caller. */
export function taskConversationReference(
  address: Omit<VerifiedTaskConversation, "conversationId">
): string {
  const { projectId, harness, agentSessionId } = address;
  const tuple = JSON.stringify(["minsky:conversation:v1", projectId, harness, agentSessionId]);
  return new Bun.CryptoHasher("sha256").update(tuple).digest("hex");
}
