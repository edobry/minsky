/**
 * Shared setup for the server tests that need the main listener and the
 * Tailscale identity listener side by side (mt#5785).
 *
 * The identity port has to be known before the app is built, so it is probed
 * and released first. The main server therefore listens BEFORE the probe: the
 * operating system cannot then hand the probe the main server's own port.
 */
import { createServer } from "http";
import type { Server } from "http";
import type express from "express";
import { getResolvedTailscaleIdentityApproval } from "./server";
import { listenForTailscaleIdentity } from "./tailscale-identity-approval";

/** Attempts to get a usable identity port before giving up. */
export const MAX_IDENTITY_PORT_ATTEMPTS = 3;

/** An ephemeral loopback port that is free right now. */
async function chooseFreePort(): Promise<number> {
  const probe = createServer();
  const port = await listenOnLoopback(probe, 0);
  await closeServer(probe);
  return port;
}

export function listenOnLoopback(server: Server, port: number): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject);
      const addr = server.address();
      if (!addr || typeof addr === "string") reject(new Error("unexpected address"));
      else resolve(addr.port);
    });
  });
}

export function closeServer(server: Server): Promise<void> {
  return new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
}

export interface IdentityListenersOptions {
  /** Builds the app for one attempt, with the identity port that attempt chose. */
  buildApp: (backendPort: number) => express.Express;
  /**
   * Also listen on the identity port when the app resolved no policy, so a
   * disabled policy is proven to deny on the right listener.
   */
  listenWhenDisabled?: boolean;
  /** Injected by the helper's own tests; receives the already-listening main server. */
  choosePort?: (main: Server) => Promise<number>;
}

export interface IdentityListeners {
  server: Server;
  identityServer: Server | null;
  port: number;
  identityPort: number;
  close: () => Promise<void>;
}

/**
 * Start both listeners. A lost identity port (taken between the probe and the
 * bind, or equal to the main port) is retried with fresh servers a bounded
 * number of times; the last attempt's own error is then thrown. Tests that
 * assert a refusal must NOT use this: the retry would hide what they check.
 */
export async function startIdentityListeners(
  options: IdentityListenersOptions,
  attempt = 1
): Promise<IdentityListeners> {
  const { buildApp, listenWhenDisabled = false, choosePort = chooseFreePort } = options;
  const server = createServer();
  const port = await listenOnLoopback(server, 0);
  let identityPort: number | undefined;
  try {
    identityPort = await choosePort(server);
    const app = buildApp(identityPort);
    server.on("request", app);
    const policy = getResolvedTailscaleIdentityApproval(app);
    let identityServer: Server | null = null;
    if (policy) {
      identityServer = await listenForTailscaleIdentity(app, policy, port);
    } else if (listenWhenDisabled) {
      identityServer = createServer(app);
      await listenOnLoopback(identityServer, identityPort);
    }
    const close = async () => {
      if (identityServer) await closeServer(identityServer);
      await closeServer(server);
    };
    return { server, identityServer, port, identityPort, close };
  } catch (err) {
    await closeServer(server);
    const lostPort = identityPort === port || (err as NodeJS.ErrnoException).code === "EADDRINUSE";
    if (!lostPort || attempt >= MAX_IDENTITY_PORT_ATTEMPTS) throw err;
    return startIdentityListeners(options, attempt + 1);
  }
}
