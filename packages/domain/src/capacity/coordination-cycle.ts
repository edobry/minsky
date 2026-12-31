/** Compare the incumbent's decisions with the service on injected inputs. No
 * submit, launch, release or appointment change is available to this path. */
import { createHash } from "node:crypto";
import { isDeepStrictEqual as equal } from "node:util";
import type { InterchatPort } from "../mesh/interchat/contract";
import {
  checkPrerequisites,
  type ComparisonQueue,
  type PrerequisiteEvidence,
  type PrerequisiteState,
} from "./coordination-prerequisites";
import {
  type Audience,
  type RecipientDuty,
  type RecipientEvidence,
  reconcileRecipients,
  classifyGuidance,
} from "./pace-recipients";
import { comparePace, type Comparison, type PaceInput } from "./service-pace-cycle";
import {
  commitAdmission,
  readAdmission,
  type AdmissionJournal,
  type JournalRecord,
} from "./work-admission-journal";
import {
  scheduleWork,
  updateWork,
  type Schedule,
  type WorkEvent,
  type WorkQueue,
} from "./work-reservations";

type Recipients = Parameters<typeof reconcileRecipients>[0];
type Tokens = { readonly fresh: number; readonly cached: number; readonly output: number };
type Admission = ReturnType<typeof scheduleWork>["kind"];

type Finding =
  | "offered"
  | "held"
  | "pending"
  | "returned"
  | "resolved"
  | "failed"
  | "unchanged"
  | "observed"
  | "missing"
  | "advice";

interface Incumbent {
  readonly operationId: string;
  readonly identity: WorkQueue["identity"];
  readonly key: string;
  readonly reference: string;
  readonly at: number;
  readonly outcome: Finding;
  readonly tokens: Tokens | null;
  readonly credited: boolean;
}

interface DutyComparison {
  readonly key: string;
  readonly prerequisite?: PrerequisiteState;
  readonly outcome: Finding;
  readonly serviceWork: number;
  readonly reference: string | null;
  readonly tokens: Tokens | null;
  readonly credited: boolean | null;
  readonly matches: boolean | null;
}

export interface CoordinationInput extends Pick<Recipients, "current" | "holds"> {
  readonly operationId: string;
  readonly incumbent?: readonly Incumbent[];
  readonly pace: PaceInput;
  readonly programs: readonly {
    readonly resourceId: string;
    readonly program: PaceInput["checks"][number]["program"];
    /** Explicit native bindings for route-local measurements without a workload estimate. */
    readonly native?: readonly {
      readonly windowId: string;
      readonly allowance: PaceInput["checks"][number]["allowance"];
    }[];
  }[];
  readonly queue: ComparisonQueue;
  readonly prerequisiteEvidence?: readonly PrerequisiteEvidence[];
  readonly events: readonly WorkEvent[];
  readonly duties: readonly RecipientDuty[];
  readonly evidence: readonly Omit<RecipientEvidence, "delivery">[];
  readonly audiences: readonly Audience[];
}

interface Report {
  readonly measured: number;
  readonly obligations: readonly DutyComparison[];
  readonly missedHolds: number;
  readonly duplicateProposals: number;
  readonly credited: number | null;
  readonly admission: Admission;
  readonly proposals: number;
  readonly refusedEvents: number;
  readonly returns: number;
  /** Current calculation before admission limits. Absent on historical
   * reports. The last actionable anchor is separate from this clock. */
  readonly paceGuides?: readonly (Pick<
    PaceResult["guides"][number],
    "basis" | "mode" | "until" | "expiresAt" | "pointsPerHour" | "ordinaryPerHour"
  > & { readonly asOf: number; readonly windowIndex: number })[];
  readonly paceChanges: PaceResult["changes"];
  readonly manual: PaceResult["manual"];
  readonly pending: number;
  readonly settled: number;
  readonly pendingAcknowledgments: number;
  readonly failures: number;
  readonly changed: number;
  readonly guidance: ReturnType<typeof guidanceFor>;
  readonly recipients: Awaited<ReturnType<typeof observeRecipients>>["observations"];
  readonly tokens: Tokens | null;
}

export interface CoordinationState {
  readonly references: readonly string[];
  readonly pending: readonly RecipientDuty[];
  readonly settledIds: readonly string[];
  readonly schedule: Schedule;
  readonly at: number;
  readonly comparison?: Comparison;
  readonly offerPace?: OfferPace;
  readonly report?: Report;
  readonly fingerprint?: string;
}

export const emptyCoordination: CoordinationState = {
  references: [],
  pending: [],
  settledIds: [],
  schedule: { uses: [], last: null },
  at: 0,
};

interface Host {
  readonly journal: AdmissionJournal<CoordinationState>;
  readonly interchat: Pick<InterchatPort, "status"> | null;
}

type Result =
  | { kind: "unavailable" | "refused" | "conflict" }
  | { kind: "recorded" | "replayed"; report: Report };

/** Fold all observations and the proposal in memory. Only the containing
 * comparison is durable, so an interrupted tick cannot leave half an update. */
function stage(initial: Schedule): AdmissionJournal<Schedule> {
  let state = initial;
  const staged = new Map<string, JournalRecord<Schedule>>();
  return {
    current: () => ({ revision: staged.size, state }),
    lookup: (id) => staged.get(id) ?? null,
    append(command) {
      const existing = staged.get(command.operationId);
      if (existing) return { kind: "existing", record: existing };
      if (command.expectedRevision !== staged.size) return { kind: "conflict" };
      state = command.state;
      const record = { command, revision: staged.size + 1 };
      staged.set(command.operationId, record);
      return { kind: "inserted", record };
    },
  };
}

/** Bind each proposed debit to the very observation compared here. The queue
 * may narrow an allowance but cannot convert missing evidence into headroom. */
function guardedQueue(
  input: CoordinationInput,
  guides: ReturnType<typeof comparePace>["guides"]
): WorkQueue {
  const { queue, programs } = input;
  const resources = queue.input.resources.map((resource) => {
    const bound = programs.filter((p) => p.resourceId === resource.resourceId);
    const source = bound.length === 1 ? bound[0] : undefined;
    const program = source?.program;
    const windows = resource.windows.map((window) => {
      const held = { ...window, remainingPoints: null };
      if (!program || (resource.demand && resource.demand.program !== program)) return held;
      const vendors = { codex: "openai", claude: "anthropic", antigravity: "google", grok: "xai" };
      if (vendors[program] !== resource.provider) return held;
      const links = source?.native?.filter((entry) => entry.windowId === window.windowId) ?? [];
      if (
        links.length > 1 ||
        (window.allowance && links.length && !equal(links[0]?.allowance, window.allowance))
      )
        return held;
      // Never inject an allowance into the admission request. That would turn a
      // measured route quote into a different kind of workload estimate.
      const allowance = window.allowance ?? links[0]?.allowance;
      if (!allowance) return held;
      const matching = guides.filter(
        ({ window: checked }) =>
          checked.subject === resource.accountRef &&
          checked.program === program &&
          equal(checked.allowance, allowance)
      );
      const guide = matching[0];
      if (
        matching.length !== 1 ||
        !guide ||
        (guide.mode !== "available" && guide.mode !== "paced") ||
        guide.window.coverage !== "current" ||
        guide.window.usedPercent === null ||
        guide.window.observedAt !== window.observedAt ||
        guide.window.resetAt !== window.periodEndsAt ||
        guide.remaining === null ||
        guide.remaining <= 0 ||
        guide.expiresAt === null ||
        window.remainingPoints === null ||
        window.evidenceExpiresAt === null ||
        Math.abs(100 - guide.window.usedPercent - window.remainingPoints) > 1e-10
      )
        return held;
      const configured = window.pace.targetPointsPerHour;
      const rate = guide.mode === "paced" ? guide.pointsPerHour : null;
      if (guide.mode === "paced" && (rate === null || rate <= 0)) return held;
      const target =
        rate === null ? configured : configured === null ? rate : Math.min(rate, configured);
      const reserved = window.reserves.reduce(
        (sum, r) =>
          (r.startsAt === null || r.startsAt <= input.pace.now) &&
          (r.endsAt === null || r.endsAt > input.pace.now)
            ? sum + r.points
            : sum,
        0
      );
      return {
        ...window,
        remainingPoints: Math.min(window.remainingPoints, guide.remaining + reserved),
        evidenceExpiresAt: Math.min(guide.expiresAt, window.evidenceExpiresAt),
        pace: { ...window.pace, targetPointsPerHour: target },
      };
    });
    return { ...resource, windows };
  });
  return { ...queue, input: { ...queue.input, resources } };
}

function pinned(
  duty: Pick<RecipientDuty, "appointment" | "conversation">,
  current: Recipients["current"]
) {
  const pin = duty.appointment;
  if (!pin || pin.recipient.holder !== duty.conversation) return false;
  const matches = current.filter((row) => row.recipient.area === pin.recipient.area);
  return matches.length === 1 && equal(matches[0], pin);
}

/** The original request stays pinned even when a recipient drops out of the
 * active set. Only passive lookup is available, including after a lost reply. */
async function observeRecipients(
  port: Host["interchat"],
  input: CoordinationInput,
  prior: CoordinationState
) {
  const duties = new Map(prior.pending.map((row) => [row.requestId, row]));
  const settledIds = new Set(prior.settledIds);
  const conflicts = new Set<string>();
  for (const duty of input.duties) {
    if (settledIds.has(duty.requestId)) continue;
    const old = duties.get(duty.requestId);
    if (old && !equal(old, duty)) conflicts.add(duty.requestId);
    else duties.set(duty.requestId, duty);
  }

  const evidence: RecipientEvidence[] = [];
  const failures = new Set(conflicts);
  for (const [requestId, duty] of duties) {
    if (!port || conflicts.has(requestId) || !pinned(duty, input.current)) continue;
    const matches = input.evidence.filter((row) => row.requestId === requestId);
    if (matches.length > 1) {
      failures.add(requestId);
      continue;
    }
    try {
      const delivery = await port.status({ requestId });
      if (delivery.state !== "recorded" || delivery.requestId !== requestId) {
        failures.add(requestId);
        continue;
      }
      evidence.push({ ...matches[0], requestId, delivery });
    } catch {
      // intentional-swallow: an unavailable reader leaves this one obligation pending.
      failures.add(requestId);
    }
  }
  const rows = Array.from(duties.values());
  const checked = reconcileRecipients({
    now: input.pace.now,
    current: input.current,
    holds: input.holds,
    duties: rows,
    evidence,
  });
  const observations = checked.recipients.map((row) => {
    if (row.resolved) settledIds.add(row.requestId);
    return {
      id: row.requestId,
      failed: failures.has(row.requestId),
      inserted: row.inserted,
      acknowledged: row.acknowledged,
      decided: row.decided,
      held: row.held,
      worked: row.worked,
      returned: row.returned,
      resolved: row.resolved,
    };
  });
  const pending = rows.filter((row) => !settledIds.has(row.requestId));
  return {
    pending,
    settledIds: Array.from(settledIds),
    observations,
    pendingAcknowledgments: checked.gaps.acknowledgment.length,
    failures: failures.size,
    settled: settledIds.size - prior.settledIds.length,
  };
}

type PaceResult = ReturnType<typeof comparePace>;

function guidanceFor(input: CoordinationInput, result: PaceResult) {
  return input.audiences.flatMap((audience) => {
    const window = audience.intent.window;
    const matched = result.guides.some(
      ({ window: row }) =>
        row.coverage === "current" &&
        row.program === window.program &&
        row.subject === window.subject &&
        row.resetAt === window.resetAt &&
        row.allowance.durationMinutes === window.durationMinutes &&
        row.allowance.scope === window.scope &&
        row.allowance.limitId === window.limitId
    );
    const candidates = audience.candidates.map((c) =>
      pinned(c, input.current) ? c : { ...c, appointment: null }
    );
    const evidence = matched && audience.now === input.pace.now ? audience.evidence : null;
    return classifyGuidance({ ...audience, candidates, evidence }).map((c) => c.disposition);
  });
}

/** Join independently attested coordinator effort only to its own obligation.
 * Missing counters stay unknown. A matching decision is never itself a saving. */
function account(
  input: CoordinationInput,
  prior: CoordinationState,
  findings: ReadonlyMap<string, Finding>,
  prerequisites: ReadonlyMap<string, PrerequisiteState>
) {
  const seen = new Set(prior.references);
  const observations = input.incumbent ?? [];
  const obligations: DutyComparison[] = [];
  const sum = { fresh: 0, cached: 0, output: 0 };
  let credited = 0,
    measured = 0,
    complete = true,
    missedHolds = 0;
  for (const [key, outcome] of findings) {
    // An incumbent reply cannot supply the missing proof for its own comparison.
    const entries =
      outcome === "missing" && key.startsWith("work:")
        ? []
        : observations.filter((row) => row.key === key);
    const row = entries[0];
    const valid =
      row &&
      entries.length === 1 &&
      row.reference.trim() &&
      !seen.has(row.reference) &&
      observations.filter((r) => r.reference === row.reference).length === 1 &&
      row.operationId === input.operationId &&
      row.at === input.pace.now &&
      equal(row.identity, input.queue.identity) &&
      typeof row.credited === "boolean" &&
      (row.tokens === null ||
        [row.tokens.fresh, row.tokens.cached, row.tokens.output].every(
          (n) => Number.isSafeInteger(n) && n >= 0
        ));
    const accepted = valid ? row : null;
    if (accepted) {
      seen.add(accepted.reference);
      measured++;
      if (accepted.credited) credited++;
      if (accepted.outcome === "held" && outcome === "offered") missedHolds++;
      if (accepted.tokens) {
        sum.fresh += accepted.tokens.fresh;
        sum.cached += accepted.tokens.cached;
        sum.output += accepted.tokens.output;
      } else complete = false;
    }
    const prerequisite = prerequisites.get(key);
    obligations.push({
      key,
      outcome,
      ...(prerequisite ? { prerequisite } : {}),
      serviceWork: 1,
      tokens: accepted?.tokens ?? null,
      credited: accepted?.credited ?? null,
      reference: accepted?.reference ?? null,
      matches: accepted ? accepted.outcome === outcome : null,
    });
  }
  const covered = measured > 0 && measured === findings.size;
  const tokens = covered && complete && Object.values(sum).every(Number.isSafeInteger) ? sum : null;
  return {
    references: [...seen],
    counts: {
      obligations,
      missedHolds,
      tokens,
      measured,
      credited: covered ? credited : null,
    },
  };
}

/** An appointment reader is a host capability, not serializable evidence. Pin
 * only the appointments needed for this comparison, including absent owners. */
function capture(supplied: CoordinationInput) {
  const { queue } = supplied;
  const { priorities, jobs } = queue.input;
  if (!priorities) {
    const input = structuredClone(supplied);
    return { input, evidence: input };
  }
  const { policy, facts } = priorities;
  const areas = new Set([
    ...policy.chats.filter((c) => c.binding.kind === "holder").map((c) => c.area),
    ...jobs.flatMap(({ work }) => (work?.binding.kind === "holder" ? [work.area] : [])),
  ]);
  const evidence = structuredClone({
    ...supplied,
    queue: {
      ...queue,
      input: {
        ...queue.input,
        priorities: {
          policy,
          facts: { ...facts, currentOwner: undefined },
          owners: [...areas].map(
            (area) => [area, facts.currentOwner(facts.projectId, area)] as const
          ),
        },
      },
    },
  });
  const copy = evidence.queue.input;
  const bound = copy.priorities;
  const owners = new Map(bound.owners);
  const input: CoordinationInput = {
    ...evidence,
    queue: {
      ...evidence.queue,
      input: {
        ...copy,
        priorities: {
          policy: bound.policy,
          facts: {
            ...bound.facts,
            currentOwner: (projectId, area) =>
              projectId === bound.facts.projectId ? owners.get(area) : undefined,
          },
        },
      },
    },
  };
  return { input, evidence };
}

/** Bind the pre-allocation ceilings to the exact offer. A rolling guide
 * changes with elapsed time even when the same dated evidence still applies.
 * Losing any part of that evidence drops continuity for the old comparison. */
interface OfferPace {
  readonly basis: string;
  readonly pending: readonly {
    readonly useId: string;
    readonly rates: readonly (number | null)[];
  }[];
}

function paceBasis(evidence: ReturnType<typeof capture>["evidence"], guides: PaceResult["guides"]) {
  const { queue, pace, programs } = evidence;
  const { priorities } = queue.input;
  const bound = priorities && {
    ...priorities,
    facts: {
      ...priorities.facts,
      now: priorities.facts.now === pace.now ? "current" : priorities.facts.now,
    },
  };
  const inputs = {
    programs,
    queue: { ...queue, input: { ...queue.input, priorities: bound, assessedAt: undefined } },
    pace: { ...pace, now: undefined },
    guides: guides.map((g) => ({
      ...g,
      pointsPerHour: undefined,
      ordinaryPerHour: undefined,
      band: undefined,
    })),
  };
  return createHash("sha256").update(JSON.stringify(inputs)).digest("hex");
}

function recheckPace(
  input: CoordinationInput,
  guides: PaceResult["guides"],
  current: WorkQueue,
  pending: OfferPace["pending"],
  event: WorkEvent
): WorkQueue {
  if (event.kind !== "accept") return current;
  const claim = pending.find((p) => p.useId === event.useId);
  if (!claim || claim.rates.length !== guides.length) return current;
  // Never carry forward an allocation after exemptions. Recheck all costs
  // and eligibility at the actual event time against the tighter ceiling.
  const limited = guides.map((g, i) => {
    const ceiling = claim.rates[i];
    if (
      g.mode !== "paced" ||
      g.pointsPerHour === null ||
      ceiling == null ||
      !Number.isFinite(ceiling) ||
      ceiling <= 0 ||
      ceiling >= g.pointsPerHour
    )
      return g;
    return { ...g, pointsPerHour: ceiling };
  });
  return guardedQueue(input, limited);
}

export async function compareCoordination(
  host: Host,
  supplied: CoordinationInput
): Promise<Result> {
  const { input, evidence } = capture(supplied);
  const { journal } = host;
  const { operationId, pace, queue } = input;
  const prior = readAdmission(journal);
  if (!prior) return { kind: "unavailable" };
  const fingerprint = createHash("sha256").update(JSON.stringify(evidence)).digest("hex");
  const original = journal.lookup(operationId);
  if (original) {
    return equal(original.command.identity, queue.identity) &&
      original.command.state.fingerprint === fingerprint &&
      original.command.state.report
      ? { kind: "replayed", report: original.command.state.report }
      : { kind: "conflict" };
  }
  if (pace.now !== queue.input.assessedAt || pace.now < prior.state.at) return { kind: "refused" };
  const paceResult = comparePace(pace, prior.state.comparison);
  const observed = await observeRecipients(host.interchat, input, prior.state);
  // A late receipt cannot complete an observation made against a different queue.
  if (!equal(evidence, capture(supplied).evidence)) return { kind: "conflict" };
  const guidance = guidanceFor(input, paceResult);
  const staged = stage(prior.state.schedule);
  const checked = checkPrerequisites(queue, input.prerequisiteEvidence);
  const eligible = { ...input, queue: checked.queue };
  const guarded = guardedQueue(eligible, paceResult.guides);
  // Idle observations have no offer terms to carry across the tick.
  const saved = prior.state.offerPace;
  const basis = saved && paceBasis(evidence, paceResult.guides);
  const pending = saved && saved.basis === basis ? saved.pending : [];
  let refusedEvents = 0;
  let returns = 0;
  for (const event of input.events) {
    const rechecked = recheckPace(eligible, paceResult.guides, guarded, pending, event);
    const outcome = updateWork(staged, rechecked, event);
    if (outcome.kind === "recorded" && event.kind === "returned") returns++;
    else if (outcome.kind === "refused") refusedEvents++;
    else if (outcome.kind === "unavailable" || outcome.kind === "conflict")
      return { kind: outcome.kind };
  }
  const decision = scheduleWork(staged, guarded, operationId);
  const next = readAdmission(staged);
  if (!next) return { kind: "unavailable" };
  const continuing = pending.length
    ? new Set(next.state.uses.filter((r) => r.status === "offered").map((r) => r.useId))
    : null;
  const retained = pending.filter((p) => continuing?.has(p.useId));
  if (decision.kind === "offered" && paceResult.guides.some((g) => g.mode === "paced")) {
    retained.push({
      useId: decision.reservation.useId,
      rates: paceResult.guides.map((g) => g.pointsPerHour),
    });
  }
  const previous = prior.state.report;
  // Expiry and recovery can both leave the schedule unchanged under a pause.
  // Compare the prerequisite itself, independently of the offer or hold.
  const prerequisites = new Map<string, PrerequisiteState>();
  let restrictionChanges = 0;
  for (const [id, disposition] of checked.dispositions) {
    const key = `work:${id}`;
    prerequisites.set(key, disposition);
    const last = previous?.obligations.find((row) => row.key === key);
    if (last && last.prerequisite !== disposition) restrictionChanges++;
  }
  const changed =
    restrictionChanges +
    paceResult.changes.length +
    Number(!equal(next.state, prior.state.schedule)) +
    observed.observations.filter((row) => !previous?.recipients.some((old) => equal(old, row)))
      .length +
    Number(!equal(guidance, previous?.guidance ?? []));
  const findings = new Map<string, Finding>();
  let duplicateProposals = 0;
  for (const job of queue.input.jobs) {
    const proposed =
      decision.kind === "offered" && decision.reservation.requirement.jobId === job.jobId;
    const already = prior.state.schedule.uses.some(
      (use) =>
        use.requirement.jobId === job.jobId &&
        ["started", "accepted", "offered", "interrupted"].includes(use.status) &&
        use.expiresAt > pace.now
    );
    if (proposed && already) duplicateProposals++;
    const status = proposed
      ? "offered"
      : decision.kind === "held"
        ? "held"
        : decision.kind === "unchanged"
          ? "unchanged"
          : decision.kind === "refused"
            ? "failed"
            : "pending";
    const key = `work:${job.jobId}`;
    const prerequisite = prerequisites.get(key);
    findings.set(key, prerequisite && prerequisite !== "satisfied" ? prerequisite : status);
  }
  for (const row of observed.observations) {
    findings.set(
      `recipient:${row.id}`,
      row.failed
        ? "failed"
        : row.returned
          ? "returned"
          : row.resolved
            ? "resolved"
            : row.inserted
              ? "pending"
              : "missing"
    );
  }
  for (const item of paceResult.snapshot.duties) {
    findings.set(
      `${item.kind}:${item.key}`,
      item.gapOpen ? "failed" : item.status === "covered" ? "observed" : "pending"
    );
  }
  for (const [index, { window, mode }] of paceResult.guides.entries()) {
    const key = JSON.stringify([window.program, window.subject, window.allowance]);
    const moved = paceResult.changes.some(
      (change) => "windowIndex" in change && change.windowIndex === index
    );
    findings.set(
      `pace:${key}`,
      window.coverage !== "current"
        ? "missing"
        : mode === "held" || mode === "paused"
          ? "held"
          : moved
            ? "observed"
            : "unchanged"
    );
  }
  const accounting = account(input, prior.state, findings, prerequisites);
  const report: Report = {
    pending: observed.pending.length,
    settled: observed.settled,
    failures: observed.failures,
    pendingAcknowledgments: observed.pendingAcknowledgments,
    recipients: observed.observations,
    guidance,
    changed,
    paceGuides: paceResult.guides.map(
      ({ basis, mode, until, expiresAt, pointsPerHour, ordinaryPerHour }, windowIndex) => ({
        asOf: pace.now,
        windowIndex,
        basis,
        mode,
        until,
        expiresAt,
        pointsPerHour,
        ordinaryPerHour,
      })
    ),
    paceChanges: paceResult.changes,
    manual: paceResult.manual,
    admission: decision.kind,
    proposals: decision.kind === "offered" ? 1 : 0,
    ...accounting.counts,
    duplicateProposals,
    refusedEvents,
    returns,
  };
  const result = commitAdmission(journal, {
    operationId,
    identity: queue.identity,
    expectedRevision: prior.revision,
    state: {
      references: accounting.references,
      pending: observed.pending,
      settledIds: observed.settledIds,
      at: pace.now,
      schedule: next.state,
      fingerprint,
      comparison: paceResult.snapshot,
      ...(retained.length
        ? {
            offerPace: {
              basis: basis ?? paceBasis(evidence, paceResult.guides),
              pending: retained,
            },
          }
        : {}),
      report,
    },
  });
  if (result.kind === "committed") return { kind: "recorded", report };
  if (result.kind === "replayed") {
    const recovered = result.snapshot.state.report;
    return recovered ? { kind: "replayed", report: recovered } : { kind: "unavailable" };
  }
  return { kind: result.kind };
}
