/**
 * Which MCP server transports this process has constructed (mt#5511).
 *
 * A standalone stdio client owns its process. A shared HTTP daemon handles many
 * clients. Its transport set alone never proves a caller may read host state.
 * For specific host reads, the personal daemon can attest its bearer match for
 * the lifetime of the individual request. This carries no credential or user ID.
 */
import { AsyncLocalStorage } from "node:async_hooks";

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

interface ReadLease {
  active: boolean;
}

const daemonReads = new AsyncLocalStorage<ReadLease>();

/** Only the personal daemon's HTTP auth gate may open this scope.
 * Express returns from next() before asynchronous tool work completes. Revoke
 * on both normal and aborted responses, including for work that outlives them.
 */
export function withDaemonHostReads(
  response: { once(event: "finish" | "close", listener: () => void): unknown },
  next: () => void
): void {
  const lease = { active: true };
  const revoke = () => {
    lease.active = false;
  };
  response.once("finish", revoke);
  response.once("close", revoke);
  daemonReads.run(lease, next);
}

export function hasDaemonHostReads(): boolean {
  return daemonReads.getStore()?.active === true;
}
