import { RESET_NOTICE_FRESH_MS, type ResetNoticeState } from "./codex-reset-notice";
import type { ResetHistoryReading } from "./reset-history";
import { wasExhausted, type ResetMeter } from "./reset-meters";
import type { ResetOffer } from "./reset-pace";

/** Both public caches must still attest to the same dated post. The second
 * interpretation does not count as an independent assertion of a refill. */
export function currentResetOffer(
  state: ResetNoticeState | null,
  now: number,
  maxAgeMs = RESET_NOTICE_FRESH_MS
): ResetOffer | null {
  if (!state?.notice) return null;
  const { notice, checkedAt, cursor, corroboratedUntil } = state;
  const { id, sourceUrl, status, announcedAt, deadline } = notice;
  if (
    announcedAt > now ||
    announcedAt >= deadline ||
    checkedAt > now ||
    sourceUrl !== `https://x.com/thsottiaux/status/${id}`
  )
    return null;
  const verifiedUntil =
    state.health === "ok" &&
    state.reason === null &&
    state.failures === 0 &&
    state.lastSuccessAt === checkedAt &&
    cursor !== null &&
    cursor >= announcedAt &&
    cursor <= checkedAt &&
    status === "scheduled" &&
    notice.supersededBy === null &&
    !notice.suspendedFor &&
    notice.disputedAt === undefined &&
    notice.firstSeenAt <= checkedAt &&
    notice.updatedAt <= checkedAt &&
    state.bulletin?.withheld !== id &&
    state.corroboration === "agreed" &&
    corroboratedUntil !== undefined
      ? Math.min(deadline, corroboratedUntil, cursor + maxAgeMs)
      : null;
  return {
    id,
    sourceUrl,
    status,
    announcedAt,
    deadline,
    checkedAt,
    forecast: null,
    ...(notice.bound && verifiedUntil !== null && verifiedUntil > now
      ? { bound: notice.bound, updatedAt: notice.updatedAt }
      : {}),
    verifiedUntil: verifiedUntil !== null && verifiedUntil > now ? verifiedUntil : null,
  };
}

/** History has already been restricted to this signed-in subscription and passive source.
 * Missing windows remain missing, even if they appeared in an earlier frame. */
export function buildResetMeter(
  proof: Omit<ResetMeter, "passive">,
  history: readonly ResetHistoryReading[] | null,
  now: number
): ResetMeter | null {
  if (!proof.matched || !proof.plan || proof.plan !== proof.localPlan || !history) return null;
  const rows = history.filter((r) => r.limitId === "codex" && r.scope === "none");
  if (!rows.length || rows.some((r) => r.observedAt > now || r.receivedAt > now)) return null;
  const latest = rows.reduce((t, r) => Math.max(t, r.observedAt), 0);
  const passive = rows.filter((r) => r.observedAt === latest);
  if (
    !passive.length ||
    passive.some((row) => row.planType !== proof.plan) ||
    new Set(passive.map((r) => r.durationMinutes)).size !== passive.length
  )
    return null;
  if (passive.some((row) => row.usedPercent !== 100 && wasExhausted(row, rows, now))) return null;
  return { ...proof, passive };
}
