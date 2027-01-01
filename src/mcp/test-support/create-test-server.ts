import type { OAuthIdentityProvider, OAuthValidationResult } from "@minsky/domain/oauth/types";
import { MinskyMCPServer, type MinskyMCPServerOptions } from "../server";

/**
 * Builds a server for a test (mt#5856).
 *
 * A server that notices its code is out of date ends its process about 200 ms after the last open
 * request. In a test process that ends every test file still to come, so here the exit does
 * nothing. A test about the exit passes its own `exit`.
 */
export function createTestServer(options: MinskyMCPServerOptions = {}): MinskyMCPServer {
  return new MinskyMCPServer({ exit: () => {}, ...options });
}

/**
 * Bind an in-process HTTP app on an OS-assigned port and return the app's
 * server plus the concrete port it landed on. Awaits the `listening` event so
 * `server.address()` is populated before the port is read.
 */
export async function listenOnEphemeralPort(app: {
  listen: (port: number, host: string, cb: () => void) => import("http").Server;
}): Promise<{ server: import("http").Server; port: number }> {
  const server = await new Promise<import("http").Server>((resolve, reject) => {
    // Bind 127.0.0.1 (IPv4) EXPLICITLY, not the default any-interface bind: the
    // fetch URLs below all target `http://127.0.0.1:${port}`, and an unspecified
    // host can land on `::1` (IPv6), producing a bound port the IPv4 fetch cannot
    // reach. Explicit host keeps listen and fetch on the same interface
    // (PR #2259 R1 non-blocking).
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
    s.once("error", reject);
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error(`Expected AddressInfo from server.address(), got: ${String(addr)}`);
  }
  return { server, port: addr.port };
}

/** Build a minimal mock OAuthIdentityProvider that returns a fixed validateToken result. */
export function buildMockProvider(validateResult: OAuthValidationResult): OAuthIdentityProvider {
  return {
    async discoveryMetadata(_req) {
      return {
        issuer: "https://example.com",
        authorization_endpoint: "https://example.com/oauth/authorize",
        token_endpoint: "https://example.com/oauth/token",
        response_types_supported: ["code"],
      };
    },
    async protectedResourceMetadata(_req) {
      return {
        resource: "https://example.com/mcp",
        authorization_servers: ["https://example.com"],
      };
    },
    async registerClient(_body) {
      return {
        client_id: "c",
        redirect_uris: [],
        grant_types: [],
        token_endpoint_auth_method: "none",
      };
    },
    async authorize(_req, _res) {},
    async token(_req, _res) {},
    async forwardInteraction(_req, _res) {},
    async validateToken(_bearer) {
      return validateResult;
    },
  };
}
