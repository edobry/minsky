/**
 * Whether a deploy target's URL is reachable only on the machine that runs it
 * (mt#5336).
 *
 * A `local` target may be published through a tunnel (the reviewer's Funnel
 * host), which any machine can reach, or bound to loopback (the MCP daemon on
 * 127.0.0.1:48765), which only its own host can. A probe that runs elsewhere —
 * the scheduled health monitor runs on a GitHub runner — reaches its OWN
 * loopback for the second kind, so it must not probe it at all: the answer
 * would describe the runner, never the service.
 */

/** True when `url` names localhost, an IPv4 127/8 address, or IPv6 `::1`. Unparseable is false. */
export function isLoopbackUrl(url: string): boolean {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    // intentional-swallow: an unparseable URL is not a loopback target; callers probe it and report what they get.
    return false;
  }
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host === "[::1]" || host === "::1") return true;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}
