import { readPaceHistory, type PaceHistory } from "./conductor-history";
import {
  refilledAtSchema,
  resetDaySchema,
  resetSchema,
  type ResetDay,
  type ResetView,
} from "./conductor-reset";
import { parseRouteTiming, type RouteTiming } from "@minsky/shared/work-outlook";
import { z } from "zod";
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

const instant = z.int().min(0).max(8_640_000_000_000_000);
const refreshSchema = z.object({
  state: z.enum(["current", "updating", "waiting", "unavailable"]),
  earliestAt: instant.nullable(),
});
export type Refresh = z.infer<typeof refreshSchema>;

// The last confirmed worker response and the renewal of the week it belongs to.
// Whether that week is the current one depends on the clock, so the reader's hook decides it.
const workerActivitySchema = z
  .strictObject({ lastInferenceAt: instant, resetAt: instant })
  .refine(({ lastInferenceAt, resetAt }) => lastInferenceAt < resetAt);
export type WorkerActivity = z.infer<typeof workerActivitySchema>;

export type ReadingResult = {
  refresh?: Refresh;
  outlook?: RouteTiming;
  resetOutlook?: ResetView;
  resetDay?: ResetDay;
  refilledAt?: number;
  paceHistory?: PaceHistory;
} & (
  | {
      status: "ok";
      text: string;
      checksStopped?: true;
      notice?: BoostNotice;
      workerActivity?: WorkerActivity;
    }
  | { status: "unavailable"; reason: ReadingReason }
);

export type ClaudeUnavailableReason = ReadingReason;
export type ClaudeFetch = ReadingResult;

/** The same reasons in one or two words, for the first screen. */
export const readingAlert: Record<ReadingReason, string> = {
  "not-signed-in": "Signed out",
  "no-reading": "No usage yet",
  unavailable: "Unavailable",
  denied: "No access",
  network: "Offline",
};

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

// Worker activity is evidence beside the quota sample, so it never reaches the assessment
// text, even when it is malformed or came with another provider's reading.
function splitReading(reading: unknown): { assessment: unknown; activity?: WorkerActivity } {
  if (typeof reading !== "object" || reading === null || Array.isArray(reading))
    return { assessment: reading };
  const { workerActivity, ...assessment } = reading as Record<string, unknown>;
  const attested = assessment.kind === "assessment" && assessment.provider === "anthropic";
  return {
    assessment,
    activity: attested ? workerActivitySchema.safeParse(workerActivity).data : undefined,
  };
}

// Cancel outstanding reads on unmount and bound stalled requests.
const REQUEST_TIMEOUT_MS = 10_000;
export function fetchClaudeReading(
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
  timeoutMs = REQUEST_TIMEOUT_MS,
  visit = false
) {
  return fetchReading("claude", fetchImpl, signal, timeoutMs, visit);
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
  timeoutMs: number,
  visit = false
): Promise<ReadingResult> {
  let res: Response;
  const bound = AbortSignal.timeout(timeoutMs);
  try {
    res = await fetchImpl(`/api/conductor/${provider}-reading`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(provider === "claude" && visit ? { "X-Minsky-Conductor-Refresh": "visit" } : {}),
      },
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
    const refresh =
      provider === "claude"
        ? refreshSchema.safeParse((body as Record<string, unknown>).refresh).data
        : undefined;
    const resetDay =
      provider === "codex"
        ? resetDaySchema.safeParse((body as Record<string, unknown>).resetDay).data
        : undefined;
    const extra = { ...(refresh && { refresh }), ...(resetDay && { resetDay }) };
    if (res.ok && status === "ok" && reading !== undefined) {
      const { assessment, activity } = splitReading(reading);
      const text = JSON.stringify(assessment);
      const parsed = parseRouteTiming((body as Record<string, unknown>).outlook);
      const timing = parsed?.route === provider ? { outlook: parsed } : {};
      if (provider === "codex") {
        const resetOutlook = resetSchema.safeParse(
          (body as Record<string, unknown>).resetOutlook
        ).data;
        const refilledAt = refilledAtSchema.safeParse(
          (body as Record<string, unknown>).refilledAt
        ).data;
        const paceHistory = readPaceHistory((body as Record<string, unknown>).paceHistory);
        return {
          status: "ok",
          text,
          ...timing,
          ...extra,
          ...(resetOutlook && { resetOutlook }),
          ...(paceHistory && { paceHistory }),
          ...(refilledAt !== undefined && { refilledAt }),
        };
      }
      const boost = parseNotice(notice);
      return {
        status: "ok",
        text,
        ...timing,
        ...extra,
        ...(automaticChecks === "stopped" && { checksStopped: true }),
        ...(boost && { notice: boost }),
        ...(activity && { workerActivity: activity }),
      };
    }
    if (typeof reason === "string" && REASONS.has(reason)) {
      return { status: "unavailable", reason: reason as ReadingReason, ...extra };
    }
  }
  return { status: "unavailable", reason: "unavailable" };
}
