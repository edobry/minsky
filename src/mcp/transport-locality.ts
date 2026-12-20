/**
 * Which MCP server transports this process has constructed (mt#5511).
 *
 * A stdio MCP server serves exactly one client, which spawned it, so the
 * process environment is that client's own. An HTTP server — the ADR-038
 * shared daemon — serves many connections whose identity its environment
 * does not describe. Commands that read the caller's local account state use
 * this to fail closed anywhere but a stdio-only process.
 */
export type McpServerTransport = "stdio" | "http";

export interface McpTransportRecord {
  record(transport: McpServerTransport): void;
  transports(): ReadonlySet<McpServerTransport>;
}

export function createMcpTransportRecord(): McpTransportRecord {
  const seen = new Set<McpServerTransport>();
  return {
    record: (transport) => {
      seen.add(transport);
    },
    transports: () => new Set(seen),
  };
}

/** The record for this process; `MinskyMCPServer` writes it on construction. */
export const processMcpTransports: McpTransportRecord = createMcpTransportRecord();
