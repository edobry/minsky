/**
 * Who is calling through the claude.ai connector (mt#5989).
 *
 * Code, web and phone chats all report one client name. A Code chat runs this
 * repository's hooks first, and `record-connector-call` leaves a record the
 * server uses once. Other clients are not touched.
 */
import {
  consumeConnectorCallRecord,
  consumeDuplicateSkip,
  type ConnectorCallStore,
  type ConnectorCallTool,
  type DuplicateSkip,
} from "@minsky/shared/connector-call-record";

/**
 * The workspace file tools also receive the caller, to remember which path-scoped
 * rules a chat was shown (mt#6159). Passed on from here because `server.ts` is at
 * its line limit and already imports this module.
 */
import { SCOPED_RULE_TOOL_NAMES } from "@minsky/domain/session/scoped-rule-delivery";
import { KNOWN_KINDS, normalizeClientInfoNameToKind } from "@minsky/domain/agent-identity/kinds";
import { requestMetaOf, type RequestExtras } from "@minsky/domain/agent-identity/layer2";
import {
  consumeGrokConversationRecord,
  grokConversationAgentId,
  type GrokConversationStore,
} from "@minsky/shared/grok-conversation-record";

export { SCOPED_RULE_TOOL_NAMES };
export { offloadIfSingleLockWait } from "./single-lock-client-wait-guard";

const FILE_TOOLS: ReadonlySet<string> = new Set(SCOPED_RULE_TOOL_NAMES);

function isCodexClient(name: string | undefined): boolean {
  return (
    name === "codex-mcp-client" ||
    name === "codex" ||
    normalizeClientInfoNameToKind(name) === KNOWN_KINDS.CODEX
  );
}

/** Client names select guidance only. Never use them to change a claim or permission. */
export function injectCaller(
  input: ConnectorCallerInput & { args: Record<string, unknown>; extras?: RequestExtras },
  takeSkip: (call: DuplicateSkip) => boolean = consumeDuplicateSkip,
  grokStore: GrokConversationStore = {}
): string {
  const grok = consumeGrokConversationRecord({ tool: input.tool, args: input.args }, grokStore);
  const grokId = grok ? grokConversationAgentId(grok.conversationId) : null;
  const resolved = grokId ? { callerActorId: grokId, agentId: grokId } : connectorCaller(input);
  input.args.callerActorId = resolved.callerActorId;
  // Always remove a supplied marker. Only a matching single-use hook record
  // may add the advisory. The self-reported IDs never select an identity.
  if (input.tool === "tasks.create") {
    delete input.args.duplicateProbeSkip;
    const meta = requestMetaOf(input.extras);
    const sessionId = meta?.sessionId;
    const callId = meta?.callId;
    if (
      isCodexClient(input.clientName) &&
      !input.args.parent &&
      typeof sessionId === "string" &&
      sessionId.trim() &&
      typeof callId === "string" &&
      callId.trim() &&
      takeSkip({ client: "codex", sessionId, callId, args: input.args })
    ) {
      input.args.duplicateProbeSkip = "skipped";
    }
  }
  if (FILE_TOOLS.has(input.tool)) {
    input.args.codexRuleView = isCodexClient(input.clientName);
  }
  return resolved.agentId;
}

export const CONNECTOR_CLIENT_NAME = "Anthropic/ClaudeAI";

/**
 * Claude Code with no conversation. A connector prompt is shaped for Claude Code
 * whoever asks: it starts nothing, and names the skills to load.
 */
export const CONNECTOR_PROMPT_CALLER_ID = "com.anthropic.claude-code:proc:claude-app-connector";

const WORKER_TOOLS: ReadonlySet<string> = new Set<ConnectorCallTool>([
  "tasks.dispatch",
  "tasks.dispatch-recover",
]);
const PROMPT_TOOL = "session.generate_prompt";

/**
 * The ask tools that are told who calls them, beside `asks.create`. An answer goes back to
 * the chat that filed the Ask, and only that chat is given a new receipt with its own edit.
 * Kept here because `server.ts` is at its length limit.
 */
export const ASK_TOOLS_NEEDING_CALLER = [
  "asks.list",
  "asks.respond",
  "asks.wait-for-response",
  "asks.edit",
] as const;

export const CONNECTOR_REFUSAL =
  "This chat cannot start or recover workers, so nothing was created or changed. Through " +
  "this connector only a Claude Code chat on the Mac that runs Minsky can, and this call " +
  "carried no record from Minsky's hooks: it is a web, phone or Chat-tab chat, or a Code " +
  "chat in a project without those hooks. Instead, open a Code chat for the Minsky project " +
  "on that Mac and ask it there.";

export interface ConnectorCallerInput {
  clientName: string | undefined;
  /** The tool's registered name. */
  tool: string;
  args: unknown;
  /** The identity the server resolved for the request. */
  agentId: string;
}

function isWorkerTool(tool: string): tool is ConnectorCallTool {
  return WORKER_TOOLS.has(tool);
}

export interface ConnectorListing {
  /** Listed instead of a tool's `inputSchema` to a caller through the connector (mt#6191). */
  connectorInputSchema?: object;
}

/**
 * The schema `tools/list` shows this client. Every chat on the connector reports
 * one client name, Code chats too, and listing leaves no record to tell them
 * apart, so all of them get the connector's list.
 */
export function listedSchema(
  tool: ConnectorListing & { inputSchema?: object },
  client: { name?: string } | undefined
): object | undefined {
  const connector = client?.name === CONNECTOR_CLIENT_NAME;
  return (connector ? tool.connectorInputSchema : undefined) ?? tool.inputSchema;
}

export interface ConnectorCaller {
  /** What the server injects into the tool's arguments. */
  callerActorId: string;
  /** Who the rest of the request is attributed to: task claims among it. */
  agentId: string;
}

/**
 * Who this call is from. Throws {@link CONNECTOR_REFUSAL} for a connector call
 * that would start or recover a worker and has no record.
 */
export function connectorCaller(
  input: ConnectorCallerInput,
  store: ConnectorCallStore = {}
): ConnectorCaller {
  const unchanged = { callerActorId: input.agentId, agentId: input.agentId };
  if (input.clientName !== CONNECTOR_CLIENT_NAME) return unchanged;
  // The prompt identity names no chat, so nothing is attributed to it.
  if (input.tool === PROMPT_TOOL) {
    return { ...unchanged, callerActorId: CONNECTOR_PROMPT_CALLER_ID };
  }
  if (!isWorkerTool(input.tool)) return unchanged;

  const record = consumeConnectorCallRecord({ tool: input.tool, args: input.args }, store);
  if (!record) throw new Error(CONNECTOR_REFUSAL);
  // One identity for the whole request, so the chat's own claims are not read as a peer's.
  const chat = `com.anthropic.claude-code:conv:${record.conversationId}`;
  return { callerActorId: chat, agentId: chat };
}
