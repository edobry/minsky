/** Only the dated release and handback boundaries come from the incumbent's record. All
 * work, measured costs, appointments, acceptances and execution are fictional. */
import type { InterchatGrant, StoredMessage } from "../mesh/interchat/contract";
import type { Database } from "bun:sqlite";
import {
  emptyCoordination,
  type compareCoordination,
  type CoordinationInput,
  type CoordinationState,
} from "./coordination-cycle";
import { coordinationJournal, type CoordinationAppointment } from "./coordination-journal";
import { WEEK_MINUTES } from "./reset-use";
import type { JournalIdentity } from "./work-admission-journal";
import type { Reservation, WorkEvent } from "./work-reservations";

export const minute = 60_000;
export const origin = Date.UTC(2026, 11, 30, 12);
export const boundary = (minutes: number, seconds: number) =>
  origin + minutes * minute + seconds * 1000;
const nextWeek = origin + 120 * 60 * minute;
const model = "test-model";
const accountRef = "test-period";
const resourceId = "desk";
const windowId = "week";
const provider = {
  program: "codex" as const,
  subject: accountRef,
  allowance: { limitId: "codex", scope: "none", durationMinutes: WEEK_MINUTES },
};

export function frame(
  identity: JournalIdentity,
  operationId: string,
  now: number,
  jobs: readonly string[] = [],
  events: readonly WorkEvent[] = []
): CoordinationInput {
  const expiresAt = now + 2 * minute;
  const reading = {
    subject: accountRef,
    observedAt: now,
    receivedAt: now,
    usedPercent: 31,
    resetAt: nextWeek,
    expiresAt,
  };
  return {
    operationId,
    programs: [
      {
        resourceId,
        program: provider.program,
        native: [{ windowId, allowance: provider.allowance }],
      },
    ],
    pace: {
      now,
      notice: null,
      checks: [{ ...provider, expectedBy: expiresAt, holds: [], reading }],
      duties: [],
      directions: [],
    },
    queue: {
      identity,
      evidenceId: "fixture",
      offerExpiresAt: expiresAt,
      pace: "positive",
      requirements: jobs.map((jobId) => ({
        jobId,
        owner: `owner-${jobId}`,
        tenure: "initial",
        slots: ["fixture"],
      })),
      input: {
        assessedAt: now,
        holds: [],
        jobs: jobs.map((jobId, priorityRank) => ({
          jobId,
          ready: true,
          priorityRank,
          waitingSince: origin - minute,
          models: [model],
          planIds: "any",
          subscriptionIds: "any",
          measuredCosts: [{ resourceId, windowId, modelId: model, points: 1, measuredAt: now }],
        })),
        resources: [
          {
            resourceId,
            accountRef,
            provider: "openai",
            subscriptionId: "fictional",
            planId: "included",
            models: [model],
            funding: "included",
            policyRank: 0,
            windowCoverage: "complete",
            windows: [
              {
                windowId,
                models: "all",
                binding: { kind: "bound", accountRef },
                periodStartsAt: nextWeek - WEEK_MINUTES * minute,
                periodEndsAt: nextWeek,
                observedAt: now,
                evidenceExpiresAt: expiresAt,
                remainingPoints: 69,
                committedPoints: 0,
                reserves: [],
                pace: { targetPointsPerHour: null, observedPointsPerHour: 0 },
              },
            ],
          },
        ],
      },
    },
    events,
    duties: [],
    holds: [],
    audiences: [],
    evidence: [],
    current: [],
  };
}

export function observe(
  use: Reservation,
  at: number,
  kind: WorkEvent["kind"],
  confirmedExit = true
): WorkEvent {
  const data = {
    ...use.requirement,
    useId: use.useId,
    issuer: use.issuer,
    resourceId: use.proposal.resourceId,
    at,
  };
  return kind === "returned" ? { ...data, kind, confirmedExit } : { ...data, kind };
}

type Notice = CoordinationInput["pace"]["notice"];
export function period(
  identity: JournalIdentity,
  id: string,
  now: number,
  notice: Notice,
  mode: "depleted" | "paused" | "resumed"
): CoordinationInput {
  const renewed = mode !== "depleted";
  const resume = mode === "resumed";
  const input = frame(identity, id, now, ["held", "eligible"]);
  const base = input.pace.checks[0];
  if (!base?.reading) throw new Error("Missing fictional balance");
  const reading = renewed ? base.reading : { ...base.reading, usedPercent: 100, resetAt: origin };
  return {
    ...input,
    pace: {
      ...input.pace,
      notice,
      checks: [{ ...base, reading }],
      directions: [
        {
          ...provider,
          mode: resume ? "pace" : "pause",
          revision: resume ? 2 : 1,
          recordedAt: resume ? origin + 4 * minute : origin - 2 * minute,
          validUntil: nextWeek,
          priority: ["eligible"],
          guideMs: 60 * minute,
          tolerancePoints: 1,
          reservePoints: 0,
          stopLinePercent: 100,
          estimate: resume
            ? { at: origin + 364 * minute, resetAt: nextWeek, noticeRevision: "day" }
            : null,
        },
      ],
    },
    queue: {
      ...input.queue,
      pace: resume ? "positive" : "paused",
      input: {
        ...input.queue.input,
        jobs: input.queue.input.jobs.map((job) => ({ ...job, ready: job.jobId !== "held" })),
      },
    },
  };
}

export const incumbent = {
  holder: "incumbent",
  identity: { issuer: "chat", generation: "a", tenure: "one" },
};
export const proposed = {
  holder: "engine",
  identity: { issuer: "service", generation: "b", tenure: "two" },
};
export const returned = {
  holder: incumbent.holder,
  identity: { issuer: "chat", generation: "c", tenure: "three" },
};

export function mailStore(current: CoordinationAppointment | null = incumbent) {
  return {
    current,
    ledger: new Map<string, StoredMessage>(),
    writes: [] as [string, string, string, number][],
  };
}

export const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
export function sender(owner: CoordinationAppointment): InterchatGrant["principal"] {
  const { identity } = owner;
  return identity.issuer === "service"
    ? { kind: "service", serviceId: owner.holder }
    : {
        kind: "chat",
        area: "coordinator",
        chat: owner.holder,
        app: "codex",
        holder: id(9),
        since: new Date(origin - 10 * minute).toISOString(),
        tenure: identity.tenure === incumbent.identity.tenure ? 1 : 3,
      };
}
export function open(
  db: Database,
  expected: CoordinationAppointment,
  current: CoordinationAppointment | null
): ReturnType<typeof coordinationJournal<CoordinationState>> {
  return coordinationJournal(db, {
    expected,
    current: () => current,
    initial: emptyCoordination,
    decode(value): CoordinationState {
      if (!value || typeof value !== "object" || !("schedule" in value) || !("pending" in value))
        throw new Error("Rehearsal ledger incomplete");
      return value as CoordinationState;
    },
  });
}

type Result = Awaited<ReturnType<typeof compareCoordination>>;
export function recorded(result: Result): Extract<Result, { report: unknown }>["report"] {
  if (result.kind !== "recorded")
    throw new Error(`Expected a fresh comparison, got ${result.kind}`);
  return result.report;
}

export function evidence(report: ReturnType<typeof recorded>) {
  const {
    pending,
    settled,
    proposals,
    returns,
    refusedEvents,
    pendingAcknowledgments,
    recipients,
  } = report;
  return {
    pending,
    settled,
    proposals,
    returns,
    refusedEvents,
    pendingAcknowledgments,
    recipients: recipients.map(({ inserted, acknowledged, decided, resolved, held, worked }) => ({
      inserted,
      acknowledged,
      decided,
      resolved,
      held,
      worked,
    })),
  };
}

export function paused(
  now: number,
  operationId: string,
  owner: CoordinationAppointment
): CoordinationInput {
  return {
    operationId,
    pace: { now, notice: null, checks: [], duties: [], directions: [] },
    queue: {
      identity: owner.identity,
      evidenceId: "pause",
      offerExpiresAt: now + 60_000,
      pace: "paused",
      requirements: [],
      input: { assessedAt: now, jobs: [], resources: [], holds: [] },
    },
    programs: [],
    events: [],
    duties: [],
    holds: [],
    audiences: [],
    evidence: [],
    current: [],
  };
}

// Compare whether admission was open at the recorded boundaries. The merge
// was authorized earlier. No line asserts a launch time or a measured cost.
export const openings = [
  { at: boundary(12, 29), operationId: "validation", reference: "validation-window" },
  { at: boundary(21, 12), operationId: "publication", reference: "publication-window" },
  { at: boundary(30, 10), operationId: "merge", reference: "merge-window" },
].map((row) => ({
  ...row,
  key: `work:${row.operationId}`,
  identity: incumbent.identity,
  outcome: "offered" as const,
  credited: false,
  tokens: null,
}));

export function audience(now: number, current: CoordinationInput["current"]) {
  const window = {
    ...provider.allowance,
    program: provider.program,
    subject: provider.subject,
    resetAt: nextWeek,
  };
  const intent = {
    kind: "guidance" as const,
    reference: "policy-two",
    at: now,
    expiresAt: now + minute,
    operation: "check",
    scope: "agent",
    window,
    decisionRevision: 2,
  };
  return {
    current,
    audiences: [
      {
        now,
        intent,
        candidates: current.map((appointment, i) => ({
          appointment,
          conversation: appointment.recipient.holder,
          window,
          active: i !== 2,
          revision: 2,
          cost: "included" as const,
          workload: "eligible" as const,
          holds: i === 1 ? ["independent"] : [],
        })),
        evidence: {
          window,
          changeReference: intent.reference,
          observedAt: now,
          expiresAt: now + minute,
          confirmed: true,
          eligibility: "included" as const,
        },
      },
    ],
  };
}

export function addressed(
  positive: CoordinationInput,
  holder: NonNullable<CoordinationInput["current"][number]>,
  rate: number | null
): CoordinationInput {
  return {
    ...positive,
    queue: {
      ...positive.queue,
      input: {
        ...positive.queue.input,
        resources: positive.queue.input.resources.map((r) => ({
          ...r,
          windows: r.windows.map((w) => ({ ...w, pace: { ...w.pace, targetPointsPerHour: rate } })),
        })),
      },
      requirements: positive.queue.requirements.map((r) =>
        r.jobId === "eligible"
          ? { ...r, owner: holder.recipient.holder, tenure: String(holder.recipient.tenure) }
          : r
      ),
    },
  };
}
export function observationAt(resumed: CoordinationInput, time: number): CoordinationInput {
  return {
    ...resumed,
    operationId: `observe-${time}`,
    pace: { ...resumed.pace, now: time },
    audiences: [],
    queue: { ...resumed.queue, input: { ...resumed.queue.input, assessedAt: time } },
  };
}
