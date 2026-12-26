import type { Server } from "@modelcontextprotocol/server";
import { log } from "@minsky/shared/logger";
import { createHash } from "node:crypto";
import { requestMetaOf, type RequestExtras } from "@minsky/domain/agent-identity/layer2";
import { KNOWN_KINDS, normalizeClientInfoNameToKind } from "@minsky/domain/agent-identity/kinds";

type CodexCallDiagnostic = { tool: string; unverifiedCodexThreadSha256: string };
// A void callback would allow an async observer and unhandled rejections.
export type CodexCallObserver = (detail: CodexCallDiagnostic) => undefined;

// Match UUIDs with a version and RFC variant, including the v7 IDs emitted by Desktop.
const THREAD_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Correlate a registered tool with the thread claimed on this request. Both the
 * client name and metadata are self-reported. Never feed this to actor resolution,
 * dispatch, claims or private routing. A digest allows comparison with a known
 * chat without writing its raw ID to the log. It remains linkable across calls.
 */
export function codexCallDiagnostic(
  clientName: string | undefined,
  extras: RequestExtras | undefined,
  tool: string
): CodexCallDiagnostic | undefined {
  // Keep Desktop's MCP name local here. Adding it to the shared kind table
  // would also change the existing process identities for this client.
  if (
    clientName !== "codex-mcp-client" &&
    clientName !== "codex" &&
    normalizeClientInfoNameToKind(clientName) !== KNOWN_KINDS.CODEX
  ) {
    return undefined;
  }
  const threadId = requestMetaOf(extras)?.threadId;
  if (typeof threadId !== "string" || !THREAD_UUID.test(threadId)) return undefined;
  return {
    tool,
    unverifiedCodexThreadSha256: createHash("sha256").update(threadId.toLowerCase()).digest("hex"),
  };
}

function logDiagnostic(detail: CodexCallDiagnostic): undefined {
  log.debug("Unverified Codex chat correlation", detail);
}

export function reportCodexCall(
  server: Pick<Server, "getClientVersion">,
  extras: RequestExtras | undefined,
  tool: string,
  observe: CodexCallObserver = logDiagnostic
): void {
  try {
    // Gate before computing the digest, including when a replacement sink is present.
    // The agent logger honors runtime level changes. The stderr sink uses its startup level.
    if (log.diagnosticSink === "discard") return;
    const level =
      log.diagnosticSink === "agent" ? log._internal.agentLogger.level : log.config.level;
    if (level !== "debug") return;
    const detail = codexCallDiagnostic(server.getClientVersion()?.name, extras, tool);
    if (detail) observe(detail);
  } catch {
    // intentional-swallow: neither a pre-initialization SDK error nor a broken
    // debug sink should interrupt a tool or leak request data via its error.
  }
}
