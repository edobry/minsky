import { isDeepStrictEqual as equal } from "node:util";
import { policySchema, type WorkOffer } from "./chat-priorities";
import { SCOPED_MODEL_KEYS } from "./claude-source";
import {
  fundWindow,
  priceRoute,
  type Bounds,
  type FundingInput,
  type PricedRouteInput,
} from "./fleet-evidence";
import { HOUR_MS } from "./pace-measure";
import {
  matchesReservationRoute,
  observedIntervals,
  reconcileAllocation,
  reconcileUses,
  reservationCoverage,
  resolveReserves,
  type UseCensus,
} from "./fleet-ledger";
import { measureAcceptedWork, type AcceptedWorkCensus } from "./fleet-census";
import { UNCONVERTED, type FleetEvidence, type FleetIntervalInput } from "./fleet-pace";
import { FABLE_SCOPE, SHARED_SCOPE, WEEK_MINUTES } from "./reset-use";
import type { PaceGuide } from "./service-pace-guide";
import {
  exemptionValidUntil,
  placementEligibility,
  type AdmissionJob,
  type AdmissionResource,
  type AdmissionWindow,
  type ProposedWindowUse,
} from "./work-admission";
import {
  validIdentity,
  type JournalIdentity,
  type JournalSnapshot,
} from "./work-admission-journal";
import {
  refreshOfferedReservations,
  reservationEligibility,
  type Schedule,
  type WorkQueue,
} from "./work-reservations";

export interface NativePosition extends UseCensus {
  readonly windowId: string;
  readonly period: NonNullable<AdmissionWindow["period"]>;
  readonly asOf: number;
  readonly validUntil: number;
  /** The host verifies the instruction in force independently of a proposed pace. */
  readonly application: "applied" | "unset" | "unknown";
  readonly observedOrdinaryPointsPerHour: number | null;
}

export interface FleetRoute {
  readonly resourceId: string;
  readonly model: string;
  readonly subject: string;
  readonly planId: string;
  readonly route: PricedRouteInput["route"];
  readonly windows: readonly NativePosition[];
  readonly pricing: Pick<PricedRouteInput, "query" | "receipts" | "method" | "coverage"> | null;
}

export interface FleetWork {
  readonly projectId: string;
  readonly queue: WorkQueue;
  readonly journal: JournalSnapshot<Schedule>;
  readonly routes: readonly FleetRoute[];
  readonly forecast:
    | (Pick<FleetEvidence, "mix"> & Omit<FleetIntervalInput, "sources" | "startAt">)
    | null;
  /** Independent complete account of accepted work for the interval ending at asOf. */
  readonly accepted?: AcceptedWorkCensus | null;
}

/** An independent read at the protected host, never inferred from a job or a duty. */
export interface FleetAuthority {
  readonly identity: JournalIdentity;
  readonly projectId: string;
  readonly evidenceId: string;
  readonly revision: number;
  readonly verifiedAt: number;
  readonly validUntil: number;
  /** Independently verified for this project, revision and mix, even if a meter is unavailable. */
  readonly roster?:
    | {
        readonly mix: FleetEvidence["mix"];
        readonly included: readonly FleetRoute["route"][];
        readonly excluded: readonly FleetRoute["route"][];
      }
    | undefined;
}

export interface FleetSnapshotInput {
  readonly asOf: number;
  readonly projectId: string;
  readonly guides: readonly PaceGuide[];
  readonly authority: FleetAuthority | null;
  readonly work: FleetWork | null;
}

function currentWork({ work, authority, asOf, projectId }: FleetSnapshotInput) {
  if (
    !authority ||
    !work ||
    !projectId.trim() ||
    work.projectId !== projectId ||
    authority.projectId !== projectId ||
    !validIdentity(authority.identity) ||
    !equal(authority.identity, work.queue.identity) ||
    !authority.evidenceId.trim() ||
    authority.evidenceId !== work.queue.evidenceId ||
    !Number.isSafeInteger(authority.revision) ||
    authority.revision < 0 ||
    work.journal.revision !== authority.revision ||
    !Number.isSafeInteger(asOf) ||
    asOf <= 0 ||
    work.queue.input.assessedAt !== asOf ||
    !Number.isSafeInteger(authority.verifiedAt) ||
    authority.verifiedAt <= 0 ||
    authority.verifiedAt > asOf ||
    !Number.isSafeInteger(authority.validUntil) ||
    authority.validUntil <= asOf ||
    !Number.isSafeInteger(work.queue.offerExpiresAt) ||
    work.queue.offerExpiresAt <= asOf
  )
    return null;
  const { priorities, jobs } = work.queue.input;
  if (
    (priorities &&
      (priorities.policy.projectId !== projectId ||
        priorities.facts.projectId !== projectId ||
        priorities.facts.now !== asOf)) ||
    jobs.some((job) => job.work && job.work.projectId !== projectId)
  )
    return null;
  const ids = new Set<string>();
  for (const use of work.journal.state.uses) {
    if (
      !use.useId.trim() ||
      ids.has(use.useId) ||
      !Number.isSafeInteger(use.offeredAt) ||
      use.offeredAt > asOf ||
      use.history.some((row) => !Number.isSafeInteger(row.at) || row.at > asOf)
    )
      return null;
    ids.add(use.useId);
  }
  return work;
}

function unique<T>(items: readonly T[], predicate: (item: T) => boolean) {
  const matches = items.filter(predicate);
  return matches.length === 1 ? matches[0] : undefined;
}

function belongsTo(route: FleetRoute, resource: AdmissionResource, guide: PaceGuide) {
  const { program, allowance } = guide.window;
  if (!resource.models.includes(route.model)) return false;
  if (program === "antigravity")
    return (
      (route.route === "gemini" && allowance.scope === "gemini") ||
      (route.route === "other" && allowance.scope === "3p")
    );
  if (program !== route.route) return false;
  if (program === "claude") {
    if (resource.provider !== "anthropic") return false;
    if (allowance.scope === SHARED_SCOPE) return true;
    // As in capacity eligibility, only an exact model key rules a signed
    // model limit out. An unfamiliar alias cannot make the limit disappear.
    return (
      allowance.scope === FABLE_SCOPE &&
      (!SCOPED_MODEL_KEYS.includes(route.model) || allowance.scope === `model:${route.model}`)
    );
  }
  if (program === "codex") return resource.provider === "openai" && allowance.scope === "none";
  return program === "grok" && allowance.scope === SHARED_SCOPE;
}

function completeRoute(input: FleetSnapshotInput, resource: AdmissionResource, route: FleetRoute) {
  const resources = input.work?.queue.input.resources;
  if (
    !resources ||
    !route.model.trim() ||
    !route.subject.trim() ||
    !route.planId.trim() ||
    // priceRoute uses the signed subject as the subscription. This reader
    // has no independent authority to map a different subscription ID.
    resource.subscriptionId !== route.subject ||
    !resource.resourceId.trim() ||
    resource.models.length !== 1 ||
    !resource.models.includes(route.model)
  )
    return false;
  const signed = input.guides.filter(
    (g) => g.window.subject === route.subject && belongsTo(route, resource, g)
  );
  if (route.route === "claude") {
    const weekly = (scope: string) =>
      signed.some(
        ({ window: { allowance } }) =>
          allowance.scope === scope && allowance.durationMinutes === WEEK_MINUTES
      );
    if (!weekly(SHARED_SCOPE) || (`model:${route.model}` === FABLE_SCOPE && !weekly(FABLE_SCOPE)))
      return false;
  }
  if (
    !signed.length ||
    signed.length !== resource.windows.length ||
    !signed.every((g) => unique(resource.windows, (w) => equal(w.allowance, g.window.allowance)))
  )
    return false;
  return resource.windows.every((window) => {
    const { period, models } = window;
    if (
      !period ||
      [period.plan, period.pool, period.revision, period.period, window.windowId].some(
        (k) => !k.trim()
      ) ||
      (models !== "all" && !models.includes(route.model))
    )
      return false;
    // The same pool may not appear under a second account alias or route.
    return !resources.some((r) =>
      r.windows.some(
        (w) =>
          (r !== resource || w !== window) &&
          (w.period?.pool === period.pool ||
            (r.accountRef === resource.accountRef &&
              r.provider === resource.provider &&
              equal(w.allowance, window.allowance)))
      )
    );
  });
}

function positionFor(
  asOf: number,
  resource: AdmissionResource,
  window: AdmissionWindow,
  route: FleetRoute,
  guides: readonly PaceGuide[]
) {
  const position = unique(route.windows, (p) => p.windowId === window.windowId);
  const guide = unique(
    guides,
    (g) => g.window.subject === route.subject && equal(g.window.allowance, window.allowance)
  );
  if (
    !guide ||
    !position ||
    !belongsTo(route, resource, guide) ||
    !Number.isSafeInteger(position.validUntil) ||
    !window.period ||
    !window.allowance ||
    window.binding.kind !== "bound" ||
    window.binding.accountRef !== route.subject ||
    resource.accountRef !== route.subject ||
    route.planId !== resource.planId ||
    position.period.plan !== resource.planId ||
    !equal(position.period, window.period) ||
    position.asOf !== asOf ||
    position.validUntil <= asOf ||
    guide.window.coverage !== "current" ||
    guide.window.resetAt !== position.resetAt ||
    window.periodEndsAt !== position.resetAt ||
    window.observedAt !== guide.window.observedAt ||
    window.periodStartsAt !== position.resetAt - window.allowance.durationMinutes * 60_000 ||
    guide.window.usedPercent === null ||
    window.remainingPoints !== 100 - guide.window.usedPercent ||
    guide.expiresAt === null ||
    guide.expiresAt <= asOf ||
    guide.until === null ||
    !Number.isSafeInteger(window.evidenceExpiresAt) ||
    window.evidenceExpiresAt === null ||
    window.evidenceExpiresAt <= asOf
  )
    return null;
  return { position, guide };
}

function exemptionEnd(input: FleetSnapshotInput, position: NativePosition, work: WorkOffer) {
  const priorities = input.work?.queue.input.priorities;
  if (!priorities || work.projectId !== input.projectId) return null;
  const { policy, facts } = priorities;
  if (
    facts.projectId !== input.projectId ||
    facts.now !== input.asOf ||
    policy.projectId !== facts.projectId ||
    !policySchema.safeParse(policy).success
  )
    return null;
  return exemptionValidUntil(policy, facts, work, position.period);
}

function joinWindow(
  input: FleetSnapshotInput,
  resource: AdmissionResource,
  window: AdmissionWindow,
  route: FleetRoute
) {
  const { asOf } = input;
  const evidence = positionFor(asOf, resource, window, route, input.guides);
  if (!evidence || !input.authority) return null;
  const { guide, position } = evidence;
  const { until, expiresAt } = guide;
  if (until === null || expiresAt === null || window.evidenceExpiresAt === null) return null;
  let validThrough = position.validUntil;
  const issuedById = new Map(input.work?.journal.state.uses.map((use) => [use.useId, use]));
  // The journal may be the only independent record of an assignment. Never
  // overwrite a conflicting charge or infer the assignment from an exemption.
  const charges =
    position.charges?.map((charge) => {
      const work = issuedById.get(charge.useId)?.proposal.work;
      return charge.work === undefined && work ? { ...charge, work } : charge;
    }) ?? null;
  const ledger = reconcileUses({ ...position, charges }, (work, entry) => {
    if (work.app !== guide.window.program) return false;
    const issued = issuedById.get(entry.useId);
    if (issued) {
      const { proposal } = issued;
      if (
        entry.kind !== "charge" ||
        !equal(proposal.work, work) ||
        !matchesReservationRoute(proposal, resource, guide.window.program) ||
        !unique(
          proposal.windows,
          (w) => equal(w.period, window.period) && equal(w.allowance, window.allowance)
        )
      )
        return false;
    }
    const end = exemptionEnd(input, position, work);
    if (end === null) return false;
    validThrough = Math.min(validThrough, end);
    return true;
  });
  if (
    !ledger ||
    guide.window.usedPercent === null ||
    ledger.commitments.reduce((sum, charge) => sum + charge.metered, 0) >
      guide.window.usedPercent ||
    !input.work ||
    !Number.isFinite(window.committedPoints) ||
    window.committedPoints < 0 ||
    window.committedPoints > ledger.committedPoints ||
    window.coveredUses?.some((use) => !ledger.coveredUses.some((entry) => equal(entry, use)))
  )
    return null;
  const coverage = reservationCoverage(
    input.work.journal.state,
    resource,
    window,
    ledger,
    guide.window.program
  );
  if (coverage === "conflict") return null;
  const held = resolveReserves(window, asOf, guide.remaining);
  if (!held || held.commitments.some((c) => ledger.commitments.some((item) => item.id === c.id)))
    return null;
  const allocation = reconcileAllocation(
    window.exemptDemand,
    ledger.uses
      ? {
          asOf,
          until,
          validUntil: validThrough,
          observedOrdinaryPointsPerHour: position.observedOrdinaryPointsPerHour,
          uses: ledger.uses,
        }
      : null
  );
  const validUntil = Math.min(
    input.authority.validUntil,
    allocation?.validUntil ?? validThrough,
    expiresAt,
    window.evidenceExpiresAt,
    held.validUntil
  );
  const funding: FundingInput = {
    asOf,
    guide,
    commitments: [...ledger.commitments, ...held.commitments],
    exempt: allocation ? ledger.exempt : null,
  };
  const native = fundWindow(funding);
  const admission: AdmissionWindow = {
    ...window,
    reserves: held.reserves,
    evidenceExpiresAt: validUntil,
    committedPoints: ledger.committedPoints,
    coveredUses: ledger.coveredUses,
    exemptDemand: allocation ? { ...allocation, validUntil } : null,
  };
  const target = window.pace.targetPointsPerHour;
  const established =
    (position.application === "applied" &&
      target !== null &&
      Number.isFinite(target) &&
      target >= 0) ||
    (position.application === "unset" && target === null);
  const usable =
    established &&
    coverage === "complete" &&
    native.reason === null &&
    (guide.mode === "available" || guide.mode === "paced") &&
    guide.pointsPerHour !== null &&
    guide.pointsPerHour > 0;
  return { admission, funding, native, established: usable };
}

function checkRoute(
  input: FleetSnapshotInput,
  route: FleetRoute,
  funding: readonly FundingInput[]
) {
  const pricing = route.pricing;
  const query = pricing?.query;
  const verified =
    query &&
    query.model === route.model &&
    query.subscription === route.subject &&
    route.windows.every((w) => w.period.period === query.planEpoch);
  const source = {
    route: route.route,
    windows: funding,
    query: verified ? query : null,
    receipts: pricing?.receipts ?? [],
    method: pricing?.method ?? ("isolated" as const),
    ...(pricing?.coverage ? { coverage: pricing.coverage } : {}),
  };
  const estimate =
    source.query && funding.length
      ? priceRoute({
          ...source,
          project: input.projectId,
          asOf: input.asOf,
          mix: input.work?.forecast?.mix ?? source.query.mix,
        })
      : null;
  return { source, estimate };
}

function nativeRoute({ window }: PaceGuide): FleetRoute["route"] | null {
  if (window.program !== "antigravity") return window.program;
  const { scope } = window.allowance;
  return scope === "gemini" ? "gemini" : scope === "3p" ? "other" : null;
}

/** Preserve the native periods for omitted contributors. Only a separate
 * host observation can establish that a provider is outside this workload. */
function missingContributors(
  input: FleetSnapshotInput,
  work: FleetWork,
  mix: FleetEvidence["mix"]
) {
  const roster = input.authority?.roster;
  if (!roster || !equal(roster.mix, mix) || !roster.included.length) return null;
  const expected = new Set(roster.included);
  const excluded = new Set(roster.excluded);
  if (
    expected.size !== roster.included.length ||
    excluded.size !== roster.excluded.length ||
    roster.excluded.some((route) => expected.has(route)) ||
    work.routes.some(({ route }) => !expected.has(route))
  )
    return null;
  for (const guide of input.guides) {
    const route = nativeRoute(guide);
    if (!route) return null;
    if (!excluded.has(route)) expected.add(route);
  }
  for (const { route } of work.routes) expected.delete(route);
  return Array.from(expected, (route) => nativeOnly(input, route));
}

function nativeOnly(input: FleetSnapshotInput, route: FleetRoute["route"]) {
  const guides = input.guides.filter((guide) => nativeRoute(guide) === route);
  // The host checked the owner independently. Never group different
  // subjects under the first account or attach a failed queue's prices.
  const singleOwner = guides.every((g) => g.window.subject === guides[0]?.window.subject);
  return {
    route,
    windows: (singleOwner ? guides : []).map((guide) => ({
      asOf: input.asOf,
      guide,
      commitments: null,
      exempt: null,
    })),
    query: null,
    receipts: [],
    method: "isolated" as const,
  };
}

type CheckedRoute = ReturnType<typeof checkRoute>;

// An affordable indivisible job is not a forecast rate. Convert the
// remaining allocation through each window's own horizon and mix price.
// Admission sorts by window ID. Match the signed allowance, never its index.
function placementRate(
  checked: CheckedRoute | undefined,
  uses: readonly ProposedWindowUse[]
): Bounds | null {
  const report = checked?.estimate?.comparison;
  if (!checked || !report || !uses.length || uses.length !== report.native.length) return null;
  const { method, windows } = checked.source;
  const rate = { lower: Infinity, value: Infinity, upper: Infinity };
  for (const use of uses) {
    const allowance = use.allowance;
    const funding = unique(windows, (f) => equal(f.guide.window.allowance, allowance));
    if (
      !allowance ||
      !use.allocation ||
      !funding?.guide.until ||
      !funding.commitments ||
      !funding.exempt
    )
      return null;
    const index = report.native.findIndex(
      (l) =>
        l.limitId === allowance.limitId &&
        l.durationMinutes === allowance.durationMinutes &&
        l.scope === allowance.scope
    );
    const price = report[method].limits[index]?.price;
    const stock = report.stocks[index];
    const balance = report.native[index]?.remainingPoints;
    const hours = (funding.guide.until - funding.asOf) / HOUR_MS;
    if (
      !price ||
      !stock ||
      balance === null ||
      balance === undefined ||
      !(hours > 0) ||
      !(price.lower > 0)
    )
      return null;
    // Headroom already deducts the floor, reserves and committed work.
    // Exemption removes only the ordinary target. Protect other pending
    // exempt use without charging the committed part again.
    const committed = funding.commitments.reduce((sum, c) => sum + c.includedInExempt, 0);
    const budget = use.pacing === "paced" ? use.allocation.ordinaryPoints : use.headroomPoints;
    for (const key of ["lower", "value", "upper"] as const) {
      const opposite = key === "lower" ? "upper" : key === "upper" ? "lower" : "value";
      const pending = Math.max(0, funding.exempt[opposite] - committed);
      const physical = Math.max(0, use.headroomPoints + (stock[key] - balance) - pending);
      rate[key] = Math.min(rate[key], Math.min(physical, budget) / hours / price[opposite]);
    }
  }
  return Number.isFinite(rate.upper) ? rate : null;
}

// The placement solver can move each offer independently. It cannot enforce
// the proportions of a mixed basket. An empty placement still proves zero.
function matchesPlacementMix(
  work: FleetWork,
  mix: FleetEvidence["mix"],
  demand: NonNullable<FleetIntervalInput["demand"]>
) {
  if (!demand.offers.length && !demand.active.length) return true;
  const [part] = mix.parts;
  if (!part || mix.parts.length !== 1) return false;
  const matches = (workload: AdmissionJob["workload"]) =>
    workload !== undefined && workload.kind === part.kind && workload.size === part.size;
  const jobs = new Map(work.queue.input.jobs.map((job) => [job.jobId, job]));
  for (const { id, machine } of demand.offers) {
    const requirement = unique(work.queue.requirements, (r) => r.jobId === id);
    if (!matches(jobs.get(id)?.workload) || !requirement?.slots.includes(machine)) return false;
  }
  // A running item's ID names its charge, not a new offer. A charge alone
  // cannot establish either a physical start or the class of work it funds.
  const uses = new Map(work.journal.state.uses.map((use) => [use.useId, use]));
  const occupied = new Map(demand.machines.map((m) => [m.id, m.occupied]));
  return demand.active.every(({ id, route, machine, rate }) => {
    const use = uses.get(id);
    const source = work.routes.find((r) => r.route === route);
    if (use?.status !== "started") return false;
    // The promise must fit all occupied pools at once. The placement
    // solver separately accounts for the funded part on the named machine.
    const slots = use.requirement.slots;
    if (new Set(slots).size !== slots.length) return false;
    for (const slot of slots) {
      const left = (occupied.get(slot) ?? -1) - rate.upper;
      if (!Number.isFinite(left) || left < 0) return false;
      occupied.set(slot, left);
    }
    return (
      use.requirement.jobId === use.proposal.jobId &&
      // Occupancy alone can belong to another job. Off-host reservations
      // have no local slot and cannot supply a running machine here.
      use.requirement.slots.includes(machine) &&
      source !== undefined &&
      source.resourceId === use.proposal.resourceId &&
      source.model === use.proposal.modelId &&
      matches(use.proposal.workload)
    );
  });
}

function projection(
  input: FleetSnapshotInput,
  work: FleetWork,
  prices: ReadonlyMap<string, CheckedRoute>,
  expires: number
): FleetEvidence | null {
  const { projectId, asOf, authority } = input;
  const { forecast } = work;
  if (
    !forecast ||
    !authority ||
    !forecast.mix.id.trim() ||
    forecast.mix.id === UNCONVERTED ||
    forecast.mix.fixedAt > asOf ||
    !work.routes.length
  )
    return null;
  const { mix, ...interval } = forecast;
  const ids = new Set(work.routes.map((r) => r.resourceId));
  const resources = work.queue.input.resources;
  if (
    ids.size !== work.routes.length ||
    resources.length !== ids.size ||
    new Set(resources.map((r) => r.resourceId)).size !== ids.size ||
    resources.some((r) => !ids.has(r.resourceId)) ||
    new Set(work.routes.map((r) => r.route)).size !== work.routes.length
  )
    return null;
  const checked = work.routes.map(
    (route) =>
      prices.get(route.resourceId) ?? { source: nativeOnly(input, route.route), estimate: null }
  );
  const missing = missingContributors(input, work, mix);
  if (!missing) return null;
  const sources = [...checked.map(({ source }) => source), ...missing];
  // A pause prevents new placements. Preserve the native reading and work
  // already running on the route.
  const paused = new Set(
    work.routes.flatMap((route) => {
      const resource = resources.find((r) => r.resourceId === route.resourceId);
      return work.queue.pace === "paused" ||
        resource?.windows.some(
          (w) => w.pace.targetPointsPerHour !== null && w.pace.targetPointsPerHour <= 0
        )
        ? [route.route]
        : [];
    })
  );
  // Keep signed prices observable even if the applied setting is unknown.
  // Placement requires the same reconciled coverage as admission.
  const covered = resources.every((r) => r.windowCoverage === "complete");
  let demand = interval.demand;
  if (
    work.queue.pace === "unknown" ||
    !covered ||
    (demand && !matchesPlacementMix(work, mix, demand))
  )
    demand = null;
  if (demand) {
    const assess = placementEligibility(work.queue.input);
    const offerLimits: { id: string; route: FleetRoute["route"]; rate: Bounds }[] = [];
    let matched = true;
    const offers = demand.offers.map((offer) => ({
      ...offer,
      slots: unique(work.queue.requirements, (r) => r.jobId === offer.id)?.slots ?? [],
      eligible: [...new Set(offer.eligible)].filter((name) => {
        const route = work.routes.find((r) => r.route === name);
        const match = route && assess(offer.id, route.resourceId, route.model);
        if (!route || !match) {
          matched = false;
          return false;
        }
        expires = Math.min(expires, match.validUntil);
        if (paused.has(name)) return false;
        if (match.eligible === null) matched = false;
        if (!match.eligible) return false;
        const rate = match.windows && placementRate(prices.get(route.resourceId), match.windows);
        if (!rate) {
          matched = false;
          return false;
        }
        offerLimits.push({ id: offer.id, route: name, rate });
        return true;
      }),
    }));
    // Preserve priced supply even when a forecast edge has no unique queue match.
    demand = matched ? { ...demand, offers, offerLimits } : null;
  }
  // A pause prevents starts but does not itself attest an applied rate.
  // A claimed zero still has to pass the normal mix, time and evidence checks.
  // A missing contributor leaves this workload's applied total unverified.
  // A missing price alone need not invalidate a separate setting.
  const verifiedProviders = new Set(
    work.routes
      .filter(
        ({ resourceId }) =>
          prices.has(resourceId) &&
          resources.some((r) => r.resourceId === resourceId && r.windowCoverage === "complete")
      )
      .map((r) => r.route)
  );
  const proof = interval.setting?.evidence;
  const evidenceEntries = proof
    ? [proof, ...(Array.isArray(proof.exceptions) ? proof.exceptions : [])]
    : [];
  const supported =
    !proof ||
    evidenceEntries.every(
      (entry) =>
        Array.isArray(entry.dependsOn) &&
        entry.dependsOn.every((name: FleetRoute["route"]) => verifiedProviders.has(name))
    );
  const applied = missing.length || !supported ? null : interval.setting;
  const allPaused = work.queue.pace === "paused" || paused.size === work.routes.length;
  const setting =
    allPaused && !(applied?.kind === "applied" && applied.upper === 0) ? null : applied;
  const endAt = Math.min(interval.endAt, authority.validUntil, work.queue.offerExpiresAt, expires);
  if (!Number.isSafeInteger(endAt) || endAt <= asOf) return null;
  const history = missing.length ? [] : observedIntervals({ asOf, mix }, checked);
  const current = missing.length
    ? null
    : measureAcceptedWork(work.accepted, {
        projectId,
        asOf,
        mix,
        revision: authority.revision,
        authorityValidUntil: authority.validUntil,
        roster: authority.roster,
      });
  const last = history.at(-1);
  const currentHistory =
    current && (!last || current.startAt >= last.endAt)
      ? [
          {
            startAt: current.startAt,
            endAt: current.endAt,
            shared: null,
            demand: null,
            setting: null,
            measured: current.measured,
            observedCoverage: current.observedCoverage,
            sources: work.routes.map(({ route, pricing }) => ({
              route,
              method: pricing?.method ?? ("isolated" as const),
              query: null,
              receipts: [],
              windows: [],
            })),
          },
        ]
      : [];
  return {
    asOf,
    project: projectId,
    mix,
    history: [...history, ...currentHistory],
    outlook: [{ ...interval, demand, setting, startAt: asOf, endAt, sources }],
  };
}

/** The same join feeds admission and the chart. Neither consumer can issue a grant here. */
export function fleetSnapshot(input: FleetSnapshotInput) {
  const work = currentWork(input);
  const native = input.guides.map((guide) => ({
    guide,
    funding: fundWindow({ asOf: input.asOf, guide, commitments: null, exempt: null }),
  }));
  if (!work) return { native, queue: null, advisoryJobs: [], fleet: null };
  const scheduleQueue: WorkQueue = {
    ...work.queue,
    offerExpiresAt: Math.min(work.queue.offerExpiresAt, input.authority?.validUntil ?? input.asOf),
    input: { ...work.queue.input, assessedAt: input.asOf },
  };
  const refreshedUses = refreshOfferedReservations(scheduleQueue, work.journal.state.uses);
  const scheduledWork = {
    ...work,
    journal: { ...work.journal, state: { ...work.journal.state, uses: refreshedUses } },
  };
  const scheduledInput = { ...input, work: scheduledWork };
  const prices = new Map<string, CheckedRoute>();
  let expires = Infinity;
  for (const use of refreshedUses) {
    if (use.status === "offered") expires = Math.min(expires, use.expiresAt);
  }
  const resources = work.queue.input.resources.map((resource): AdmissionResource => {
    const route = unique(work.routes, (r) => r.resourceId === resource.resourceId);
    const windows: AdmissionWindow[] = [];
    const priced: FundingInput[] = [];
    const covered = route && completeRoute(input, resource, route);
    let usable = Boolean(covered);
    if (route && covered)
      for (const window of resource.windows) {
        const result = joinWindow(scheduledInput, resource, window, route);
        if (!result) continue;
        windows.push(result.admission);
        priced.push(result.funding);
        expires = Math.min(expires, result.admission.evidenceExpiresAt ?? input.asOf);
        if (!result.established) usable = false;
        const entry = native.find((r) => r.guide === result.funding.guide);
        if (entry) entry.funding = result.native;
      }
    let complete =
      usable &&
      windows.length > 0 &&
      windows.length === resource.windows.length &&
      windows.length === route?.windows.length;
    if (
      route &&
      covered &&
      windows.length === resource.windows.length &&
      windows.length === route.windows.length &&
      resource.windowCoverage === "complete" &&
      resource.funding === "included" &&
      resource.models.includes(route.model)
    ) {
      const checked = checkRoute(input, route, priced);
      prices.set(route.resourceId, checked);
      // Missing prices do not invalidate native admission. A receipt that
      // disputes the very same meter or supersedes it does.
      for (const [index, funding] of checked.estimate?.native.entries() ?? []) {
        if (funding.reason !== "conflict" && funding.reason !== "stale") continue;
        complete = false;
        const entry = native.find((r) => r.guide === priced[index]?.guide);
        if (entry) entry.funding = funding;
      }
    }
    return { ...resource, windows, windowCoverage: complete ? resource.windowCoverage : "partial" };
  });
  const queue = {
    ...scheduleQueue,
    input: { ...scheduleQueue.input, resources },
  };
  // The scheduler still needs the original jobs when rechecking its own reservation.
  const { jobs: advisoryJobs } = reservationEligibility(queue, refreshedUses);
  const preview = { ...queue, input: { ...queue.input, jobs: advisoryJobs } };
  const fleet = projection(scheduledInput, { ...scheduledWork, queue: preview }, prices, expires);
  return { native, queue, advisoryJobs, fleet };
}
