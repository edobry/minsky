/** A visible owner visit may request one check on the existing local collector's budget. */
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { nextEligibleAt, REFRESH_TICK_WATCHDOG_MS } from "@minsky/domain/capacity/claude-refresh";
import type { ProviderAssessment } from "@minsky/domain/capacity/provider-assessment";
import type { RefreshPolicyState } from "@minsky/domain/capacity/refresh-eligibility";
import { log } from "../utils/logger";

export interface VisitRefresh {
  readonly state: "current" | "updating" | "waiting" | "unavailable";
  readonly earliestAt: number | null;
}

/** Internal timing only. The public response is projected separately. */
export type VisitAssessment = ProviderAssessment & { readonly visitDueAt?: number };
export type RequestRefresh = () => Promise<void>;

const UNAVAILABLE: VisitRefresh = { state: "unavailable", earliestAt: null };
const UPDATING: VisitRefresh = { state: "updating", earliestAt: null };

export function visitTiming(
  assessment: ProviderAssessment,
  policy: RefreshPolicyState | "unreadable" | null,
  liveFetchedAt: number | null
): VisitAssessment {
  // Use the exact ledger that the assessment verified against the signed-in account.
  if (
    liveFetchedAt === null ||
    !Number.isSafeInteger(liveFetchedAt) ||
    liveFetchedAt <= 0 ||
    !policy ||
    policy === "unreadable" ||
    assessment.kind !== "assessment" ||
    assessment.automaticChecks !== "enabled"
  )
    return assessment;

  // A filtered model can predate a successful fetch of the worker cache.
  const fetched = Math.max(policy.observedAt, liveFetchedAt);
  const visitDueAt = nextEligibleAt(policy, fetched, "demand", assessment.assessedAt);
  return { ...assessment, visitDueAt };
}

/** One guard per server, with no completed results or account state retained. */
export function createVisitRefresh(start: RequestRefresh, failed: () => void) {
  let pending = false;
  return (assessment: VisitAssessment, visit: boolean): VisitRefresh => {
    const earliestAt = assessment.visitDueAt;
    if (
      assessment.kind !== "assessment" ||
      assessment.provider !== "anthropic" ||
      assessment.collection.status !== "collected" ||
      assessment.automaticChecks !== "enabled" ||
      earliestAt === undefined ||
      !Number.isSafeInteger(earliestAt) ||
      earliestAt < 0 ||
      !assessment.observations.length
    )
      return UNAVAILABLE;

    const next = assessment.freshness.nextCheck;
    if (next.kind !== "waiting" && next.kind !== "eligible") return UNAVAILABLE;
    if (pending) return UPDATING;
    const now = assessment.assessedAt;
    if (assessment.observations.every((o) => o.expiresAt != null && o.expiresAt > now)) {
      return { state: "current", earliestAt };
    }
    if (!visit || now < earliestAt || (next.kind === "waiting" && next.gate === "cap")) {
      return { state: "waiting", earliestAt };
    }
    // The helper acquires the same lock as Ops and checks eligibility again before charging
    // an attempt. Never block the balance response while Claude Code is being checked.
    pending = true;
    try {
      void start().then(
        () => {
          pending = false;
        },
        () => {
          pending = false;
          failed();
        }
      );
      return UPDATING;
    } catch {
      pending = false;
      failed();
      return UNAVAILABLE;
    }
  };
}

export function reportRefreshFailure() {
  log.warn("[cockpit] Claude visit check could not finish");
}

/**
 * Match the local Ops launcher. Only the trusted source checkout has this helper.
 * No inherited client tokens, request parameters, shell, standard input or output.
 */
export function requestVisitRefresh(): Promise<void> {
  const home = homedir();
  if (!import.meta.dir.endsWith("/src/cockpit")) throw new Error("No local checkout");
  const script = resolve(import.meta.dir, "../../scripts/refresh-claude-usage.ts");
  const check = Bun.spawn([process.execPath, "--no-env-file", script, "--request"], {
    cwd: join(home, ".local/state/minsky/conductor"),
    env: { HOME: home, PATH: "/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin" },
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    timeout: REFRESH_TICK_WATCHDOG_MS,
  });
  return check.exited.then((code) => {
    if (code !== 0) throw new Error("Claude visit check failed");
  });
}
