/**
 * Who is calling through the claude.ai connector (mt#5989).
 *
 * Code, web and phone chats all report one client name. A Code chat runs this
 * repository's hooks first, and `record-connector-call` leaves a record the
 * server uses once. Other clients are not touched.
 */
import {
  consumeConnectorCallRecord,
  type ConnectorCallStore,
  type ConnectorCallTool,
} from "@minsky/shared/connector-call-record";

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

export const CONNECTOR_REFUSAL =
  "This chat cannot start workers, so nothing was created. Through this connector only a " +
  "Claude Code chat on the Mac that runs Minsky can start one, and this call carried no " +
  "record from Minsky's hooks: it is a web, phone or Chat-tab chat, or a Code chat in a " +
  "project without those hooks. Instead, open a Code chat for the Minsky project on that " +
  "Mac and ask it there.";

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

/**
 * The `callerActorId` to inject. Throws {@link CONNECTOR_REFUSAL} for a
 * connector call that would start a worker and has no record.
 */
export function connectorCallerActorId(
  input: ConnectorCallerInput,
  store: ConnectorCallStore = {}
): string {
  if (input.clientName !== CONNECTOR_CLIENT_NAME) return input.agentId;
  if (input.tool === PROMPT_TOOL) return CONNECTOR_PROMPT_CALLER_ID;
  if (!isWorkerTool(input.tool)) return input.agentId;

  const record = consumeConnectorCallRecord({ tool: input.tool, args: input.args }, store);
  if (!record) throw new Error(CONNECTOR_REFUSAL);
  return `com.anthropic.claude-code:conv:${record.conversationId}`;
}
