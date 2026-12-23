/**
 * Which connection key, if any, the Layer 1 identity fallback hashes (mt#5446).
 *
 * An HTTP server multiplexes many connections in one process, so a hash over
 * its own pid and start time would give every caller that declares nothing the
 * same id — and a new one on every restart. Each HTTP connection's per-session
 * key names the connection instead. A stdio server is one client per process:
 * its process signals already name the client, and the fixed
 * `STDIO_SESSION_KEY` would name nothing, so it gets no key and its fallback id
 * is unchanged.
 */
import { STDIO_SESSION_KEY } from "./disconnect-tracker";

export function layer1ConnectionKeyFor(sessionKey: string | undefined): string | undefined {
  if (sessionKey === undefined || sessionKey === STDIO_SESSION_KEY) return undefined;
  return sessionKey;
}
