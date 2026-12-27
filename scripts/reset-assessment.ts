/** Local private tick. No requests to public trackers are made from this process. */
import {
  reconcileSavedReset,
  hasUnframedBalance,
  retainReportConflicts,
  oldResetObservations,
  type ReportIO,
} from "@minsky/domain/capacity/reset-summary";
import { reviewBudget, reviewInterval } from "@minsky/domain/capacity/reset-budget";
import type { ResetNoticeState } from "@minsky/domain/capacity/codex-reset-notice";
import {
  assessResetCycle,
  type ResetCycleInput,
  type ResetJournal,
} from "@minsky/domain/capacity/reset-cycle";
import { parseResetJournal, withSupervisorPace } from "@minsky/domain/capacity/reset-journal";
import { buildResetMeter, currentResetOffer } from "@minsky/domain/capacity/reset-trigger";
import { RECENT_WINDOW_MS } from "@minsky/domain/capacity/recent-history";
import type { ResetMeter } from "@minsky/domain/capacity/reset-meters";
import { resetBinding } from "../src/commands/ops/reset-store";

export interface ResetInputs {
  now(): number;
  source(): Promise<ResetNoticeState | null>;
  owner(): Promise<string | null>;
  previous(): Promise<ResetJournal | null>;
  reports?: Pick<ReportIO, "book" | "save" | "receipt" | "limit">;
  review?(): Promise<unknown>;
  supervisor?(): Promise<unknown>;
  direct(key: string): Promise<Omit<ResetMeter, "passive"> | null>;
  passive(
    key: string,
    interval?: ReturnType<typeof reviewInterval>
  ): Promise<ResetCycleInput["rows"] | null>;
  host(): Promise<ResetCycleInput["host"]>;
  match: Parameters<typeof assessResetCycle>[1];
  save(record: ResetJournal): Promise<void>;
}

export async function assessAnnouncedReset(io: ResetInputs) {
  const first = await io.source();
  const started = io.now();
  const initial = currentResetOffer(first, started);
  // After one lookback, the private query no longer includes the stated time.
  // Bound checks on abandoned notices without extending the deadline for work.
  if (!initial || started - initial.deadline >= RECENT_WINDOW_MS) return null;

  const account = await io.owner();
  if (!account) throw new Error("Missing signed-in reset account");
  const binding = resetBinding(account);
  const prior = await io.previous();
  // Terminal observations are durable. No need to wake a client every minute
  // after confirmation. Keep a dated record of the decision for the owner.
  const closed =
    prior?.binding === binding &&
    prior.post === initial.id &&
    prior.decision.end?.id === initial.id;
  const observe = initial.status !== "cancelled" && !closed;
  let evidence: unknown = null;
  if (observe && initial.verifiedUntil && io.review) {
    try {
      evidence = await io.review();
    } catch {
      // intentional-swallow: untrusted or missing review evidence can only suppress an increase.
      // Still record the account check so a corrupt review cannot suppress refill confirmation.
      evidence = null;
    }
  }
  const interval = reviewInterval(evidence, { now: io.now(), binding, offer: initial });
  const [direct, history, host] = observe
    ? await Promise.all([io.direct(account), io.passive(account, interval), io.host()])
    : ([null, null, null] as const);
  let instruction: unknown = null;
  if (observe && io.supervisor) {
    try {
      instruction = await io.supervisor();
    } catch {
      // intentional-swallow: missing confirmation leaves the applied pace unknown.
      instruction = null;
    }
  }
  const current = await io.source();
  if ((await io.owner()) !== account) throw new Error("Account changed during assessment");
  const now = io.now();
  const offer = currentResetOffer(current, now);
  const changed =
    initial.id !== offer?.id ||
    initial.deadline !== offer.deadline ||
    initial.status !== offer.status ||
    initial.announcedAt !== offer.announcedAt;
  const meter = direct ? buildResetMeter(direct, history, now) : null;
  const review = changed
    ? null
    : reviewBudget(evidence, { now, binding, offer, meter, history: history ?? [] });
  const record = parseResetJournal(
    assessResetCycle(
      {
        now,
        binding,
        prior,
        host,
        rows: history ?? [],
        meter,
        offer: changed && offer ? { ...offer, verifiedUntil: null } : offer,
        // Only the Conductor supervisor chooses workers. There is no launch path in this tick.
        policy: {
          supervisorOnly: true,
          enabled: true,
          until: Math.min(initial.deadline, review?.expiresAt ?? initial.deadline),
        },
        work: review?.work ?? null,
        applied: null,
      },
      io.match
    )
  );
  const final = retainReportConflicts(
    changed ? record : withSupervisorPace(record, instruction),
    prior
  );
  // A previous assessment may have committed just before interruption.
  // Do not overwrite the only local evidence for its receipts on the next launch.
  if (prior?.binding === binding && prior.post) {
    const replacing = prior.post !== final.post || prior.deadline !== final.deadline;
    if (replacing || hasUnframedBalance(prior)) {
      // For an edit of the same announcement, let a newly paired balance
      // contradict the outgoing report before the journal write. Only the old
      // frames and decision can supply its elapsed time or refill evidence.
      const edited =
        replacing &&
        prior.post === final.post &&
        prior.decision.outlook.announcedAt === final.decision.outlook.announcedAt;
      const journal = edited ? { ...prior, windows: [...prior.windows, ...final.windows] } : prior;
      await closeReports(io, { journal, replacing });
      if ((await io.owner()) !== account) throw new Error("Account changed during closeout");
    }
  }
  await io.save(final);
  return final.decision;
}

/** The summary reads only enrolled, locally verified evidence. Use the same
 * invocation after restarts even when the observation window has closed. */
async function closeReports(
  io: ResetInputs,
  previous?: { journal: ResetJournal; replacing: boolean }
) {
  if (!io.reports) return;
  await reconcileSavedReset({
    ...io.reports,
    now: io.now,
    binding: async () => {
      const key = await io.owner();
      return key ? resetBinding(key) : null;
    },
    current: async () => {
      const saved = previous?.journal ?? (await io.previous());
      if (!saved?.post || !saved.deadline) return null;
      const { outlook, end } = saved.decision;
      if (outlook.status === "none" || !outlook.announcedAt) return null;
      return {
        account: saved.binding,
        observations: oldResetObservations(saved),
        matched: [...(saved.reportConflicts ?? []), ...saved.windows],
        replacing: previous?.replacing ?? false,
        event: saved.post,
        deadline: saved.deadline,
        announcedAt: outlook.announcedAt,
        at: outlook.asOf,
        status: outlook.status,
        refill: end?.by ?? null,
        ttl: RECENT_WINDOW_MS,
      };
    },
  });
}

/** The tray owns enrollment. Accept only its fixed no-argument invocation. */
export async function runPrivateAssessment(
  ops: string | undefined,
  args: readonly string[],
  io: ResetInputs
) {
  if (ops !== "1" || args.length !== 0) return 2;
  try {
    await assessAnnouncedReset(io);
    await closeReports(io);
    return 0;
  } catch {
    // intentional-swallow: report failure to Ops by exit status, never relay an identity or path.
    return 1;
  }
}
