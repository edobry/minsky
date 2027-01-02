import { isDeepStrictEqual } from "node:util";
import type { WorkOffer } from "./chat-priorities";
import type { priceRoute, Bounds, Commitment } from "./fleet-evidence";
import type { FleetEvidence } from "./fleet-pace";
import { HOUR_MS } from "./pace-measure";
import type { AdmissionProposal, AdmissionResource, AdmissionWindow } from "./work-admission";
import { occupiesReservation, type Schedule } from "./work-reservations";

/** Native points in one signed period. A reservation includes the metered portion. */
export interface MeterCharge {
  readonly useId: string;
  readonly reserved: number;
  readonly metered: number;
  /** The assignment recorded with the charge, independently of an exemption claim. */
  readonly work?: WorkOffer;
}

export type ExemptUse = { readonly useId: string; readonly work: WorkOffer } & (
  | { readonly kind: "charge" }
  | { readonly kind: "additional"; readonly points: Bounds }
);

export interface UseCensus {
  readonly resetAt: number;
  readonly charges: readonly MeterCharge[] | null;
  /** Additional work excludes settled and outstanding charges, with separate use IDs. */
  readonly exemptions: readonly ExemptUse[] | null;
}

type Covered = NonNullable<AdmissionWindow["coveredUses"]>[number];
type Allocation = NonNullable<AdmissionWindow["exemptDemand"]>;
type Demand = Allocation["uses"][number];

const amount = (points: number) => Number.isFinite(points) && points >= 0;

function distinct<T extends { useId: string }>(entries: readonly T[] | null) {
  if (!entries) return null;
  const result = new Map<string, T>();
  for (const entry of entries) {
    const prior = result.get(entry.useId);
    if (!entry.useId.trim() || (prior && !isDeepStrictEqual(prior, entry))) return null;
    if (!prior) result.set(entry.useId, entry);
  }
  return result;
}

function coveredCharges(charges: readonly MeterCharge[] | null) {
  const unique = distinct(charges);
  if (!unique) return null;
  const covered = new Map<string, Covered>();
  let committedPoints = 0;
  for (const { useId, reserved, metered } of unique.values()) {
    if (!amount(reserved) || !amount(metered)) return null;
    const owed = Math.max(0, reserved - metered);
    committedPoints += owed;
    covered.set(useId, {
      useId,
      points: owed || reserved,
      reflectedIn: owed > 0 ? "commitment" : "meter",
    });
  }
  return amount(committedPoints) ? { unique, covered, committedPoints } : null;
}

function exemptUses(
  entries: readonly ExemptUse[] | null,
  account: NonNullable<ReturnType<typeof coveredCharges>>,
  authorized: (work: WorkOffer, entry: ExemptUse) => boolean
) {
  const unique = distinct(entries);
  if (!unique) return null;
  const included = new Map<string, number>();
  const uses: Demand[] = [];
  let lower = 0,
    value = 0,
    upper = 0;
  for (const entry of unique.values()) {
    const { useId } = entry;
    if (!authorized(entry.work, entry)) return null;
    const existing = account.covered.get(useId);
    if (entry.kind === "charge") {
      if (!existing || !isDeepStrictEqual(account.unique.get(useId)?.work, entry.work)) return null;
      uses.push(existing);
      if (existing.reflectedIn === "commitment") {
        included.set(useId, existing.points);
        lower += existing.points;
        value += existing.points;
        upper += existing.points;
      }
    } else {
      if (existing || entry.kind !== "additional") return null;
      const band = entry.points;
      if (
        !(
          0 <= band.lower &&
          band.lower <= band.value &&
          band.value <= band.upper &&
          amount(band.upper)
        )
      )
        return null;
      lower += band.lower;
      value += band.value;
      upper += band.upper;
      // Admission protects the high estimate. The projection retains all three.
      uses.push({ useId, points: band.upper, reflectedIn: "neither" });
    }
  }
  return amount(upper) ? { included, uses, exempt: { lower, value, upper } } : null;
}

/** Reconciliation is deliberately per allowance. A weekly debit never pays down a short one. */
export function reconcileUses(
  { charges, exemptions, resetAt }: UseCensus,
  authorized: (work: WorkOffer, entry: ExemptUse) => boolean
) {
  const account = coveredCharges(charges);
  if (!account || !Number.isSafeInteger(resetAt) || resetAt <= 0) return null;
  const demand = exemptUses(exemptions, account, authorized);
  const commitments: Commitment[] = Array.from(
    account.unique.values(),
    ({ useId, reserved, metered }) => ({
      id: useId,
      resetAt,
      reserved,
      metered,
      includedInExempt: demand?.included.get(useId) ?? 0,
    })
  );
  return {
    commitments,
    committedPoints: account.committedPoints,
    coveredUses: [...account.covered.values()],
    exempt: demand?.exempt ?? null,
    uses: demand?.uses ?? null,
  };
}

/** An omitted allocation awaits this join. Explicitly unknown or contradictory
 * evidence cannot be replaced by an empty list, even on a fresh account read. */
export function reconcileAllocation(
  prior: AdmissionWindow["exemptDemand"],
  current: Allocation | null
): Allocation | null {
  if (!current || prior === undefined) return current;
  if (
    !prior ||
    prior.asOf !== current.asOf ||
    prior.until !== current.until ||
    !Number.isSafeInteger(prior.validUntil) ||
    prior.validUntil <= current.asOf ||
    prior.observedOrdinaryPointsPerHour !== current.observedOrdinaryPointsPerHour ||
    prior.uses.length !== current.uses.length ||
    !isDeepStrictEqual(distinct(prior.uses), distinct(current.uses))
  )
    return null;
  return { ...current, validUntil: Math.min(prior.validUntil, current.validUntil) };
}

/** A shared use ID is not evidence that this resource paid the reservation. */
export function matchesReservationRoute(
  proposal: AdmissionProposal,
  resource: AdmissionResource,
  program: NonNullable<AdmissionProposal["program"]>
) {
  return (
    proposal.provider === resource.provider &&
    proposal.accountRef === resource.accountRef &&
    proposal.subscriptionId === resource.subscriptionId &&
    proposal.planId === resource.planId &&
    proposal.funding === resource.funding &&
    proposal.resourceId === resource.resourceId &&
    resource.models.includes(proposal.modelId) &&
    (proposal.program === undefined || proposal.program === program)
  );
}

/** An outstanding use can be split on the native meter. The reservation
 * journal accepts only one whole covered amount per operation, so split
 * charges can be reported but cannot justify a second offer. */
export function reservationCoverage(
  state: Schedule,
  resource: AdmissionResource,
  window: AdmissionWindow,
  ledger: NonNullable<ReturnType<typeof reconcileUses>>,
  program: NonNullable<AdmissionProposal["program"]>
) {
  const charges = new Map(ledger.commitments.map((item) => [item.id, item]));
  const seen = new Set<string>();
  let partial = false;
  for (const use of state.uses) {
    const { proposal, status, useId } = use;
    if (
      proposal.provider !== resource.provider ||
      proposal.accountRef !== resource.accountRef ||
      proposal.funding !== resource.funding
    ) {
      if (charges.has(useId) && occupiesReservation(use)) return "conflict";
      continue;
    }
    if (!occupiesReservation(use)) {
      if (["returned", "expired", "withdrawn", "declined"].includes(status)) continue;
      return "conflict";
    }
    const windows = proposal.windows.filter((item) =>
      item.period && window.period
        ? item.period.pool === window.period.pool ||
          Boolean(
            item.allowance &&
              window.allowance &&
              isDeepStrictEqual(item.allowance, window.allowance)
          )
        : item.allowance && window.allowance
          ? isDeepStrictEqual(item.allowance, window.allowance)
          : item.windowId === window.windowId
    );
    const [target] = windows;
    if (!target) {
      // A newly binding limit has no measured reservation cost in the old proposal.
      if (charges.has(useId) || window.models === "all" || window.models.includes(proposal.modelId))
        return "conflict";
      continue;
    }
    const record = charges.get(useId);
    if (
      !matchesReservationRoute(proposal, resource, program) ||
      seen.has(useId) ||
      !record ||
      windows.length !== 1 ||
      !isDeepStrictEqual(target.period, window.period) ||
      !isDeepStrictEqual(target.allowance, window.allowance) ||
      target.costPoints !== record.reserved ||
      (record.metered > 0 && status !== "started" && status !== "interrupted")
    )
      return "conflict";
    seen.add(useId);
    if (record.metered > 0 && record.metered < record.reserved) partial = true;
  }
  return partial ? "partial" : "complete";
}

// The signed guide already protects its own stop and reserve. Admission
// uses raw meter points. Carry the difference to it once, even on a replay.
const NATIVE_RESERVE = "conductor:protected-balance";
export function resolveReserves(window: AdmissionWindow, asOf: number, usable: number | null) {
  if (
    window.remainingPoints === null ||
    usable === null ||
    !amount(usable) ||
    usable > window.remainingPoints ||
    window.periodEndsAt === null
  )
    return null;
  const protectedPoints = window.remainingPoints - usable;
  const ids = new Set<string>();
  const commitments: Commitment[] = [];
  let validUntil = window.periodEndsAt;
  for (const reserve of window.reserves) {
    const { reserveId: id, points, startsAt, endsAt } = reserve;
    if (
      !id.trim() ||
      ids.has(id) ||
      !amount(points) ||
      [startsAt, endsAt].some(
        (value) => value !== null && (!Number.isSafeInteger(value) || value < 0)
      ) ||
      (startsAt !== null && endsAt !== null && startsAt >= endsAt)
    )
      return null;
    ids.add(id);
    if (id === NATIVE_RESERVE) {
      if (points !== protectedPoints || endsAt !== null || startsAt !== null) return null;
      continue;
    }
    if (startsAt !== null && startsAt > asOf) {
      validUntil = Math.min(validUntil, startsAt);
      continue;
    }
    if (endsAt !== null && endsAt <= asOf) continue;
    if (endsAt !== null) validUntil = Math.min(validUntil, endsAt);
    // Only independent reserves are additional obligations for the projection.
    commitments.push({
      id: JSON.stringify(["reserve", id]),
      resetAt: window.periodEndsAt,
      reserved: points,
      metered: 0,
      includedInExempt: 0,
    });
  }
  const reserves =
    protectedPoints === 0 || ids.has(NATIVE_RESERVE)
      ? window.reserves
      : [
          ...window.reserves,
          { reserveId: NATIVE_RESERVE, points: protectedPoints, startsAt: null, endsAt: null },
        ];
  return { reserves, commitments, validUntil };
}

type Sources = FleetEvidence["outlook"][number]["sources"];

/** Neither a drawdown nor a worker exit measures accepted work. Only a complete,
 * aligned census for the exact mixture can establish a past rate. The latest
 * balances and applied setting cannot be projected backwards into that interval. */
export function observedIntervals(
  context: Pick<FleetEvidence, "asOf" | "mix">,
  checked: readonly { source: Sources[number]; estimate: ReturnType<typeof priceRoute> | null }[]
): FleetEvidence["history"] {
  const sources = checked.map(({ source }) => source);
  if (
    !sources.length ||
    sources.some(
      (source) =>
        source.method !== "aggregate" ||
        !source.receipts.some((w) => w.method === "aggregate" && w.knownAt === w.endedAt)
    )
  )
    return [];
  const reports = checked.map(({ estimate }) => estimate?.comparison?.aggregate);
  if (reports.some((report) => !report || report.supportDisputed)) return [];
  const first = reports[0];
  if (!first) return [];
  const parts = context.mix.parts;
  const total = parts.reduce((n, p) => n + p.count, 0);
  const output: Array<FleetEvidence["history"][number]> = [];
  for (const { startedAt: startAt, endedAt: endAt } of first.measurements) {
    const rows = sources.flatMap((source, index) => {
      const matching = reports[index]?.measurements.filter(
        (m) => m.startedAt === startAt && m.endedAt === endAt
      );
      const receipt = matching?.[0];
      if (
        !receipt ||
        matching?.length !== 1 ||
        receipt.knownAt !== endAt ||
        receipt.reason !== null ||
        receipt.accepted === null
      )
        return [];
      const candidates = source.receipts.filter(
        (w) =>
          w.method === "aggregate" &&
          w.complete &&
          w.startedAt === startAt &&
          w.endedAt === endAt &&
          w.knownAt === endAt
      );
      return candidates.length === 1 ? candidates : [];
    });
    if (rows.length !== sources.length) continue;
    const jobs = rows.flatMap((row) => row.jobs);
    const attempts = jobs.flatMap((job) => job.attempts);
    if (
      new Set(jobs.map((job) => job.workUnit)).size !== jobs.length ||
      new Set(jobs.map((job) => job.decision)).size !== jobs.length ||
      new Set(attempts).size !== attempts.length
    )
      continue;
    const accepted = jobs.filter((j) => j.accepted);
    if (
      !parts.every(
        (part) =>
          accepted.filter((j) => j.kind === part.kind && j.size === part.size).length * total ===
          part.count * accepted.length
      )
    )
      continue;
    const value = (accepted.length * HOUR_MS) / (endAt - startAt);
    output.push({
      startAt,
      endAt,
      shared: null,
      demand: null,
      setting: null,
      measured: {
        mixId: context.mix.id,
        observedAt: endAt,
        validUntil: context.asOf,
        value,
        lower: value,
        upper: value,
      },
      sources: sources.map(({ route, method }) => ({
        route,
        method,
        query: null,
        receipts: [],
        windows: [],
      })),
    });
  }
  return output.sort((a, b) => a.startAt - b.startAt);
}
