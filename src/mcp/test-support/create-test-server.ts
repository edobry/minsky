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
