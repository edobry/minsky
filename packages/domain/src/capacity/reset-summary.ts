import type { ResetJournal, ResetObservation } from "./reset-cycle";
import { isDeepStrictEqual } from "node:util";
import type { ResetCloseout, ResetReports } from "./reset-report";
import { reconcileResetReport, type parseSupervisorReceipt } from "./reset-receipts";

/** The enrolled private assessment supplies the post and local confirmation.
 * A public tracker and a supervisor receipt cannot assert the account event. */
export interface EpisodeTick {
  account: string;
  event: string;
  announcedAt: number;
  deadline: number;
  at: number;
  status: "scheduled" | "confirmed" | "cancelled" | "uncertain" | "expired";
  refill: number | null;
  ttl: number;
  /** The next journal will replace the last account evidence for this notice. */
  replacing?: boolean;
  observations?: readonly ResetObservation[];
  /** Matched balances outside the ordered frame history may only contradict evidence. */
  matched?: readonly ResetObservation[];
}

/** Evidence comes from matched direct and passive samples. Stop at the first
 * weekly boundary even before the second local observation confirms a refill. */
export function oldResetObservations(saved: ResetJournal) {
  const result: ResetObservation[] = [];
  const first = saved.frames[0];
  const publication = saved.decision.outlook.announcedAt;
  if (!first || !publication) return result;
  let used = 0;
  for (const f of saved.frames) {
    if (
      f.plan !== first.plan ||
      f.resetAt !== first.resetAt ||
      f.availableResetCredits !== first.availableResetCredits ||
      f.accountRef !== saved.binding ||
      f.usedPercent === null ||
      f.usedPercent < used ||
      f.resetAt === null
    )
      break;
    used = f.usedPercent;
    if (f.passiveAt < publication) continue;
    result.push(
      {
        observedAt: f.passiveAt,
        durationMinutes: f.durationMinutes,
        usedPercent: f.usedPercent,
        resetAt: f.resetAt,
      },
      ...(f.shorter ?? []).filter((p) => p.observedAt >= publication)
    );
  }
  return result;
}

function sameSample(a: ResetObservation, b: ResetObservation) {
  return (
    a.observedAt === b.observedAt &&
    a.durationMinutes === b.durationMinutes &&
    a.resetAt === b.resetAt
  );
}

/** A supervisor report can arrive several ticks after the work ends. Keep
 * disagreements with its potential endpoints for exactly as long as those
 * samples remain in the private journal. An agreeing replay cannot erase one. */
export function retainReportConflicts(
  saved: ResetJournal,
  prior: ResetJournal | null
): ResetJournal {
  // A deadline edit invalidates the old receipt, but does not establish a
  // discarded balance when the same account sample survives the edit.
  const same =
    prior &&
    prior.binding === saved.binding &&
    prior.post === saved.post &&
    prior.decision.outlook.asOf <= saved.decision.outlook.asOf;
  const candidates = same
    ? [...(prior.reportConflicts ?? []), ...prior.windows, ...saved.windows]
    : saved.windows;
  const conflicts: ResetObservation[] = [];
  for (const sample of oldResetObservations(saved)) {
    const dispute = candidates.find(
      (p) => sameSample(sample, p) && p.usedPercent !== sample.usedPercent
    );
    if (dispute && !conflicts.some((p) => sameSample(p, dispute))) conflicts.push(dispute);
  }
  return conflicts.length ? { ...saved, reportConflicts: conflicts } : saved;
}

/** A repeated clock cannot advance refill detection. Recheck any such balance
 * before overwriting the journal in case the previous report write failed. */
export function hasUnframedBalance(saved: ResetJournal) {
  if (!saved.windows.length) return false;
  const frames = oldResetObservations(saved);
  return saved.windows.some(
    (p) => !frames.some((f) => sameSample(f, p) && f.usedPercent === p.usedPercent)
  );
}

function reportObservations(
  tick: EpisodeTick,
  observedAt: number,
  previous: readonly ResetObservation[] = []
) {
  const observations = tick.observations?.filter((p) => p.observedAt <= observedAt) ?? [];
  const known = [...observations, ...previous];
  // The same passive sample can be corrected even when the receipt or the
  // associated frame has rotated. Never establish a new endpoint from it.
  for (const p of tick.matched ?? []) {
    if (
      p.observedAt <= observedAt &&
      known.some((f) => sameSample(f, p) && f.usedPercent !== p.usedPercent)
    ) {
      observations.push(p);
    }
  }
  return observations;
}

export function summarizeReset(
  previous: ResetReports | null,
  tick: EpisodeTick,
  receipt: ReturnType<typeof parseSupervisorReceipt> | null,
  now: number
) {
  const { account, event, announcedAt, deadline, at, status, refill, ttl } = tick;
  const book = previous?.account === account ? previous : null;
  if (
    !Number.isSafeInteger(now) ||
    !Number.isSafeInteger(at) ||
    at > now ||
    at < announcedAt ||
    !Number.isSafeInteger(ttl) ||
    ttl <= 0 ||
    (refill !== null && (status !== "confirmed" || refill > at || refill <= announcedAt))
  )
    return book;
  const evidence =
    receipt?.account === account &&
    receipt.event === event &&
    receipt.announcedAt === announcedAt &&
    receipt.deadline === deadline &&
    receipt.reportedAt <= now
      ? receipt
      : null;
  const state: ResetCloseout["state"] =
    refill !== null
      ? "confirmed"
      : status === "cancelled"
        ? "cancelled"
        : now >= deadline + ttl
          ? "missed"
          : at >= deadline
            ? "expired"
            : "inconclusive";
  // While waiting, only an existing record needs new observations if the
  // supervisor's receipt has rotated. Never open an event on a sample alone.
  const prior = book?.entries.find((entry) => entry.event === event);
  // The post and account still identify the same refill after a deadline edit.
  // Keep the original authorization, including after a refill inside the push
  // has forced the totals to be withheld. An edited receipt cannot restore them.
  const old = prior?.summary;
  if (
    prior &&
    old &&
    old.reportedAt !== null &&
    old.announcedAt === announcedAt &&
    old.deadline !== deadline
  ) {
    // The original receipt may predate its ordered endpoint. Keep evidence
    // through that report's clock, including any conflicting passive sample.
    const observations = reportObservations(tick, Math.min(at, old.asOf), prior.observations);
    // A correction alone never advances the clock. Only an independently
    // confirmed account renewal can close this earlier measurement.
    const confirmed = refill !== null && old.firstRefillAt === null && at >= old.asOf;
    const original = receipt?.deadline === old.deadline ? receipt : null;
    if (!observations.length && !confirmed && !original) return book;
    return reconcileResetReport(
      book,
      {
        account,
        event,
        announcedAt,
        deadline: old.deadline,
        firstRefillAt: confirmed ? refill : old.firstRefillAt,
        observations,
        observedAt: confirmed ? at : old.asOf,
        state: confirmed ? "confirmed" : old.state,
      },
      original,
      now
    );
  }
  const same = prior?.summary.announcedAt === announcedAt && prior.summary.deadline === deadline;
  if (!evidence && state === "inconclusive" && !tick.replacing && !same) return book;

  const observedAt = state === "missed" ? deadline + ttl : at;
  const observations = reportObservations(tick, observedAt, same ? prior?.observations : []);
  return reconcileResetReport(
    book,
    {
      account,
      event,
      announcedAt,
      deadline,
      firstRefillAt: refill,
      observations,
      observedAt,
      state,
    },
    evidence,
    now
  );
}

/** The file bound applies to the complete encoding. Evict only whole, older summaries. */
export function trimResetBook(book: ResetReports, limit: number): ResetReports {
  const encoder = new TextEncoder();
  const size = (value: unknown) => encoder.encode(JSON.stringify(value)).byteLength;
  let remaining = limit - size({ account: book.account, entries: [] });
  if (!Number.isSafeInteger(remaining) || remaining < 0)
    throw new Error("Unrepresentable reset report");
  let retained = 0;
  for (const entry of book.entries) {
    const added = size(entry) + (retained ? 1 : 0);
    if (added > remaining) {
      if (!retained) throw new Error("Unrepresentable reset report");
      return { account: book.account, entries: book.entries.slice(0, retained) };
    }
    remaining -= added;
    retained++;
  }
  return book;
}

interface ReportReader {
  now(): number;
  binding(): Promise<string | null>;
  book(): Promise<ResetReports | null>;
}

export interface ReportIO extends ReportReader {
  limit: number;
  current(): Promise<EpisodeTick | null>;
  receipt(): Promise<ReturnType<typeof parseSupervisorReceipt> | null>;
  save(book: ResetReports): Promise<void>;
}

/** A receipt that arrives after the next announcement can only amend a record
 * with independently observed local evidence. Never let it become the current notice. */
function lateReceipt(
  book: ResetReports | null,
  current: EpisodeTick,
  receipt: ReturnType<typeof parseSupervisorReceipt> | null,
  now: number
) {
  if (
    !book ||
    !receipt ||
    book.account !== current.account ||
    receipt.account !== book.account ||
    receipt.event === current.event ||
    receipt.reportedAt > now
  )
    return book;
  const prior = book.entries.find((e) => e.event === receipt.event)?.summary;
  if (
    !prior ||
    prior.announcedAt !== receipt.announcedAt ||
    prior.deadline !== receipt.deadline ||
    prior.asOf > now
  )
    return book;
  const revised = reconcileResetReport(
    book,
    {
      account: current.account,
      event: receipt.event,
      announcedAt: prior.announcedAt,
      deadline: prior.deadline,
      state: prior.state,
      observedAt: prior.asOf,
      firstRefillAt: prior.firstRefillAt,
    },
    receipt,
    now
  );
  return isDeepStrictEqual(revised, book) ? book : revised;
}

/** Called after the local assessment. A journal for another identity must not
 * be used to read that user's evidence, even when the previous decision was final. */
export async function reconcileSavedReset(io: ReportIO) {
  const observation = await io.current();
  if (!observation || (await io.binding()) !== observation.account) return;
  const [book, receipt] = await Promise.all([io.book(), io.receipt()]);
  if ((await io.binding()) !== observation.account) return;
  const now = io.now();
  const amended = lateReceipt(book, observation, receipt, now);
  const next = summarizeReset(amended, observation, receipt, now);
  if (next && next !== book) await io.save(trimResetBook(next, io.limit));
}

/** Only expose the latest aggregate. The file is scoped to the signed-in account. */
export async function readSavedReset(io: ReportReader) {
  const owner = await io.binding();
  if (!owner) return null;
  const book = await io.book();
  if (!book || book.account !== owner || (await io.binding()) !== owner) return null;
  const latest = book.entries[0]?.summary;
  const now = io.now();
  return latest && Number.isSafeInteger(now) && latest.asOf <= now ? latest : null;
}
