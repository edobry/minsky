/**
 * Invented inputs for the demand-proposal example (mt#5624). Nothing here was measured.
 * The scenario shows an earlier `pro` period, an interleaved `plus` period, and a current
 * `pro` period with three isolated jobs, so the earlier period's work is not reused.
 */
import type { BindableAssessment, HistoryReading, ProposalInput } from "./demand-proposal";

const HOUR = 3_600_000;
const WEEK = 10_080;
export const SYNTHETIC_PROPOSAL_BASE = Date.UTC(2026, 11, 1);
export const SYNTHETIC_PROPOSAL_NOW = Date.UTC(2026, 11, 11);
const RESET = Date.UTC(2026, 11, 15);
const SYNTHETIC_HEADROOM = 60;

const row = (
  observedAt: number,
  usedPercent: number,
  planType: HistoryReading["planType"]
): HistoryReading => ({
  subscription: "synthetic-subscription",
  limitId: "claude",
  scope: "shared",
  durationMinutes: WEEK,
  observedAt,
  receivedAt: observedAt,
  usedPercent,
  resetAt: RESET,
  planType,
});

export function syntheticProposalScenario() {
  const t = SYNTHETIC_PROPOSAL_BASE;
  const now = SYNTHETIC_PROPOSAL_NOW;
  const liveAt = now - 60_000;
  const history: HistoryReading[] = [
    // First `pro` period, then a `plus` period, then `pro` again: three separate periods.
    row(t, 0, "pro"),
    row(t + 2 * HOUR, 6, "pro"),
    row(t + 12 * HOUR, 6, "plus"),
    row(t + 2 * 24 * HOUR, 6, "pro"),
  ];
  const intervals: Record<string, unknown>[] = [];
  const deltas = [2, 4, 3];
  deltas.forEach((delta, i) => {
    const startedAt = t + (3 + i) * 24 * HOUR;
    const endedAt = startedAt + HOUR;
    const base = 6 + i * 5;
    history.push(
      row(startedAt - 5 * 60_000, base, "pro"),
      row(endedAt + 5 * 60_000, base + delta, "pro")
    );
    intervals.push({
      workUnit: `synthetic-job-${i}`,
      provider: "anthropic",
      subscription: "current",
      model: "claude-opus",
      kind: "implementation",
      size: "m",
      startedAt,
      endedAt,
      isolation: "exclusive",
    });
  });
  history.push(row(liveAt, 100 - SYNTHETIC_HEADROOM, "pro"));
  const input: ProposalInput = {
    provider: "anthropic",
    workload: { model: "claude-opus", kind: "implementation", size: "m" },
    intervals,
  };
  const assess = (estimates?: Readonly<Record<string, number | null>>): BindableAssessment => {
    const demand = estimates?.["shared/10080"];
    return {
      kind: "assessment",
      provider: "anthropic",
      assessedAt: now,
      observations: [
        {
          allowance: { limitId: "claude", scope: "shared", durationMinutes: WEEK },
          observedAt: liveAt,
          usedPercent: 100 - SYNTHETIC_HEADROOM,
          resetAt: RESET,
          headroomPercent: SYNTHETIC_HEADROOM,
        },
      ],
      plan: { observed: "pro", observedAt: liveAt },
      // A stand-in for the live advice: only the comparison of demand with headroom.
      scenario: {
        fit:
          typeof demand !== "number"
            ? "unknown"
            : demand <= SYNTHETIC_HEADROOM
              ? "fits"
              : "does-not-fit",
        limiting: null,
        forecast: null,
      },
    };
  };
  return { input, now, history, assess };
}
