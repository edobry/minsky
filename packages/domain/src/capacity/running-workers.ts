/**
 * The Claude work already running on this machine, shown beside a recommendation (mt#5588).
 * Pure: no file, clock or network access.
 *
 * It informs only. Nothing here changes a decision, a ranking, a confidence or a balance.
 *
 * - **Everyone counts.** The caller's own chat and workers are included: they draw on the same
 *   allowance as the rest.
 * - **The shared draw needs no attribution.** It is the pace the recommendation already read from
 *   the provider's meter, times the stated duration, so it covers whatever draws on the allowance.
 * - **Nothing private leaves.** Models are named from a closed list and everything else is a
 *   number. No id, path, agent type or transcript text is returned.
 */
import { SCOPED_MODEL_KEYS } from "./claude-source";
import type { DemandBound, RankedOption, WindowFit } from "./recommendation";
import { dedupeMessages, weighMessage, type SourceUsage } from "./transcript-usage";
import type { RecentTranscriptsRead } from "./transcript-usage-files";

/** Covers the longest single command a worker may run, which is 10 minutes. */
export const RUNNING_WINDOW_MS = 15 * 60_000;
export const TRANSCRIPT_READ_LIMIT_MS = 3_000;

export interface ModelUse {
  /** The model used last: a name the recommendation ranks, or `other`. */
  readonly model: string;
  readonly count: number;
  /** Weighted tokens used so far; null when part of the use has no listed price. */
  readonly weightedTokens: number | null;
}

export type RunningWork =
  | {
      readonly status: "known";
      readonly workers: number;
      readonly mainChats: number;
      readonly workersByModel: readonly ModelUse[];
      readonly mainChatsByModel: readonly ModelUse[];
    }
  | { readonly status: "unknown"; readonly reason: "unreadable" | "time-limit" };

function modelOf(source: SourceUsage): string {
  const name = source.usages.at(-1)?.model ?? source.metaModel ?? "";
  return SCOPED_MODEL_KEYS.find((key) => name.includes(key)) ?? "other";
}

/** A file cut off partway was still being written, whatever its last whole line says. */
const stillRunning = (s: SourceUsage): boolean => !s.metaFinished && (s.cutOff || !s.turnEnded);

/** `read` holds only transcripts written to within `RUNNING_WINDOW_MS`. */
export function summarizeRunningWork(read: RecentTranscriptsRead): RunningWork {
  if (read.kind === "unknown") return { status: "unknown", reason: read.reason };
  const { sources } = read;
  const used = sources.map((): number | null => 0);
  for (const message of dedupeMessages(sources)) {
    const weight = weighMessage(message);
    const sum = used[message.owner] ?? null;
    used[message.owner] = weight === null || sum === null ? null : sum + weight;
  }
  const byModel = (kind: SourceUsage["kind"]): ModelUse[] => {
    const groups = new Map<string, ModelUse>();
    sources.forEach((source, index) => {
      if (source.kind !== kind || (kind === "worker" && !stillRunning(source))) return;
      const model = modelOf(source);
      const seen = groups.get(model) ?? { model, count: 0, weightedTokens: 0 };
      const mine = used[index] ?? null;
      groups.set(model, {
        model,
        count: seen.count + 1,
        weightedTokens:
          seen.weightedTokens === null || mine === null ? null : seen.weightedTokens + mine,
      });
    });
    return [...groups.values()]
      .map((g) => ({
        ...g,
        weightedTokens: g.weightedTokens === null ? null : Math.round(g.weightedTokens),
      }))
      .sort(
        (a, b) =>
          (b.weightedTokens ?? 0) - (a.weightedTokens ?? 0) || a.model.localeCompare(b.model)
      );
  };
  const workersByModel = byModel("worker");
  const mainChatsByModel = byModel("main");
  const total = (groups: readonly ModelUse[]) => groups.reduce((n, g) => n + g.count, 0);
  return {
    status: "known",
    workers: total(workersByModel),
    mainChats: total(mainChatsByModel),
    workersByModel,
    mainChatsByModel,
  };
}

interface Workload {
  readonly durationMinutes: number | null;
  readonly bound: DemandBound;
}

/** What everything running would draw from one allowance while the proposed job runs. */
export interface SharedDraw {
  readonly allowance: { readonly scope: string; readonly durationMinutes: number };
  readonly recentPerHour: number | null;
  /** Null when the recent pace or the job's duration is not known. */
  readonly drawPercent: number | null;
  readonly statedDemandPercent: number | null;
  readonly headroomPercent: number | null;
  /** Set when the allowance renews before the job ends; the draw stops there. */
  readonly renewsAfterMinutes?: number;
  /** Set with it: the stated demand that falls before the renewal, assuming even use. */
  readonly statedBeforeRenewalPercent?: number;
}

function sharedDrawOf(w: WindowFit, { durationMinutes, bound }: Workload): SharedDraw {
  const { recentPerHour } = w.pace;
  const renewsIn = w.remainingMs === null ? null : w.remainingMs / 60_000;
  const renewsFirst =
    renewsIn !== null && renewsIn > 0 && durationMinutes !== null && renewsIn < durationMinutes;
  const drawMinutes = renewsFirst ? renewsIn : durationMinutes;
  const stated = w.demandPercent?.[bound] ?? null;
  return {
    allowance: { scope: w.allowance.scope, durationMinutes: w.allowance.durationMinutes },
    recentPerHour,
    drawPercent:
      recentPerHour === null || drawMinutes === null ? null : recentPerHour * (drawMinutes / 60),
    statedDemandPercent: stated,
    headroomPercent: w.headroomPercent,
    ...(renewsFirst ? { renewsAfterMinutes: renewsIn } : {}),
    ...(renewsFirst && stated !== null
      ? { statedBeforeRenewalPercent: stated * (renewsIn / durationMinutes) }
      : {}),
  };
}

const show = (n: number): string => String(Math.round(n * 10) / 10);
const plural = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? "" : "s"}`;

const beforeRenewal = (minutes: number): string =>
  minutes < 1 ? "in less than a minute" : `in the ${plural(Number(show(minutes)), "minute")}`;

function whoIsRunning(work: RunningWork): string {
  if (work.status === "known") {
    const workers = plural(work.workers, "Claude worker");
    const chats = plural(work.mainChats, "main chat");
    return `${workers} and ${chats} are active on this machine, yours included`;
  }
  const why =
    work.reason === "time-limit"
      ? `took longer than ${TRANSCRIPT_READ_LIMIT_MS / 1_000} seconds to read`
      : "could not be read";
  return `Running work unknown: the local transcripts ${why}`;
}

function whatItDraws(draws: readonly SharedDraw[], durationMinutes: number | null): string {
  const paced = draws.flatMap(({ recentPerHour, headroomPercent, ...d }) =>
    recentPerHour === null || headroomPercent === null
      ? []
      : [{ ...d, recentPerHour, headroomPercent }]
  );
  // The allowance that would have the fewest points left once this job has run too.
  const left = (d: (typeof paced)[number]) =>
    d.headroomPercent -
    (d.drawPercent ?? 0) -
    (d.statedBeforeRenewalPercent ?? d.statedDemandPercent ?? 0);
  const tightest = paced.sort((a, b) => left(a) - left(b))[0];
  if (tightest === undefined) return "recent pace unknown";
  const { allowance, recentPerHour, drawPercent, statedDemandPercent, headroomPercent } = tightest;
  const name = `the ${allowance.scope} ${allowance.durationMinutes}-minute allowance`;
  if (drawPercent === null || durationMinutes === null) {
    return `use of ${name} is growing ${show(recentPerHour)} points an hour`;
  }
  const { renewsAfterMinutes, statedBeforeRenewalPercent } = tightest;
  const span =
    renewsAfterMinutes === undefined
      ? `in ${plural(durationMinutes, "minute")}`
      : `${beforeRenewal(renewsAfterMinutes)} before it renews`;
  let job = "";
  if (statedBeforeRenewalPercent !== undefined && statedDemandPercent !== null) {
    job =
      `, beside ${show(statedBeforeRenewalPercent)} of the ${show(statedDemandPercent)} stated ` +
      "for this job, the part before it renews";
  } else if (statedDemandPercent !== null) {
    job = `, beside ${show(statedDemandPercent)} stated for this job`;
  }
  return (
    `at the recent pace all use together would draw ${show(drawPercent)} points of ${name} ` +
    `${span}${job}, with ${show(headroomPercent)} left`
  );
}

/**
 * The sentence about running work and the numbers behind it. `options` are Claude options in rank
 * order; the sentence is about the first, and each allowance is listed once.
 */
export function runningWorkView(
  work: RunningWork,
  options: readonly Pick<RankedOption, "windows">[],
  workload: Workload
) {
  const drawsOf = (windows: readonly WindowFit[]) => windows.map((w) => sharedDrawOf(w, workload));
  const byAllowance = new Map(
    drawsOf(options.flatMap((o) => o.windows)).map((d) => [
      `${d.allowance.scope}/${d.allowance.durationMinutes}`,
      d,
    ])
  );
  const draws = whatItDraws(drawsOf(options[0]?.windows ?? []), workload.durationMinutes);
  return {
    summary: `${whoIsRunning(work)}; ${draws}.`,
    ...work,
    sharedDraw: [...byAllowance.values()],
  };
}
