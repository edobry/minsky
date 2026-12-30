/** A passive view of the comparison. The caller verifies the current owner and opens the
 * existing journal read-only. This view never supplies an effective instruction. */
import type { Database } from "bun:sqlite";
import { evaluatePace, type PaceCheck } from "./service-pace";
import { readPaceCheckpoint } from "./service-pace-journal";
import { paceGuide, sameWindow, usesWeeklyAnnouncement } from "./service-pace-guide";
import { uncoveredProviders } from "./service-pace-watch";
import { limitGuide } from "./service-pace-review";

type Identity = { readonly program: PaceCheck["program"]; readonly subject: string };

const scopes: Record<Identity["program"], readonly string[]> = {
  codex: ["none"],
  claude: ["all", "model:fable"],
  antigravity: ["gemini", "3p"],
  grok: ["all"],
};

/** Reads do not advance the checkpoint or acknowledge a duty. */
export function readServicePace(db: Database, owner: () => Identity | null, now: () => number) {
  const active = owner();
  if (!active?.subject.trim()) return null;
  const expected = { program: active.program, subject: active.subject };
  const checkpoint = readPaceCheckpoint(db);
  if (!checkpoint) return null;
  const current = owner();
  if (current?.program !== expected.program || current.subject !== expected.subject) return null;
  const at = now();
  if (!Number.isSafeInteger(at) || checkpoint.recordedAt > at) return null;
  const { readings, anchors } = checkpoint.comparison;
  const windows = readings.entries.flatMap(({ row, baseline }, index) => {
    const { program, subject, allowance } = row;
    if (
      program !== expected.program ||
      subject !== expected.subject ||
      !scopes[program].includes(allowance.scope)
    )
      return [];
    const anchor = anchors[index];
    if (
      !anchor ||
      anchor.window.subject !== subject ||
      anchor.window.program !== program ||
      anchor.window.allowance.scope !== allowance.scope ||
      anchor.window.allowance.durationMinutes !== allowance.durationMinutes ||
      anchor.window.allowance.limitId !== allowance.limitId
    )
      return [];
    const latest =
      row.coverage === "current"
        ? evaluatePace({ now: at, checks: [{ ...row, reading: baseline }] }).windows[0]
        : row;
    if (!latest) return [];
    const plan = checkpoint.comparison.plans.find((p) => sameWindow(row, p.context));
    const guide = limitGuide(
      paceGuide({
        now: at,
        window: latest,
        direction: anchor.policy,
        pausedPreviously: checkpoint.comparison.lastDirections.some(
          (d) => sameWindow(row, d) && d.mode === "pause"
        ),
        discretionary: anchor.mode === "available",
        notice: checkpoint.notice,
      }),
      plan,
      at
    );
    return [
      {
        scope: allowance.scope,
        durationMinutes: allowance.durationMinutes,
        coverage: latest.coverage,
        observedAt: latest.observedAt,
        resetAt: latest.resetAt,
        // Show the provider's balance separately from remaining work after the stop.
        balancePoints:
          latest.coverage === "current" && latest.usedPercent !== null
            ? 100 - latest.usedPercent
            : null,
        remaining: guide.remaining,
        mode: guide.mode,
        expiresAt: guide.expiresAt,
        ...(plan?.pending
          ? { review: { reason: plan.pending.reason, openedAt: plan.pending.openedAt } }
          : {}),
        ...(usesWeeklyAnnouncement(latest)
          ? { announcement: guide.notice?.kind ?? "unavailable" }
          : {}),
        basis: guide.basis,
        until: guide.until,
        ordinaryPerHour: guide.ordinaryPerHour,
        pointsPerHour: guide.pointsPerHour,
        band: guide.band,
      },
    ];
  });
  const manual = new Set(checkpoint.manual ?? []);
  const { duties } = checkpoint.comparison;
  for (const kind of ["collection", "evaluator", "delivery"] as const) {
    const tracked = duties.filter((d) => d.kind === kind);
    if (
      (!tracked.length && kind !== "collection") ||
      tracked.some((d) => d.status !== "covered" || d.gapOpen)
    )
      manual.add(kind);
  }
  if (windows.some((w) => w.announcement === "unavailable")) manual.add("announcement");
  const uncovered = uncoveredProviders(
    readings.entries.map(({ row }) => row),
    at
  );
  if (uncovered.length) manual.add("collection");
  return windows.length
    ? {
        state: "comparison" as const,
        program: expected.program,
        recordedAt: checkpoint.recordedAt,
        coverage: { manual: [...manual], uncovered },
        windows,
      }
    : null;
}
