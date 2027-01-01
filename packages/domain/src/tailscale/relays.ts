/**
 * The host names of the Tailscale relays of this Mac's region. Traffic from a
 * cloud machine to the Mac goes through the Mac's relay, so these are the ones
 * that the cloud environment has to allow.
 *
 * The Mac's Tailscale client is asked twice, and only its stdout is read: it
 * prints a warning about versions on stderr. No answer means no relays; the
 * caller goes on without them and says so.
 */

import { relayHosts } from "../session/cloud/environment-hosts";

/** By name first; the server on the Mac may have a shorter PATH than a terminal. */
export const TAILSCALE_PROGRAMS = [
  "tailscale",
  "/opt/homebrew/bin/tailscale",
  "/usr/local/bin/tailscale",
  "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
] as const;

export const RELAY_CALL_LIMIT_MS = 5_000;

export interface TailscaleAnswer {
  exitCode: number;
  stdout: string;
  timedOut: boolean;
}

/** Never throws: a program that is not there is a failed answer. */
export type RunTailscale = (command: string[], timeoutMs: number) => Promise<TailscaleAnswer>;

export const runTailscale: RunTailscale = async (command, timeoutMs) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const child = Bun.spawn(command, { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    const limit = new Promise<TailscaleAnswer>((resolve) => {
      timer = setTimeout(() => {
        child.kill("SIGKILL");
        resolve({ exitCode: 1, stdout: "", timedOut: true });
      }, timeoutMs);
    });
    const answer = Promise.all([new Response(child.stdout).text(), child.exited]).then(
      ([stdout, exitCode]) => ({ exitCode, stdout, timedOut: false })
    );
    return await Promise.race([answer, limit]);
  } catch {
    // intentional-swallow: a program that is not there is a failed answer.
    return { exitCode: 127, stdout: "", timedOut: false };
  } finally {
    clearTimeout(timer);
  }
};

/** Null for a text that is no JSON. Every reader checks what it takes out. */
function parsed(text: string) {
  try {
    return JSON.parse(text);
  } catch {
    // intentional-swallow: an answer that is no JSON is no answer.
    return null;
  }
}

/** The relay hosts in `derpMap` of the region with the code `region`. */
function hostsOfRegion(derpMap: unknown, region: string): string[] {
  const regions = (derpMap as { Regions?: unknown } | null)?.Regions;
  if (typeof regions !== "object" || regions === null) return [];
  const names = Object.values(regions).flatMap((entry) => {
    const { RegionCode, Nodes } = (entry ?? {}) as { RegionCode?: unknown; Nodes?: unknown };
    if (RegionCode !== region || !Array.isArray(Nodes)) return [];
    return Nodes.flatMap((node) => {
      const { HostName, STUNOnly } = (node ?? {}) as { HostName?: unknown; STUNOnly?: unknown };
      return STUNOnly === true ? [] : [HostName];
    });
  });
  return relayHosts(names);
}

/** The relay hosts of this Mac's region, or none when the client does not tell. */
export async function regionRelayHosts(run: RunTailscale = runTailscale): Promise<string[]> {
  for (const program of TAILSCALE_PROGRAMS) {
    const status = await run([program, "status", "--json"], RELAY_CALL_LIMIT_MS);
    // A client that is there and does not answer will not answer under another name.
    if (status.timedOut) return [];
    if (status.exitCode !== 0) continue;
    const self = (parsed(status.stdout) as { Self?: { Relay?: unknown } } | null)?.Self;
    if (typeof self?.Relay !== "string" || self.Relay === "") return [];
    const map = await run([program, "debug", "derp-map"], RELAY_CALL_LIMIT_MS);
    if (map.timedOut || map.exitCode !== 0) return [];
    return hostsOfRegion(parsed(map.stdout), self.Relay);
  }
  return [];
}
