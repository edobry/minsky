/**
 * Who has an address on the Tailnet, as this Mac's Tailscale client says (mt#7148). The answer
 * decides who may call Minsky, so everything unclear is null.
 */

import { isIP } from "node:net";

import { runTailscale, TAILSCALE_PROGRAMS, type RunTailscale } from "./relays";

export const WHOIS_CALL_LIMIT_MS = 5_000;

export interface TailnetNode {
  name: string;
  tags: string[];
}

function nodeOf(text: string): TailnetNode | null {
  try {
    const node = (JSON.parse(text) as { Node?: { ComputedName?: unknown; Tags?: unknown } } | null)
      ?.Node;
    const name = node?.ComputedName;
    if (typeof name !== "string" || name === "") return null;
    const tags = Array.isArray(node?.Tags) ? node.Tags : [];
    return { name, tags: tags.filter((tag): tag is string => typeof tag === "string") };
  } catch {
    // intentional-swallow: an answer that is no JSON is no answer.
    return null;
  }
}

export async function whoIs(
  address: string,
  run: RunTailscale = runTailscale
): Promise<TailnetNode | null> {
  // Only an address becomes an argument, so that no option can be slipped in.
  if (isIP(address) === 0) return null;
  for (const program of TAILSCALE_PROGRAMS) {
    const answer = await run([program, "whois", "--json", address], WHOIS_CALL_LIMIT_MS);
    // A client that is there and does not answer will not answer under another name.
    if (answer.timedOut) return null;
    if (answer.exitCode !== 0) continue;
    return nodeOf(answer.stdout);
  }
  return null;
}
