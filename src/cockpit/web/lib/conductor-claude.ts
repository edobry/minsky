// Client for the private Conductor reading endpoints. The server projects
// the reading to the fields parseAssessment accepts. Only a confirmed stop
// warrants a notice. Enabled cannot establish that checks are succeeding.

export type ReadingReason = "not-signed-in" | "no-reading" | "unavailable" | "denied" | "network";

/**
 * A usage boost that Claude Code announces and this account has not decided. With no exact
 * times there is only its wording, which is shown as a quote.
 */
export type BoostNotice =
  | { kind: "dated"; endsAt: number; maxFactor: number }
  | { kind: "wording"; text: string };

export type ReadingResult =
  | { status: "ok"; text: string; checksStopped?: true; notice?: BoostNotice }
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

// The limits the server already applies; anything outside them is not shown.
const MAX_FACTOR = 10;
const MAX_WORDING_CHARS = 200;

function parseNotice(value: unknown): BoostNotice | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { kind, endsAt, maxFactor, text } = value as Record<string, unknown>;
  if (kind === "wording") {
    return typeof text === "string" && text !== "" && text.length <= MAX_WORDING_CHARS
      ? { kind, text }
      : undefined;
  }
  return kind === "dated" &&
    typeof endsAt === "number" &&
    Number.isSafeInteger(endsAt) &&
    typeof maxFactor === "number" &&
    maxFactor > 1 &&
    maxFactor <= MAX_FACTOR
    ? { kind, endsAt, maxFactor }
    : undefined;
}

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
    const { status, reading, reason, automaticChecks, notice } = body as Record<string, unknown>;
    if (res.ok && status === "ok" && reading !== undefined) {
      const text = JSON.stringify(reading);
      if (provider !== "claude") return { status: "ok", text };
      const boost = parseNotice(notice);
      return {
        status: "ok",
        text,
        ...(automaticChecks === "stopped" && { checksStopped: true }),
        ...(boost && { notice: boost }),
      };
    }
    if (typeof reason === "string" && REASONS.has(reason)) {
      return { status: "unavailable", reason: reason as ReadingReason };
    }
  }
  return { status: "unavailable", reason: "unavailable" };
}
