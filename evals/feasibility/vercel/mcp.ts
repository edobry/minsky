/**
 * A synthetic Streamable HTTP MCP server on loopback (mt#5486), standing in for Minsky's own
 * `minsky mcp start --http`. It records every JSON-RPC method it receives, so the probe can tell
 * tool REGISTRATION (`tools/list` answered and the tool offered to the model) apart from tool
 * INVOCATION (`tools/call` received).
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";

export class ProbeMcp {
  readonly methods: string[] = [];
  readonly calls: { tool: string; args: unknown }[] = [];
  readonly server: ReturnType<typeof Bun.serve>;

  constructor() {
    this.server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (req) => {
        if (req.method === "POST") {
          const body = await req.clone().json().catch(() => null);
          for (const m of Array.isArray(body) ? body : [body]) if (m?.method) this.methods.push(m.method);
        }
        // Stateless: one server + transport per request, as the SDK recommends for this mode.
        const mcp = new McpServer({ name: "probe", version: "1.0.0" });
        mcp.registerTool(
          "probe_echo",
          { description: "Echo a word back (mt#5486 synthetic MCP tool).", inputSchema: { word: z.string() } },
          async ({ word }) => {
            this.calls.push({ tool: "probe_echo", args: { word } });
            return { content: [{ type: "text", text: `probe-echo:${word}` }] };
          }
        );
        const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
        await mcp.connect(transport);
        return transport.handleRequest(req);
      },
    });
  }

  get url(): string {
    return `http://127.0.0.1:${this.server.port}/mcp`;
  }

  stop(): void {
    this.server.stop(true);
  }
}
