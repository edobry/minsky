import { and, eq } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { requireScopedPrArtifactId } from "@minsky/domain/provenance/pr-artifact-id";
import { provenanceTable } from "@minsky/domain/storage/schemas/provenance-schema";
import { ProvenanceService } from "@minsky/domain/provenance/provenance-service";
import { AgentTranscriptService } from "@minsky/domain/provenance/transcript-service";
import type { AuthorshipJudge } from "@minsky/domain/provenance/authorship-judge";
import type { ConversationId } from "@minsky/domain/ids";
import type { TierSignals } from "@minsky/domain/provenance/types";

export function parseRequest(args: string[]) {
  const [key, path, action] = args;
  if (
    !key ||
    !path ||
    path.startsWith("-") ||
    args.length > 3 ||
    (action !== undefined && action !== "--execute")
  ) {
    throw new Error("Expected host/owner/repo#number transcript.jsonl [--execute]");
  }
  return { key: requireScopedPrArtifactId(key), path, execute: action === "--execute" };
}

export async function runCheck(
  db: PostgresJsDatabase,
  request: ReturnType<typeof parseRequest>,
  judge?: Pick<AuthorshipJudge, "evaluateTranscript">
) {
  const key = requireScopedPrArtifactId(request.key);
  const rows = await db
    .select()
    .from(provenanceTable)
    .where(and(eq(provenanceTable.artifactId, key), eq(provenanceTable.artifactType, "pr")))
    .limit(2);
  const record = rows[0];
  if (rows.length !== 1 || !record?.sessionId) {
    throw new Error("Expected exactly one scoped PR record with a workspace ID");
  }
  if (!request.execute) return { mode: "preview", key };
  if (!judge) throw new Error("Missing judge for execution");

  // This manual round trip uses its own synthetic key. Never overwrite a real conversation.
  const conversationId = crypto.randomUUID() as ConversationId;
  const transcripts = new AgentTranscriptService(db);
  await transcripts.ingestTranscript(conversationId, request.path);
  const messages = await transcripts.getTranscript(conversationId);
  if (!messages?.length) throw new Error("No transcript messages ingested");
  const signals: TierSignals = {
    taskOrigin: record.taskOrigin as TierSignals["taskOrigin"],
    specAuthorship: record.specAuthorship as TierSignals["specAuthorship"],
    initiationMode: record.initiationMode as TierSignals["initiationMode"],
  };
  const judgment = await judge.evaluateTranscript(messages, signals);
  const service = new ProvenanceService(db);
  await service.updateWithJudgment(key, "pr", judgment);
  const saved = await service.getProvenanceForArtifact(key, "pr");
  if (saved?.id !== record.id || saved.authorshipTier !== judgment.tier) {
    throw new Error("Scoped PR judgment could not be verified");
  }
  return { mode: "executed", key, tier: saved.authorshipTier };
}
