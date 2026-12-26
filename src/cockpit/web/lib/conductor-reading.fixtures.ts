import type { ClaudeFetch } from "./conductor-claude";

export const CLAUDE_NOW = Date.parse("2026-12-21T12:00:00Z");

export function claudeText(at: number, extra: Record<string, unknown> = {}) {
  return JSON.stringify({
    kind: "assessment",
    provider: "anthropic",
    assessedAt: at,
    collection: { status: "collected" },
    ...extra,
    observations: ["all", "model:fable"].map((scope, i) => ({
      allowance: { limitId: "claude", scope, durationMinutes: 10080 },
      share: i ? 0.25 : null,
      observedAt: at,
      expiresAt: at + 90000,
      resetAt: at + 86400000,
      freshness: "fresh",
      availability: "answered",
      applicability: "applies",
      reported: true,
      headroomPercent: i ? 80 : 60,
      usedPercent: i ? 20 : 40,
      demandPercentPoints: null,
      gaps: ["missing-demand"],
    })),
  });
}

export const CODEX_TEXT = JSON.stringify({
  kind: "assessment",
  provider: "openai",
  assessedAt: CLAUDE_NOW,
  collection: { status: "collected" },
  observations: [
    {
      allowance: { limitId: "codex", scope: "none", durationMinutes: 10080 },
      observedAt: CLAUDE_NOW,
      expiresAt: CLAUDE_NOW + 90000,
      resetAt: null,
      availability: "answered",
      freshness: "fresh",
      applicability: "applies",
      reported: true,
      headroomPercent: 48,
      usedPercent: 52,
      demandPercentPoints: null,
      gaps: [],
    },
  ],
});

export const usable = (at: number) => async (): Promise<ClaudeFetch> => ({
  status: "ok",
  text: claudeText(at),
});

export function sequence(responses: ClaudeFetch[]) {
  const calls = { count: 0 };
  const load = async (): Promise<ClaudeFetch> => {
    const response = responses[Math.min(calls.count, responses.length - 1)] as ClaudeFetch;
    calls.count++;
    return response;
  };
  return { calls, load };
}

export const ok = (at: number, extra: Record<string, unknown> = {}): ClaudeFetch => ({
  status: "ok",
  text: claudeText(at, extra),
});

// The shape live Claude readings really have once old (mt#5632 live verification).
export function staleClaudeText(observedAt: number, assessedAt: number) {
  const reading = JSON.parse(claudeText(observedAt)) as {
    assessedAt: number;
    observations: {
      freshness: string;
      gaps: string[];
      expiresAt: number;
      headroomPercent: number;
      usedPercent: number;
    }[];
  };
  reading.assessedAt = assessedAt;
  for (const obs of reading.observations) {
    obs.freshness = "stale";
    obs.gaps = ["stale-evidence", "missing-demand"];
    obs.expiresAt = observedAt + 90_000;
  }
  return JSON.stringify(reading);
}

export function codexSample(usedPercent = 17, observedAt = CLAUDE_NOW): ClaudeFetch {
  return {
    status: "ok",
    text: JSON.stringify({
      kind: "assessment",
      provider: "openai",
      assessedAt: CLAUDE_NOW,
      collection: { status: "collected" },
      observations: [
        {
          allowance: { limitId: "codex", scope: "none", durationMinutes: 10080 },
          observedAt,
          expiresAt: observedAt + 90000,
          resetAt: CLAUDE_NOW + 86400000,
          usedPercent,
          headroomPercent: 100 - usedPercent,
          reported: true,
          availability: "answered",
          applicability: "applies",
          freshness: "fresh",
          demandPercentPoints: null,
          gaps: ["missing-demand"],
        },
      ],
    }),
  };
}

export const stopped = (at: number): ClaudeFetch => ({
  status: "ok",
  text: claudeText(at),
  checksStopped: true,
});

export interface Limit {
  scope?: string;
  minutes?: number;
  left?: number;
  resetAt: number | null;
  run?: number;
  availability?: "offline";
}

export function assessmentOf(
  provider: "openai" | "anthropic",
  limits: Limit[],
  observedAt = CLAUDE_NOW
) {
  const codex = provider === "openai";
  return JSON.stringify({
    kind: "assessment",
    provider,
    assessedAt: CLAUDE_NOW,
    collection: { status: "collected" },
    observations: limits.map((limit) => ({
      allowance: {
        limitId: codex ? "codex" : "claude",
        scope: limit.scope ?? (codex ? "none" : "all"),
        durationMinutes: limit.minutes ?? 10080,
      },
      share: limit.scope === "model:fable" ? 0.5 : null,
      observedAt,
      expiresAt: observedAt + 90_000,
      resetAt: limit.resetAt,
      freshness: "fresh",
      availability: limit.availability ?? "answered",
      applicability: "applies",
      reported: true,
      headroomPercent: limit.left ?? 50,
      usedPercent: 100 - (limit.left ?? 50),
      demandPercentPoints: limit.run ?? null,
      gaps: limit.run === undefined ? ["missing-demand"] : [],
    })),
  });
}
