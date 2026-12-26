import type { ResetView } from "./conductor-reset";

export function resetExample(now: number) {
  const hour = 3_600_000;
  return {
    asOf: now,
    deadline: now + 2 * hour,
    announcedAt: now - hour,
    status: "scheduled",
    sourceUrl: "https://x.com/thsottiaux/status/123456789",
    forecast: { early: now + hour, typical: now + 2 * hour, late: now + 3 * hour, samples: 7 },
    confirmation: "pending",
    usablePoints: 9,
    expiresAt: now + hour,
    targetPointsPerHour: 4,
    recentPointsPerHour: 2,
    recommended: "elevated",
    applied: "normal",
    reason: "Waiting for available workers.",
    gains: null,
  } satisfies ResetView;
}
