/**
 * For `tailnet-key-tool.test.ts`: asks a real server for `session_tailnet_key`, as the connector
 * does, in a process of its own, so that the test reads every log line the process writes. It
 * prints the answer's first block on a line that begins with `answer:`. The key is invented.
 */
import "reflect-metadata";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { CommandMapper } from "../../mcp/command-mapper";
import { CONNECTOR_CLIENT_NAME } from "../../mcp/connector-caller";
import { MinskyMCPServer } from "../../mcp/server";
import { sharedCommandRegistry } from "../shared/command-registry";
import { createSessionTailnetKeyCommand } from "../shared/commands/session/tailnet-key-command";
import { registerSessionCommandsWithMcp } from "./shared-command-integration";

export const FIXTURE_KEY = "tskey-auth-INVENTED-realserver123";
export const ANSWER_PREFIX = "answer:";
/** As the first argument: the server runs older code than the checkout, as for a while after a merge. */
export const STALE = "stale";
const TAG = "tag:cloud-worker";
const TOOL = "session_tailnet_key";

async function main() {
  const command = createSessionTailnetKeyCommand({
    loadConfig: async () => ({
      claudeCloud: { workerTag: TAG },
      tailscale: { oauthClientSecret: "tskey-client-INVENTED" },
    }),
    fetch: async (url) =>
      url.endsWith("/oauth/token")
        ? Response.json({ access_token: "invented-token" })
        : Response.json({
            id: "k1",
            key: FIXTURE_KEY,
            created: "2026-01-01T00:00:00Z",
            expires: "2026-01-01T00:15:00Z",
            capabilities: {
              devices: { create: { ephemeral: true, preauthorized: true, tags: [TAG] } },
            },
          }),
    now: () => 0,
    // A runner has no Tailscale client either.
    relayHosts: async () => [],
  });
  // A runner has no developer setup, and the server would refuse the call there.
  sharedCommandRegistry.registerCommand({ ...command, requiresSetup: false });
  const server = new MinskyMCPServer({
    name: "Test Server",
    version: "1.0.0",
    transportType: "stdio",
    projectContext: { repositoryPath: "/mock/test-repo" },
    // A stale server ends its process soon after a call. Here the answer has to be printed first.
    exit: () => {},
  });
  if (process.argv[2] === STALE) {
    const stalenessDetector = {
      isCurrentlyStale: () => true,
      getStaleWarning: () => "loaded from commit abc12345 but the workspace is now at def67890",
    };
    Object.assign(server, { stalenessDetector });
  }
  registerSessionCommandsWithMcp(new CommandMapper(server));
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connectTransport(serverTransport);
  const client = new Client({ name: CONNECTOR_CLIENT_NAME, version: "1.0.0" });
  await client.connect(clientTransport);

  const result = await client.callTool({
    name: TOOL,
    arguments: { cloudSession: "session_01ABCdefGHIjklMNOpqr" },
  });

  await client.close();
  await server.close();
  const [first] = result.content as { text?: string }[];
  process.stdout.write(`\n${ANSWER_PREFIX}${JSON.stringify(first?.text ?? "")}\n`);
  process.exit(result.isError ? 1 : 0);
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    // Else the process ends with code 0, and the test only sees that the answer is missing.
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
