/**
 * What a running service says about itself on its health endpoint: the commit
 * it started from, when it started, the state of its database schema and its
 * process id.
 *
 * Read in one place so the local deployment adapter (which judges whether an
 * instance runs a change) and the cockpit's status cards (which show the same
 * facts) cannot disagree about what a health body means. Every field is
 * optional on the wire: a service reports what it knows, and a missing field is
 * "not reported", never a failure.
 */

/**
 * What the instance says about its database schema, when it says anything.
 * Mirrors `SchemaStatus` (persistence/schema-status.ts) as read off the wire.
 */
export type ReportedSchema =
  | { state: "current" }
  | {
      state: "behind";
      pendingTags: string[];
      /** The command the instance says applies them, or null when it names none. */
      apply: string | null;
    }
  | { state: "unknown"; reason: string };

/**
 * Why a service that restarts itself has not done so yet, and the limit on that,
 * as the service itself reports it (`restartWait` on its health body, mt#5830).
 * The limits are declared by the service; a reader copies none of them.
 */
export type RestartWait =
  /**
   * It looks for new code only when a request arrives (the MCP daemon), at most
   * once per `checkIntervalSeconds`. `secondsSinceCheck` is how long ago a
   * request last had it look, or null when none has since it started.
   */
  | { waitsFor: "request"; checkIntervalSeconds: number; secondsSinceCheck: number | null }
  /**
   * It knows it has to restart and is letting running work finish (the reviewer
   * and ops daemons). `maxWaitSeconds` is the longest it holds the restart,
   * counted like `waitedSeconds` from when it saw the new code.
   */
  | { waitsFor: "running-work"; waitedSeconds: number; maxWaitSeconds: number };

export interface ReportedRuntime {
  /** Git commit the process started from, or null when not reported. */
  commit: string | null;
  /** ISO time the process started, or null when not reported. */
  startedAt: string | null;
  /** Null when the body carries no recognisable `schema`. */
  schema: ReportedSchema | null;
  /** The process id the instance reports, or null when it reports none. */
  pid: number | null;
  /** Null when the instance reports no reason it may still be waiting to restart. */
  restartWait: RestartWait | null;
}

/** A body that reports nothing: non-JSON, not an object, or an unreachable instance. */
export const NOTHING_REPORTED: ReportedRuntime = {
  commit: null,
  startedAt: null,
  schema: null,
  pid: null,
  restartWait: null,
};

/**
 * When the instance started, as an ISO string, or null when it reports none.
 * `startedAt` (ISO) is the field the MCP daemon and reviewer report; the
 * cockpit reports `processStartedAtMs` (epoch ms) instead (mt#5485).
 */
function readReportedStart(body: Record<string, unknown>): string | null {
  const iso = body["startedAt"];
  if (typeof iso === "string" && !Number.isNaN(Date.parse(iso))) return iso;
  const ms = body["processStartedAtMs"];
  if (typeof ms === "number" && Number.isFinite(ms) && ms > 0) {
    // A finite number can still lie outside the range a Date can hold.
    const started = new Date(ms);
    return Number.isNaN(started.getTime()) ? null : started.toISOString();
  }
  return null;
}

/** Null when `raw` is not a recognisable schema report (an instance that does not report one). */
export function readReportedSchema(raw: unknown): ReportedSchema | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { state, pendingTags, reason, apply } = raw as Record<string, unknown>;
  if (state === "current") return { state };
  if (state === "behind") {
    const tags = Array.isArray(pendingTags)
      ? pendingTags.filter((tag): tag is string => typeof tag === "string")
      : [];
    return {
      state,
      pendingTags: tags,
      apply: typeof apply === "string" && apply !== "" ? apply : null,
    };
  }
  if (state === "unknown") {
    return { state, reason: typeof reason === "string" ? reason : "no reason given" };
  }
  return null;
}

const isDuration = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

/** Null when `raw` is not a recognisable restart-wait report. */
export function readReportedRestartWait(raw: unknown): RestartWait | null {
  if (typeof raw !== "object" || raw === null) return null;
  const fields = raw as Record<string, unknown>;
  const { waitsFor, checkIntervalSeconds, secondsSinceCheck } = fields;
  if (waitsFor === "request") {
    if (!isDuration(checkIntervalSeconds)) return null;
    if (secondsSinceCheck !== null && !isDuration(secondsSinceCheck)) return null;
    return { waitsFor, checkIntervalSeconds, secondsSinceCheck };
  }
  const { waitedSeconds, maxWaitSeconds } = fields;
  if (waitsFor === "running-work" && isDuration(waitedSeconds) && isDuration(maxWaitSeconds)) {
    return { waitsFor, waitedSeconds, maxWaitSeconds };
  }
  return null;
}

/** Read the self-reported runtime facts off a parsed health body. Never throws. */
export function readReportedRuntime(body: unknown): ReportedRuntime {
  if (typeof body !== "object" || body === null) return NOTHING_REPORTED;
  const fields = body as Record<string, unknown>;
  const commit = fields["commit"];
  const pid = fields["pid"];
  return {
    commit: typeof commit === "string" && commit !== "" ? commit : null,
    startedAt: readReportedStart(fields),
    schema: readReportedSchema(fields["schema"]),
    pid: typeof pid === "number" && Number.isInteger(pid) ? pid : null,
    restartWait: readReportedRestartWait(fields["restartWait"]),
  };
}
