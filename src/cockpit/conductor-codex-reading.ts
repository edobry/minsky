/** Private Codex limits for the signed-in host. No provider call or request-selected identity. */
import {
  currentResetDay,
  resetNoticeStateSchema,
  type ResetNoticeState,
} from "@minsky/domain/capacity/codex-reset-notice";
import { comparesReset } from "@minsky/domain/capacity/reset-coverage";
import { readLocalResetHistory } from "../commands/ops/codex-reset-history";
import { currentResetOffer } from "@minsky/domain/capacity/reset-trigger";
import { codexRunout } from "@minsky/domain/capacity/reset-meters";
import { readResetHistory } from "@minsky/domain/capacity/reset-history";
import { withRecentHistory, type RecentReading } from "@minsky/domain/capacity/recent-history";
import postgres from "postgres";
import { z } from "zod";
import { localAccount } from "../commands/ops/codex-identity";
export { signedInAccount, safeMetadata, supportsFileAccount } from "../commands/ops/codex-identity";
import { configuredUrl, localHistoryOptions } from "@minsky/domain/capacity/local-history-store";
import { ASSESSMENT_HORIZON_MS } from "@minsky/domain/capacity/provider-assessment";
import type { ConductorUnavailableReason } from "./conductor-claude-reading";

import { parseResetJournal, projectResetOutlook } from "@minsky/domain/capacity/reset-journal";
import type { ResetJournal } from "@minsky/domain/capacity/reset-cycle";
import { readPrivateReset, resetBinding } from "../commands/ops/reset-store";

const MAX_TIME = 8_640_000_000_000_000;
const CODEX = "codex";
const DB_TIMEOUT_SECONDS = 5;
async function latestCodexRows(account: string) {
  const sql = postgres({
    ...localHistoryOptions(await configuredUrl()),
    max: 1,
    connect_timeout: DB_TIMEOUT_SECONDS,
    connection: {
      default_transaction_read_only: true,
      statement_timeout: DB_TIMEOUT_SECONDS * 1000,
    },
    onnotice: () => {},
  });
  try {
    // Select the newest instant ONCE across all durations. Never carry a five-hour
    // balance forward into a newer weekly-only sample. Ties across conversations,
    // subscriptions or plan changes are ambiguous even if percentages agree.
    return await sql`
      with latest as (
        select h.subscription_id,h.native_session_id,h.plan_type,h.observed_at_ms,
               h.duration_minutes,h.used_percent,h.reset_at_ms,h.received_at_ms
        from public.capacity_accounts a
        join public.capacity_subscriptions s on s.account_id=a.id and s.provider=a.provider
        join public.capacity_quota_history h on h.subscription_id=s.id and h.provider=s.provider
        where a.provider='openai' and a.native_id=${account}::uuid
          and h.source='codex-session-log' and h.limit_id='codex' and h.scope='none'
        order by h.observed_at_ms desc fetch first 1 row with ties
      )
      select duration_minutes::float8 as "durationMinutes", used_percent as "usedPercent",
             received_at_ms::float8 as "receivedAt",observed_at_ms::float8 as "observedAt",reset_at_ms::float8 as "resetAt",
             (select count(distinct (subscription_id,native_session_id,plan_type))=1
                and bool_and(native_session_id is not null) from latest) as coherent
      from latest order by duration_minutes limit 17`;
  } finally {
    await sql.end({ timeout: DB_TIMEOUT_SECONDS });
  }
}

const instant = z.int().positive().max(MAX_TIME);
const sample = z
  .array(
    z.object({
      durationMinutes: z.int().positive(),
      usedPercent: z.number().min(0).max(100),
      observedAt: instant,
      receivedAt: instant.nullable().catch(null),
      resetAt: instant.nullable(),
      coherent: z.literal(true),
    })
  )
  .min(1)
  .max(16);

interface Source {
  account: () => Promise<string | null>;
  latest: (key: string) => Promise<readonly unknown[]>;
  now: () => number;
  history?: (
    key: string,
    assessedAt: number,
    confirmPlan: boolean
  ) => Promise<readonly RecentReading[] | null>;
  resetJournal?: () => Promise<ResetJournal | null>;
  resetNotice?: () => Promise<ResetNoticeState | null>;
}

type AnnouncedDay = ReturnType<typeof currentResetDay>;
function unavailable(reason: ConductorUnavailableReason, resetDay?: AnnouncedDay) {
  return { status: "unavailable" as const, reason, ...(resetDay && { resetDay }) };
}

export async function readCodexReading({
  account,
  latest,
  now,
  resetJournal,
  resetNotice,
  history,
}: Source) {
  try {
    const key = await account();
    if (!key) return unavailable("not-signed-in");
    let rows: readonly unknown[] | null = null;
    try {
      rows = await latest(key);
    } catch {
      // intentional-swallow: the error can include private connection information. The
      // result below says that the balance is unavailable.
    }
    // A broken or rotating decision file must never hide the original quota.
    let journal: ResetJournal | null = null;
    try {
      journal = (await resetJournal?.()) ?? null;
    } catch {
      // intentional-swallow: the optional private file may be absent or unreadable.
    }
    let readings: readonly RecentReading[] | null = null;
    try {
      if (history && rows?.length) {
        const at = now();
        const measured =
          journal && journal.binding === resetBinding(key) && comparesReset(journal, at);
        readings = await history(key, at, !!measured && journal?.frames.at(-1)?.plan === "promax");
        // The supervisor can apply a hold while history is being read. Never
        // continue with the first record if its replacement cannot be read.
        if (measured) {
          journal = null;
          journal = (await resetJournal?.()) ?? null;
        }
      }
    } catch {
      // intentional-swallow: timing is optional. Preserve the balance without private diagnostics.
    }
    // The public reader can withdraw the announcement during the history query.
    // Use its current local cache, without contacting a tracker on a page visit.
    let notice: ResetNoticeState | null = null;
    if (resetNotice) {
      try {
        notice = await resetNotice();
      } catch {
        // intentional-swallow: suppress extra pace advice but retain the original balance.
      }
    }
    if ((await account()) !== key) return unavailable("not-signed-in");
    const assessedAt = now();
    // Public news about a day. It says nothing about this account, so it does not
    // depend on a pace decision and a missing balance does not hide it.
    const resetDay = currentResetDay(notice, assessedAt);
    if (!rows) return unavailable("unavailable", resetDay);
    if (!rows.length) return unavailable("no-reading", resetDay);
    const parsed = sample.safeParse(rows);
    if (!parsed.success) return unavailable("unavailable", resetDay);
    const windows = parsed.data;
    if (
      new Set(windows.map((w) => w.durationMinutes)).size !== windows.length ||
      windows.some((w) => w.observedAt > assessedAt || w.observedAt !== windows[0]?.observedAt)
    ) {
      return unavailable("unavailable", resetDay);
    }
    const outlook = codexRunout(windows, readings, assessedAt);
    // The history query can observe a new limit before the next assessment.
    // codexRunout checks that its latest complete batch matches the displayed rows,
    // and retains earlier exhaustion within each still-active period.
    const advice = journal?.decision.outlook;
    const increasing = advice?.recommended === "elevated" || advice?.recommended === "push";
    const corroborated = outlook && outlook.windows.every((w) => w.kind !== "used-up");
    const resetOutlook = projectResetOutlook(
      increasing && (!corroborated || advice.status !== "scheduled") ? null : journal,
      resetBinding(key),
      windows,
      assessedAt,
      currentResetOffer(notice, assessedAt),
      { viewer: "cockpit", history: readings }
    );
    const observations = windows.map(({ durationMinutes, usedPercent, observedAt, resetAt }) => {
      const expiresAt = Math.min(observedAt + ASSESSMENT_HORIZON_MS, resetAt ?? MAX_TIME);
      return {
        allowance: { limitId: CODEX, scope: "none", durationMinutes },
        usedPercent,
        headroomPercent: 100 - usedPercent,
        observedAt,
        expiresAt,
        resetAt,
        freshness: assessedAt < expiresAt ? "fresh" : "stale",
        availability: "answered",
        applicability: "applies",
        reported: true,
        demandPercentPoints: null,
        gaps: ["missing-demand"],
      };
    });
    return {
      status: "ok" as const,
      ...(outlook && { outlook }),
      ...(resetOutlook && { resetOutlook }),
      ...(resetDay && { resetDay }),
      reading: {
        kind: "assessment",
        provider: "openai",
        assessedAt,
        collection: { status: "collected" },
        observations,
      },
    };
  } catch {
    // intentional-swallow: database and file diagnostics can include private connection information.
    return unavailable("unavailable");
  }
}

export const liveCodexReading = () =>
  readCodexReading({
    account: localAccount,
    latest: latestCodexRows,
    // Older history rows lack promax. Use the same private proof as the supervisor
    // only for a matching decision, never a second query or provider collection.
    history: (key, at, confirmPlan) =>
      confirmPlan
        ? readLocalResetHistory(key, () => at)
        : withRecentHistory((sql) => readResetHistory(sql, key, at)),
    resetJournal: () => readPrivateReset("pace", parseResetJournal),
    resetNotice: () => readPrivateReset("notice", (v) => resetNoticeStateSchema.parse(v)),
    now: Date.now,
  });
