/** A visible owner visit may request one check on the existing local collector's budget. */
import { accessSync, constants, lstatSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { nextEligibleAt, REFRESH_TICK_WATCHDOG_MS } from "@minsky/domain/capacity/claude-refresh";
import type { ProviderAssessment } from "@minsky/domain/capacity/provider-assessment";
import type { RefreshPolicyState } from "@minsky/domain/capacity/refresh-eligibility";
import { refreshLedgerSchema } from "@minsky/domain/capacity/refresh-ledger";
import { log } from "../utils/logger";

export interface VisitRefresh {
  readonly state: "current" | "updating" | "waiting" | "unavailable";
  readonly earliestAt: number | null;
}

/** Internal timing only. The public response is projected separately. */
export type VisitAssessment = ProviderAssessment & {
  readonly visitDueAt?: number;
  readonly visitChecking?: true;
};
export type RequestRefresh = () => Promise<void>;

const UNAVAILABLE: VisitRefresh = { state: "unavailable", earliestAt: null };
const UPDATING: VisitRefresh = { state: "updating", earliestAt: null };

type Reservation = { readonly raw: string; readonly alive: (pid: number) => boolean };

// During a check the collector deliberately records an incomplete halt, then
// removes it only after attestation. Keep eligibility closed throughout. The
// private display can recognise that one reservation on the verified ledger.
function activeReservation(
  assessment: ProviderAssessment,
  policy: RefreshPolicyState | "unreadable" | null,
  client: Reservation | undefined
) {
  if (
    !client ||
    !policy ||
    policy === "unreadable" ||
    !policy.enabled ||
    !policy.enrolled ||
    policy.halted !== "incomplete" ||
    assessment.kind !== "assessment" ||
    assessment.provider !== "anthropic" ||
    assessment.automaticChecks !== "stopped" ||
    assessment.collection.status !== "collected" ||
    !assessment.observations.length ||
    policy.checkedAt !== policy.attempts.at(-1)
  )
    return false;
  const elapsed = assessment.assessedAt - policy.checkedAt;
  if (elapsed < 0 || elapsed >= REFRESH_TICK_WATCHDOG_MS) return false;
  try {
    const ledger = refreshLedgerSchema.safeParse(JSON.parse(client.raw)).data;
    return (
      !!ledger &&
      ledger.enabled &&
      ledger.halted === "incomplete" &&
      ledger.account === policy.account &&
      ledger.checkedAt === policy.checkedAt &&
      ledger.attempts.at(-1) === ledger.checkedAt &&
      ledger.clientPid !== undefined &&
      client.alive(ledger.clientPid)
    );
  } catch {
    // intentional-swallow: missing evidence preserves the existing halt.
    return false;
  }
}

export function clientIsRunning(pid: number) {
  // Signal zero only checks the process. It cannot interrupt or start a client.
  return process.kill(pid, 0);
}

export function visitTiming(
  assessment: ProviderAssessment,
  policy: RefreshPolicyState | "unreadable" | null,
  liveFetchedAt: number | null,
  client?: Reservation
): VisitAssessment {
  if (assessment.kind === "assessment" && activeReservation(assessment, policy, client)) {
    return { ...assessment, automaticChecks: "unknown", visitChecking: true };
  }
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
    if (assessment.visitChecking) return UPDATING;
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

export interface VisitHost {
  readonly directory: string;
  readonly execPath: string;
  readonly bunVersion: string | undefined;
  lstat(path: string): { isFile(): boolean };
  requireReadable(path: string): void;
  run(argv: string[]): Promise<number>;
}

export function createVisitRequest(host: VisitHost): RequestRefresh {
  return () => {
    if (!host.directory.endsWith("/src/cockpit")) throw new Error("No local checkout");
    // A compiled app can report a Bun version while execPath points at the app itself.
    if (!host.bunVersion || !isAbsolute(host.execPath) || basename(host.execPath) !== "bun") {
      throw new Error("No local Bun runtime");
    }
    const script = resolve(host.directory, "../../scripts/refresh-claude-usage.ts");
    // Synchronous failures reach the visit guard before it can report an in-flight check.
    if (!host.lstat(script).isFile()) throw new Error("No regular Claude refresh helper");
    host.requireReadable(script);
    return host.run([host.execPath, "--no-env-file", script, "--request"]).then((code) => {
      if (code !== 0) throw new Error("Claude visit check failed");
    });
  };
}

/**
 * Starts the helper and resolves to its exit code.
 *
 * The helper leads its own process group. The tray stops Cockpit by signalling Cockpit's whole
 * group, and a helper killed midway leaves the checker halted until someone rearms it. A helper
 * that outlives Cockpit loses this watchdog, so `--request` also limits itself to the same time.
 */
export function launchVisitCheck(argv: string[], home: string, cwd: string): Promise<number> {
  // A named constant: the installed bun-types do not know `detached`, which the runtime supports.
  const options = {
    cwd,
    env: { HOME: home, PATH: "/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin" },
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    timeout: REFRESH_TICK_WATCHDOG_MS,
    detached: true,
  } as const;
  return Bun.spawn(argv, options).exited;
}

/**
 * Match the local Ops launcher. Only the trusted source checkout has this helper.
 * No inherited client tokens, request parameters, shell, standard input or output.
 */
export const requestVisitRefresh = createVisitRequest({
  directory: import.meta.dir,
  execPath: process.execPath,
  bunVersion: process.versions.bun,
  lstat: lstatSync,
  requireReadable: (path) => accessSync(path, constants.R_OK),
  run(argv) {
    const home = homedir();
    return launchVisitCheck(argv, home, join(home, ".local/state/minsky/conductor"));
  },
});
