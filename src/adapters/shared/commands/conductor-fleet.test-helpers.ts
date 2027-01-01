import type { FleetRoute } from "@minsky/domain/capacity/fleet-snapshot";
import type { PriorityEvidence, PriorityPolicy } from "@minsky/domain/capacity/chat-priorities";
import type { EvidenceWindow } from "@minsky/domain/capacity/reference-work";
import type { ReadFleetWork } from "./conductor-fleet";

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HOUR_MS } from "@minsky/domain/capacity/pace-measure";
import { NOTICE_OUTBOX_FILE_NAME } from "@minsky/domain/capacity/notice-outbox";
import { privateSqliteFile } from "@minsky/domain/capacity/private-sqlite-file";
import { WEEK_MINUTES } from "@minsky/domain/capacity/reset-use";
import { PACE_CHECKPOINT_SCHEMA, paceJournal } from "@minsky/domain/capacity/service-pace-journal";
import type { PaceCheck } from "@minsky/domain/capacity/service-pace";

export const at = Date.UTC(2026, 11, 30, 12);
export const projectId = "aaaa1111-0000-4000-8000-000000000001";
export const claude = "a".repeat(16);
export const codex = "c".repeat(64);
export const expiresAt = at + 60_000;
function check(program: "claude" | "codex", subject: string): PaceCheck {
  const allowance = {
    scope: program === "claude" ? "all" : "none",
    limitId: program,
    durationMinutes: WEEK_MINUTES,
  };
  return {
    program,
    subject,
    allowance,
    expectedBy: expiresAt,
    holds: [],
    reading: {
      subject,
      usedPercent: program === "claude" ? 52 : 76,
      observedAt: at,
      receivedAt: at,
      resetAt: at + 24 * HOUR_MS,
      expiresAt,
    },
  };
}

export async function saved(
  checks: readonly PaceCheck[] = [
    check("claude", claude),
    check("codex", codex),
    check("claude", "b".repeat(16)),
  ]
) {
  const stateDir = await mkdtemp(join(tmpdir(), "conductor-fleet-"));
  const holder = {
    stateDir,
    now: () => at,
    claudeOwner: async () => claude,
    codexOwner: async () => codex,
    [Symbol.asyncDispose]: () => rm(stateDir, { recursive: true, force: true }),
  };
  const file = privateSqliteFile(stateDir, NOTICE_OUTBOX_FILE_NAME, PACE_CHECKPOINT_SCHEMA);
  try {
    await file.prepare();
    using db = file.open();
    const journal = paceJournal(db, {
      now: holder.now,
      currentIssuer: () => null,
      requestId: (): never => {
        throw new Error("Unexpected notice");
      },
    });
    const result = journal.record(
      { now: at, checks, directions: [], notice: null, duties: [] },
      { revision: 0 }
    );
    if (result.state !== "recorded") throw new Error("Expected a saved checkpoint");
    return holder;
  } catch (error) {
    await holder[Symbol.asyncDispose]();
    throw error;
  }
}

const workflow = { kind: "review", size: "s" } as const;
// The command inventory scans literal id fields in this directory. This is a workload key.
const REVIEW_MIX_ID = "verified-reviews";
const mix = {
  id: REVIEW_MIX_ID,
  fixedAt: at - 40 * 60_000,
  criterion: "accepted",
  parts: [{ ...workflow, count: 1 }],
};
const timing = { observedAt: at, validUntil: expiresAt };
const plan = { planEpoch: "first", promotion: "ordinary" };
const identity = { issuer: "private-issuer", generation: "active", tenure: "one" };
const evidenceId = "bound-work";
const conversation = "aaaa1111-0000-4000-8000-000000000002";
const remote = {
  conversation,
  app: "codex",
  area: "remote",
  binding: { kind: "direct", reference: "assigned-work" },
} as const;
const assignment = { ...remote, projectId, scope: "launcher", eligibility: "eligible" } as const;

function inputs(program: "claude" | "codex") {
  const claudeRoute = program === "claude";
  const subject = claudeRoute ? claude : codex;
  const provider = claudeRoute ? ("anthropic" as const) : ("openai" as const);
  const model = claudeRoute ? "claude-sonnet" : "gpt-5";
  const target = { route: program, model, subscription: subject };
  const planId = `${program}-plan`;
  const resourceId = `${program}-owner`;
  const specs: readonly [durationMinutes: number, hours: number, remainingPoints: number][] =
    claudeRoute
      ? [
          [WEEK_MINUTES, 24, 48],
          [300, 4, 12],
        ]
      : [[WEEK_MINUTES, 24, 24]];
  const limits = specs.map(([durationMinutes, hours, remainingPoints]) => {
    const resetAt = at + hours * HOUR_MS;
    const allowance = { limitId: program, scope: claudeRoute ? "all" : "none", durationMinutes };
    const windowId = `${program}-${durationMinutes}`;
    const period = { pool: windowId, plan: planId, period: plan.planEpoch, revision: "current" };
    return { allowance, windowId, period, remainingPoints, resetAt };
  });
  const checks = limits.map(({ allowance, remainingPoints, resetAt }) => ({
    program,
    subject,
    allowance,
    expectedBy: expiresAt,
    holds: [],
    reading: {
      subject,
      usedPercent: 100 - remainingPoints,
      observedAt: at,
      receivedAt: at,
      resetAt,
      expiresAt,
    },
  }));
  // Each of the same three completed reviews consumed two points of every
  // applicable allowance. One is a measured job cost and one is a mix quote.
  const receipts = [1, 2, 3].map((n): EvidenceWindow => {
    const id = `${program}-decision-${n}`;
    const startedAt = at - (30 - n) * 60_000;
    const endedAt = startedAt + 10_000;
    return {
      ...target,
      id,
      method: "aggregate",
      startedAt,
      endedAt,
      knownAt: endedAt + 1,
      complete: true,
      jobs: [
        {
          ...target,
          ...workflow,
          project: projectId,
          decision: id,
          workUnit: id,
          offeredAt: startedAt - 1,
          criterion: mix.criterion,
          accepted: true,
          attempts: [id],
        },
      ],
      readings: limits.map(({ allowance, resetAt }) => ({
        ...allowance,
        unit: "used-percent",
        step: 0,
        before: { ...plan, resetAt, observedAt: startedAt, value: n * 2 },
        after: { ...plan, resetAt, observedAt: endedAt, value: n * 2 + 2 },
      })),
    };
  });
  const outcomes = receipts.flatMap(({ id, startedAt, endedAt, readings }) =>
    readings.map(({ limitId, durationMinutes, scope, before, after }) => ({
      ...workflow,
      limitId,
      durationMinutes,
      scope,
      model,
      provider,
      subscription: subject,
      outcomeId: `${id}-${durationMinutes}`,
      workUnit: id,
      startedAt,
      endedAt,
      concurrency: "isolated" as const,
      before: {
        planEpoch: plan.planEpoch,
        resetAt: before.resetAt,
        observedAt: startedAt,
        usedPercent: before.value,
      },
      after: {
        planEpoch: plan.planEpoch,
        resetAt: after.resetAt,
        observedAt: endedAt,
        usedPercent: after.value,
      },
    }))
  );
  const resource = {
    resourceId,
    provider,
    planId,
    models: [model],
    accountRef: subject,
    subscriptionId: subject,
    funding: "included",
    policyRank: claudeRoute ? 1 : 0,
    windowCoverage: "complete",
    demand: {
      program,
      planId,
      planEpoch: plan.planEpoch,
      accountRef: subject,
      revision: "1",
      verifiedAt: at,
      validUntil: expiresAt,
      outcomes,
    },
    windows: limits.map(({ allowance, windowId, period, remainingPoints, resetAt }) => ({
      allowance,
      windowId,
      period,
      remainingPoints,
      models: "all" as const,
      binding: { kind: "bound" as const, accountRef: subject },
      periodStartsAt: resetAt - allowance.durationMinutes * 60_000,
      periodEndsAt: resetAt,
      observedAt: at,
      evidenceExpiresAt: expiresAt,
      committedPoints: 0,
      reserves: [],
      pace: {
        targetPointsPerHour: claudeRoute ? 2 : 1,
        observedPointsPerHour: claudeRoute ? 0.4 : 2,
      },
    })),
  } as const;
  const route: FleetRoute = {
    route: program,
    resourceId,
    model,
    subject,
    planId,
    windows: limits.map(({ windowId, period, resetAt }) => ({
      windowId,
      period,
      resetAt,
      asOf: at,
      validUntil: expiresAt,
      application: "applied",
      observedOrdinaryPointsPerHour: claudeRoute ? 0.4 : 2,
      charges: claudeRoute
        ? []
        : [{ useId: "private-use-recorded", reserved: 4, metered: 2, work: assignment }],
      exemptions: claudeRoute
        ? []
        : [
            { kind: "charge", useId: "private-use-recorded", work: assignment },
            {
              kind: "additional",
              useId: "private-use-pending",
              points: { lower: 4, value: 4, upper: 4 },
              work: assignment,
            },
          ],
    })),
    pricing: {
      method: "aggregate",
      receipts,
      query: {
        ...target,
        ...plan,
        mix,
        project: projectId,
        eligible: true,
        asOf: at,
        cutoff: at - 10 * 60_000,
        validUntil: expiresAt,
        limits: limits.map(({ allowance, resetAt, remainingPoints }) => ({
          ...allowance,
          resetAt,
          remainingPoints,
          observedAt: at,
          stepPoints: 0,
          expiresAt,
        })),
      },
    },
  };
  return { model, route, resource, checks };
}

/** Fictional local evidence for one job moving between independently priced routes. */
export async function matchedHost() {
  const a = inputs("claude"),
    b = inputs("codex");
  const weekly = b.resource.windows[0];
  if (!weekly) throw new Error("Missing weekly limit");
  const policy: PriorityPolicy = {
    projectId,
    version: 2,
    excluded: [],
    groups: [{ areas: ["remote"], unresolved: [] }],
    chats: [
      {
        ...remote,
        exemption: {
          scope: assignment.scope,
          effect: "exempt-from-pacing",
          evidence: "operator",
          startsAt: at - 1,
          review: { kind: "period", expiresAt, ...weekly.period },
        },
      },
    ],
  };
  const facts: PriorityEvidence = {
    projectId,
    now: at,
    currentOwner: () => undefined,
    register: {
      remote: {
        phase: "active",
        app: "codex",
        holder: "aaaa1111-0000-4000-8000-000000000003",
        since: new Date(at - 10).toISOString(),
        log: [],
      },
    },
    direct: [
      { ...remote, projectId, scope: assignment.scope, verifiedAt: at, validUntil: expiresAt },
    ],
    periods: [...a.resource.windows, ...b.resource.windows].map(({ period }) => ({
      ...period,
      ...timing,
      usable: true,
    })),
  };
  const readWork: ReadFleetWork = async (project, now) => {
    if (project !== projectId || now !== at) throw new Error("Unrecognized snapshot");
    return {
      authority: {
        identity,
        projectId,
        evidenceId,
        revision: 3,
        verifiedAt: at,
        validUntil: expiresAt,
        roster: { mix, included: ["claude", "codex"], excluded: [] },
      },
      work: {
        projectId,
        journal: { revision: 3, state: { uses: [], last: null } },
        routes: [a.route, b.route],
        queue: {
          identity,
          evidenceId,
          offerExpiresAt: expiresAt,
          pace: "positive",
          requirements: [
            {
              jobId: "ready",
              owner: conversation,
              tenure: assignment.binding.reference,
              scope: assignment.scope,
              slots: ["private-machine"],
            },
          ],
          input: {
            assessedAt: at,
            holds: [],
            priorities: { facts, policy },
            resources: [a.resource, b.resource],
            jobs: [
              {
                jobId: "ready",
                work: assignment,
                ready: true,
                priorityRank: 0,
                waitingSince: at,
                models: [b.model, a.model],
                planIds: "any",
                subscriptionIds: "any",
                measuredCosts: [],
                workload: workflow,
              },
            ],
          },
        },
        forecast: {
          mix,
          endAt: expiresAt,
          shared: { ...timing, limits: [] },
          measured: null,
          setting: {
            ...timing,
            kind: "applied",
            mixId: REVIEW_MIX_ID,
            lower: 1,
            value: 1,
            upper: 1,
            evidence: { source: "private-decision", dependsOn: [], exceptions: [] },
          },
          demand: {
            ...timing,
            active: [],
            // The slot-comparison cases bind these secondary pools explicitly.
            machines: ["private-machine", "shared", "busy", "free"].map((id) => ({
              id,
              rate: 3,
              occupied: 0,
            })),
            offers: [
              { id: "ready", machine: "private-machine", rate: 2, eligible: ["codex", "claude"] },
            ],
          },
        },
      },
    };
  };
  return { ...(await saved([...a.checks, ...b.checks])), project: { projectId, readWork } };
}
