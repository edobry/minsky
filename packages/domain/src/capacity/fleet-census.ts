import { isDeepStrictEqual } from "node:util";
import type { WorkRoute } from "@minsky/shared/work-outlook";
import type { FleetEvidence } from "./fleet-pace";
import { HOUR_MS } from "./pace-measure";

export const FLEET_ROUTES = ["codex", "claude", "gemini", "other", "grok"] as const;

export interface AcceptedJob {
  readonly workUnit: string;
  readonly decision: string;
  readonly kind: string;
  readonly size: string;
  readonly accepted: boolean | null;
  readonly attempts: readonly string[];
}

export interface AcceptedRouteCensus {
  readonly route: WorkRoute;
  readonly complete: boolean;
  readonly jobs: readonly AcceptedJob[];
}

/** Independent dated account of accepted work. Prices, quotes, queue
 * deadlines, targets, process exits and reservation returns are not this record. */
export interface AcceptedWorkCensus {
  readonly projectId: string;
  readonly revision: number;
  readonly mix: FleetEvidence["mix"];
  readonly included: readonly WorkRoute[];
  readonly excluded: readonly WorkRoute[];
  readonly startAt: number;
  readonly endAt: number;
  readonly reportedAt: number;
  readonly validUntil: number;
  readonly routes: readonly AcceptedRouteCensus[];
}

export interface AcceptedWorkContext {
  readonly projectId: string;
  readonly asOf: number;
  readonly mix: FleetEvidence["mix"];
  readonly revision: number;
  readonly authorityValidUntil: number;
  readonly roster:
    | {
        readonly mix: FleetEvidence["mix"];
        readonly included: readonly WorkRoute[];
        readonly excluded: readonly WorkRoute[];
      }
    | undefined;
}

export interface ObservedCoverage {
  readonly mixId: string;
  readonly included: readonly WorkRoute[];
  readonly excluded: readonly WorkRoute[];
  readonly reportedAt: number;
}

const instant = (at: number) => Number.isSafeInteger(at) && at > 0 && at <= 8.64e15;
const named = (value: string) => Boolean(value.trim());

function uniqueRoutes(routes: readonly WorkRoute[]) {
  return (
    routes.length === new Set(routes).size && routes.every((route) => FLEET_ROUTES.includes(route))
  );
}

function coversFleet(included: readonly WorkRoute[], excluded: readonly WorkRoute[]) {
  const all = [...included, ...excluded];
  return (
    uniqueRoutes(included) &&
    uniqueRoutes(excluded) &&
    all.length === FLEET_ROUTES.length &&
    new Set(all).size === all.length &&
    FLEET_ROUTES.every((route) => all.includes(route))
  );
}

function sameRoutes(left: readonly WorkRoute[], right: readonly WorkRoute[]) {
  return left.length === right.length && left.every((route) => right.includes(route));
}

function mixHolds(mix: FleetEvidence["mix"], accepted: readonly AcceptedJob[]) {
  const total = mix.parts.reduce((n, part) => n + part.count, 0);
  if (!mix.parts.length || total <= 0) return false;
  if (!accepted.length) return true;
  return mix.parts.every(
    (part) =>
      accepted.filter((job) => job.kind === part.kind && job.size === part.size).length * total ===
      part.count * accepted.length
  );
}

/** Recompute accepted units per hour from one complete independent census.
 * Any omitted contributor, unknown outcome, conflicting duplicate, invalid
 * period or disputed identity leaves the current rate unknown. */
export function measureAcceptedWork(
  census: AcceptedWorkCensus | null | undefined,
  context: AcceptedWorkContext
) {
  const roster = context.roster;
  if (!census || !roster) return null;
  const { asOf, mix } = context;
  if (
    census.projectId !== context.projectId ||
    census.revision !== context.revision ||
    !isDeepStrictEqual(census.mix, mix) ||
    !isDeepStrictEqual(roster.mix, mix) ||
    !coversFleet(census.included, census.excluded) ||
    !coversFleet(roster.included, roster.excluded) ||
    !sameRoutes(census.included, roster.included) ||
    !sameRoutes(census.excluded, roster.excluded) ||
    !instant(census.startAt) ||
    !instant(census.endAt) ||
    !instant(census.reportedAt) ||
    !instant(census.validUntil) ||
    census.endAt !== asOf ||
    census.startAt >= census.endAt ||
    census.reportedAt !== asOf ||
    census.validUntil <= asOf ||
    context.authorityValidUntil <= asOf
  )
    return null;
  if (
    census.routes.length !== census.included.length ||
    new Set(census.routes.map((row) => row.route)).size !== census.routes.length ||
    census.routes.some((row) => !census.included.includes(row.route) || !row.complete)
  )
    return null;
  const jobs = census.routes.flatMap((row) => row.jobs);
  const attempts = jobs.flatMap((job) => job.attempts);
  if (
    jobs.some(
      (job) =>
        !named(job.workUnit) ||
        !named(job.decision) ||
        !named(job.kind) ||
        !named(job.size) ||
        typeof job.accepted !== "boolean" ||
        !job.attempts.length ||
        job.attempts.some((attempt) => !named(attempt))
    ) ||
    new Set(jobs.map((job) => job.workUnit)).size !== jobs.length ||
    new Set(jobs.map((job) => job.decision)).size !== jobs.length ||
    new Set(attempts).size !== attempts.length
  )
    return null;
  const accepted = jobs.filter((job) => job.accepted);
  if (!mixHolds(mix, accepted)) return null;
  const value = (accepted.length * HOUR_MS) / (census.endAt - census.startAt);
  if (!Number.isFinite(value) || value < 0) return null;
  const validUntil = Math.min(census.validUntil, context.authorityValidUntil);
  if (validUntil <= asOf) return null;
  return {
    startAt: census.startAt,
    endAt: census.endAt,
    measured: {
      mixId: mix.id,
      observedAt: asOf,
      validUntil,
      value,
      lower: value,
      upper: value,
    },
    observedCoverage: {
      mixId: mix.id,
      included: [...census.included],
      excluded: [...census.excluded],
      reportedAt: census.reportedAt,
    } satisfies ObservedCoverage,
  };
}
