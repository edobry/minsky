/** Private composition shared by Conductor's scheduling host and its read-only chart.
 * No project or account identifier is accepted from an HTTP request. */
import { latestWorkPace, readWorkComparison } from "@minsky/domain/capacity/work-pace-history";
import { isDeepStrictEqual } from "node:util";
import { fleetSnapshot, type FleetSnapshotInput } from "@minsky/domain/capacity/fleet-snapshot";
import { defaultCapacityStateDir, signedInClaudeBinding } from "@minsky/domain/capacity/live";
import { NOTICE_OUTBOX_FILE_NAME } from "@minsky/domain/capacity/notice-outbox";
import { privateSqliteFile } from "@minsky/domain/capacity/private-sqlite-file";
import { evaluatePace } from "@minsky/domain/capacity/service-pace";
import { paceGuide, sameWindow, type PaceGuide } from "@minsky/domain/capacity/service-pace-guide";
import {
  PACE_CHECKPOINT_SCHEMA,
  readPaceCheckpoint,
} from "@minsky/domain/capacity/service-pace-journal";
import { readServicePace } from "@minsky/domain/capacity/service-pace-reader";
import { limitGuide } from "@minsky/domain/capacity/service-pace-review";
import { selectWorkAdmission } from "@minsky/domain/capacity/work-admission";
import { codexOwner, readCodexPaceReport } from "../../../commands/ops/codex-pace-report";

/** Only the protected scheduling transaction can attest this part of the snapshot. */
export type ReadFleetWork = (
  projectId: string,
  asOf: number
) => Promise<Pick<FleetSnapshotInput, "authority" | "work">>;

export interface FleetProject {
  readonly projectId: string;
  readonly readWork: ReadFleetWork;
}

export interface FleetHost {
  readonly stateDir: string;
  readonly now: () => number;
  readonly claudeOwner: () => Promise<string | null>;
  readonly codexOwner: () => Promise<string | null>;
  readonly project?: FleetProject;
}

export function liveFleetHost(project?: FleetProject): FleetHost {
  return {
    stateDir: defaultCapacityStateDir(),
    now: Date.now,
    claudeOwner: () => signedInClaudeBinding(),
    codexOwner,
    ...(project ? { project } : {}),
  };
}

type Report = NonNullable<Awaited<ReturnType<typeof readCodexPaceReport>>>;
type Checkpoint = NonNullable<ReturnType<typeof readPaceCheckpoint>>;

async function optional<T>(read: () => Promise<T>) {
  try {
    return await read();
  } catch {
    // intentional-swallow: a private source can fail independently and name account data.
    return null;
  }
}

async function owners(host: FleetHost) {
  const [claude, codex] = await Promise.all([
    optional(host.claudeOwner),
    optional(host.codexOwner),
  ]);
  return {
    claude: claude && /^[a-f0-9]{16}$/.test(claude) ? claude : null,
    codex: codex && /^[a-f0-9]{64}$/.test(codex) ? codex : null,
  };
}

function codexProof(subject: string, report: Report) {
  const { program, recordedAt, calculatedAt, checkedAt, withdrawalReason } = report;
  return {
    resource: JSON.stringify(["codex", subject]),
    program,
    recordedAt,
    calculatedAt,
    checkedAt,
    withdrawalReason,
    windows: report.windows.map(
      ({
        scope,
        durationMinutes,
        coverage,
        observedAt,
        resetAt,
        balancePoints,
        expiresAt,
        mode,
        until,
        pointsPerHour,
      }) => ({
        scope,
        durationMinutes,
        coverage,
        observedAt,
        resetAt,
        balancePoints,
        expiresAt,
        mode,
        until,
        pointsPerHour,
      })
    ),
  };
}

// Reprice the saved readings at assembly. Anchors are notification baselines and
// need not describe the latest meter. Reuse the service's plan and hold rules.
function guidesFor(
  checkpoint: Checkpoint,
  program: "claude" | "codex",
  subject: string,
  now: number
): PaceGuide[] {
  const { anchors, readings, plans, lastDirections } = checkpoint.comparison;
  const guides: PaceGuide[] = [];
  for (const [index, { row, baseline }] of readings.entries.entries()) {
    if (row.subject !== subject || row.program !== program) continue;
    const anchor = anchors[index];
    if (!anchor || !sameWindow(anchor.window, { ...row, subject })) return [];
    const window =
      row.coverage === "current"
        ? evaluatePace({ now, checks: [{ ...row, reading: baseline }] }).windows[0]
        : row;
    if (!window) return [];
    const advice = paceGuide({
      now,
      window,
      direction: anchor.policy,
      pausedPreviously: lastDirections.some(
        (item) => sameWindow(row, item) && item.mode === "pause"
      ),
      discretionary: anchor.mode === "available",
      notice: checkpoint.notice,
    });
    guides.push(
      limitGuide(
        advice,
        plans.find((p) => sameWindow(row, p.context)),
        now
      )
    );
  }
  return guides;
}

async function recorded(
  host: FleetHost,
  initial: Awaited<ReturnType<typeof owners>>,
  report: Report | null,
  asOf: number
) {
  const file = privateSqliteFile(host.stateDir, NOTICE_OUTBOX_FILE_NAME, PACE_CHECKPOINT_SCHEMA);
  if (!(await file.exists())) return null;
  const current = await owners(host);
  using db = file.openReadOnly();
  return db.transaction(() => {
    const checkpoint = readPaceCheckpoint(db);
    if (!checkpoint || checkpoint.recordedAt > asOf) return null;
    const guides: PaceGuide[] = [];
    const { claude, codex } = current;
    if (claude && claude === initial.claude) {
      guides.push(...guidesFor(checkpoint, "claude", claude, asOf));
    }
    if (
      !codex ||
      initial.codex !== codex ||
      !report ||
      report.checkedAt > asOf ||
      report.program !== "codex" ||
      report.recordedAt !== checkpoint.recordedAt
    )
      return { guides, codex: null };
    // A protected pause can be committed without moving the last meter tick.
    // Compare the instruction and its matching control lease in this very read.
    const decision = latestWorkPace(db, codex);
    let until = Infinity;
    if (report.withdrawalReason === null) {
      if (!isDeepStrictEqual(decision?.summary ?? null, report.instruction))
        return { guides, codex: null };
      if (decision) {
        const control = readWorkComparison(db, checkpoint.revision, decision.summary.revision);
        if (!control || control.reason) return { guides, codex: null };
        until = Math.min(decision.until, control.expiresAt);
        if (until <= Math.max(asOf, host.now())) return { guides, codex: null };
      }
    }
    const proof = codexProof(codex, report);
    const comparison = readServicePace(
      db,
      () => ({ program: "codex", subject: codex }),
      () => report.calculatedAt
    );
    if (
      !comparison ||
      report.withdrawalReason !== null ||
      !isDeepStrictEqual(comparison.windows, report.windows)
    )
      return { guides, codex: proof };
    for (const guide of guidesFor(checkpoint, "codex", codex, asOf)) {
      guides.push(
        guide.expiresAt !== null && until < guide.expiresAt ? { ...guide, expiresAt: until } : guide
      );
    }
    return { guides, codex: proof };
  })();
}

function withholdStaleCurrent<
  T extends {
    history: readonly { measured: { validUntil: number } | null; observedCoverage?: unknown }[];
  },
>(fleet: T | null, checkedAt: number) {
  const last = fleet?.history.at(-1);
  if (!fleet || !last?.observedCoverage) return fleet;
  if (last.measured && last.measured.validUntil > checkedAt) return fleet;
  return {
    ...fleet,
    history: fleet.history.map((row, index) =>
      index === fleet.history.length - 1
        ? { ...row, measured: null, observedCoverage: undefined }
        : row
    ),
  };
}

/** Complete the owner-checked Codex calculation before the caller fixes asOf.
 * The native read, the protected queue and both consumers share that instant. */
export async function prepareConductorFleet(host: FleetHost) {
  const initial = await owners(host);
  const report = initial.codex
    ? await optional(() =>
        readCodexPaceReport({
          stateDir: host.stateDir,
          now: host.now,
          owner: async () => ((await host.codexOwner()) === initial.codex ? initial.codex : null),
        })
      )
    : null;
  return async (asOf: number) => {
    const { project } = host;
    const projectId = project?.projectId ?? "";
    const work =
      project && projectId.trim() ? await optional(() => project.readWork(projectId, asOf)) : null;
    const saved = await optional(() => recorded(host, initial, report, asOf));
    const snapshot = fleetSnapshot({
      projectId,
      asOf,
      guides: saved?.guides ?? [],
      authority: work?.authority ?? null,
      work: work?.work ?? null,
    });
    const checkedAt = host.now();
    const { queue, native } = snapshot;
    const fleet = withholdStaleCurrent(snapshot.fleet, checkedAt);
    const current =
      Number.isSafeInteger(checkedAt) &&
      checkedAt >= asOf &&
      queue &&
      checkedAt < queue.offerExpiresAt;
    if (!current || !queue)
      return { native, codex: saved?.codex ?? null, queue: null, admission: null, fleet: null };
    const resources = queue.input.resources.map((resource) => {
      const expired = resource.windows.some(
        (w) => w.evidenceExpiresAt === null || w.evidenceExpiresAt <= checkedAt
      );
      return expired || (resource.demand && resource.demand.validUntil <= checkedAt)
        ? { ...resource, windowCoverage: "partial" as const }
        : resource;
    });
    const input = { ...queue.input, resources, checkedAt };
    // Advisory only. Scheduling still rechecks occupancy and authority at commit.
    const decision =
      queue.pace === "positive"
        ? selectWorkAdmission({ ...input, jobs: snapshot.advisoryJobs })
        : null;
    // Like the reservation, a preview cannot outlive the queue or its issuer.
    const admission =
      decision?.kind === "propose" && decision.proposal.validUntil > queue.offerExpiresAt
        ? { ...decision, proposal: { ...decision.proposal, validUntil: queue.offerExpiresAt } }
        : decision;
    return {
      native,
      codex: saved?.codex ?? null,
      queue: { ...queue, input },
      admission,
      fleet: fleet && (fleet.outlook[0]?.endAt ?? asOf) > checkedAt ? fleet : null,
    };
  };
}
