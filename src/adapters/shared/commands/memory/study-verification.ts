import { Server } from "@modelcontextprotocol/server";
import {
  createStudyVerifier,
  type StudyPermit,
  type StudyServices,
  type StudyVerdict,
} from "@minsky/domain/memory/study-verifier";
import { CommandCategory, createSharedCommandRegistry } from "../../command-registry";

const name = "memory.verify_study";
const denied: StudyVerdict = { outcome: "inconclusive" };

function reply(value: unknown) {
  // Project onto the two booleans even when an internal receipt carries
  // additional operational evidence. No error or metadata reaches the wire.
  let answer: StudyVerdict = denied;
  if (
    value !== null &&
    typeof value === "object" &&
    Object.keys(value).length === 2 &&
    "inventory_matches" in value &&
    typeof value.inventory_matches === "boolean" &&
    "eligible_matches" in value &&
    typeof value.eligible_matches === "boolean"
  ) {
    answer = {
      inventory_matches: value.inventory_matches,
      eligible_matches: value.eligible_matches,
    };
  }
  return { content: [{ type: "text" as const, text: JSON.stringify(answer) }] };
}

/**
 * One controller, bound to a separately authenticated owner before connection.
 * Keep this registry private. The general command mapper can report unexpected
 * argument names and the shared daemon can capture the original request.
 * Neither path is appropriate for this operation.
 */
export function createStudyController(expected: StudyPermit, services: StudyServices) {
  const registry = createSharedCommandRegistry();
  const verify = createStudyVerifier(expected, services);
  const description = "Compare the registered surviving inventory and eligible memories once.";
  registry.registerCommand({
    id: name,
    category: CommandCategory.MEMORY,
    name: "verify_study",
    description,
    parameters: {},
    async execute(args, context) {
      if (Reflect.ownKeys(args).length) return denied;
      const { verdict } = await verify(context.callSignal);
      return verdict;
    },
  });

  const server = new Server(
    { name: "minsky-study", version: "1" },
    { capabilities: { tools: {} } }
  );
  server.setRequestHandler("tools/list", async () => ({
    tools: [
      {
        name,
        description,
        inputSchema: { type: "object" as const, properties: {}, additionalProperties: false },
      },
    ],
  }));
  server.setRequestHandler("tools/call", async (request, context) => {
    try {
      if (request.params.name !== name) return reply(denied);
      const command = registry.getCommand(name);
      if (!command) return reply(denied);
      const result = await command.execute(request.params.arguments ?? {}, {
        interface: "mcp",
        // A disconnected controller must also cancel the operation.
        callSignal: context.mcpReq.signal,
      });
      return reply(result);
    } catch {
      // intentional-swallow: underlying exceptions can include private data.
      return reply(denied);
    }
  });
  return server;
}
