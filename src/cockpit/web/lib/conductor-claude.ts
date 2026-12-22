// Client for the private Conductor reading endpoints. The server projects
// the reading to the fields parseAssessment accepts. Only a confirmed stop
// warrants a notice. Enabled cannot establish that checks are succeeding.

export type ReadingReason = "not-signed-in" | "no-reading" | "unavailable" | "denied" | "network";

export type ReadingResult =
  | { status: "ok"; text: string; checksStopped?: true }
  | { status: "unavailable"; reason: ReadingReason };

export type ClaudeUnavailableReason = ReadingReason;
export type ClaudeFetch = ReadingResult;

export const codexReasonCopy: Record<ReadingReason, string> = {
  "not-signed-in": "Cockpit couldn’t verify a local Codex sign-in on this Mac.",
  "no-reading": "Waiting for Codex to record usage on this Mac.",
  unavailable: "Codex usage history is unavailable. Cockpit will check again.",
  denied: "This device doesn’t have access to Codex limits.",
  network: "Cockpit didn’t respond. Codex limits will update when it reconnects.",
};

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

// Cancel outstanding reads on unmount and bound stalled requests.
const REQUEST_TIMEOUT_MS = 10_000;
export function fetchClaudeReading(
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
  timeoutMs = REQUEST_TIMEOUT_MS
) {
  return fetchReading("claude", fetchImpl, signal, timeoutMs);
}
export function fetchCodexReading(
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
  timeoutMs = REQUEST_TIMEOUT_MS
) {
  return fetchReading("codex", fetchImpl, signal, timeoutMs);
}
async function fetchReading(
  provider: "claude" | "codex",
  fetchImpl: typeof fetch,
  signal: AbortSignal | undefined,
  timeoutMs: number
): Promise<ReadingResult> {
  let res: Response;
  const bound = AbortSignal.timeout(timeoutMs);
  try {
    res = await fetchImpl(`/api/conductor/${provider}-reading`, {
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
    const { status, reading, reason, automaticChecks } = body as Record<string, unknown>;
    if (res.ok && status === "ok" && reading !== undefined) {
      const text = JSON.stringify(reading);
      return provider === "claude" && automaticChecks === "stopped"
        ? { status: "ok", text, checksStopped: true }
        : { status: "ok", text };
    }
    if (typeof reason === "string" && REASONS.has(reason)) {
      return { status: "unavailable", reason: reason as ReadingReason };
    }
  }
  return { status: "unavailable", reason: "unavailable" };
}
