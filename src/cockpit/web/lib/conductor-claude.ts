// Client for the private Claude reading endpoint (mt#5628). The server projects
// the reading to the fields `parseAssessment` whitelists; this only classifies
// the HTTP outcome into a plain-language reason.

export type ClaudeUnavailableReason =
  | "not-signed-in"
  | "no-reading"
  | "unavailable"
  | "denied"
  | "network";

export type ClaudeFetch =
  | { status: "ok"; text: string }
  | { status: "unavailable"; reason: ClaudeUnavailableReason };

export const claudeReasonCopy: Record<ClaudeUnavailableReason, string> = {
  "not-signed-in":
    "Claude limits aren’t available: Claude Code isn’t signed in on the computer running Minsky.",
  "no-reading":
    "Claude limits aren’t available yet: Claude Code hasn’t recorded a usage reading on this computer.",
  unavailable: "Claude limits are unavailable right now: the reading couldn’t be collected.",
  denied:
    "Claude limits aren’t shown here: this device isn’t verified as the owner of this cockpit.",
  network: "Claude limits couldn’t be requested: the cockpit didn’t answer.",
};

const REASONS: ReadonlySet<string> = new Set(["not-signed-in", "no-reading", "unavailable"]);

// A read that never answers must not hold a visible page's schedule open.
const REQUEST_TIMEOUT_MS = 10_000;

/**
 * `signal` cancels the request (the page passes its query's signal, so leaving the
 * page aborts an in-flight read); the request is also bounded by `timeoutMs`.
 */
export async function fetchClaudeReading(
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
  timeoutMs: number = REQUEST_TIMEOUT_MS
): Promise<ClaudeFetch> {
  let res: Response;
  const bound = AbortSignal.timeout(timeoutMs);
  try {
    res = await fetchImpl("/api/conductor/claude-reading", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
      cache: "no-store",
      signal: signal ? AbortSignal.any([signal, bound]) : bound,
    });
  } catch {
    // intentional-swallow: a failed request is reported as "network", never thrown into the page
    return { status: "unavailable", reason: "network" };
  }
  if (res.status === 403 || res.status === 401) {
    return { status: "unavailable", reason: "denied" };
  }
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    // intentional-swallow: a non-JSON answer is treated as unavailable
    return { status: "unavailable", reason: "unavailable" };
  }
  if (typeof body === "object" && body !== null) {
    const { status, reading, reason } = body as Record<string, unknown>;
    if (res.ok && status === "ok" && reading !== undefined) {
      return { status: "ok", text: JSON.stringify(reading) };
    }
    if (typeof reason === "string" && REASONS.has(reason)) {
      return { status: "unavailable", reason: reason as ClaudeUnavailableReason };
    }
  }
  return { status: "unavailable", reason: "unavailable" };
}
