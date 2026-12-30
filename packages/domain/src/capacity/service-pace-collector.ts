/** Reuse the notice job's weekly query. Its due time governs only that query.
 * Each tick compares the other current observations, even on a quiet Claude week. */
import { NOTICES_INCOMPLETE_EXIT, type NoticeOutbox } from "./notice-outbox";
import {
  databaseReadDue,
  decideNotices,
  newestLevels,
  type ClaudeTick,
  type NoticeInput,
} from "./plan-notices";
import type { PaceTick, checkStoredPace } from "./service-pace-tick";

type Claude = Omit<NonNullable<PaceTick["claude"]>, "readings">;
type StoredSources = Omit<PaceTick, "now" | "claude"> & { readonly claude: Claude | null };
type Weekly = { readonly owner: string | null; readonly input: NoticeInput };

interface Collector {
  readonly now: number;
  readonly recent: readonly ClaudeTick[] | null;
  readonly outbox: Pick<
    NoticeOutbox,
    "databaseReadAt" | "record" | "noteDatabaseRead" | "noteLevels"
  >;
  readonly readWeekly: () => Promise<Weekly>;
  /** Recheck the owner after reading history, including on a deferred read. */
  readonly readPace: () => Promise<StoredSources>;
  readonly compare: (tick: PaceTick) => ReturnType<typeof checkStoredPace>;
}

function fileNotices({ now, outbox }: Collector, input: NoticeInput) {
  const decision = decideNotices(input);
  outbox.record(decision, now);
  if (input.readings !== null) {
    outbox.noteDatabaseRead(now);
    const levels = newestLevels(input.readings, now);
    if (levels !== null) outbox.noteLevels(levels);
  }
  return decision.incomplete;
}

function boundReadings(weekly: Weekly | null, claude: Claude | null): PaceTick["claude"] {
  if (!claude?.owner) return null;
  if (!weekly) return { ...claude, readings: "not-due" };
  if (weekly.owner !== claude.owner) return null;
  return { ...claude, readings: weekly.input.readings };
}

function trustedInput(weekly: Weekly, claude: Claude | null): NoticeInput {
  const { owner, input } = weekly;
  if (owner && owner === claude?.owner) return input;
  // Only the sampler's own health survives a change in identity.
  return { ...input, readings: null, fableShare: null, falls: null, grants: null };
}

function unavailable(): ReturnType<typeof checkStoredPace> {
  return { state: "unavailable", uncovered: ["claude", "codex", "antigravity", "grok"] };
}

function compare(job: Collector, sources: StoredSources | null, weekly: Weekly | null) {
  if (!sources) return unavailable();
  const { claude, ...other } = sources;
  try {
    return job.compare({ ...other, now: job.now, claude: boundReadings(weekly, claude) });
  } catch {
    // intentional-swallow: a private comparison error must not suppress an independent notice.
    return unavailable();
  }
}

async function weeklyWhenDue(job: Collector): Promise<Weekly> {
  try {
    return await job.readWeekly();
  } catch {
    // intentional-swallow: report the failed read without exposing its cause.
    // Local ticks still prove a stopped sampler. No balance or owner is known.
    return {
      owner: null,
      input: {
        now: job.now,
        timeZone: "UTC",
        ticks: job.recent?.filter((tick) => tick.at <= job.now) ?? null,
        readings: null,
        fableShare: null,
        falls: null,
        grants: null,
      },
    };
  }
}

export async function collectNoticeAndPace(job: Collector) {
  const { now, recent, outbox } = job;
  const due = databaseReadDue(recent, outbox.databaseReadAt(), now);
  const weekly = due ? await weeklyWhenDue(job) : null;
  const sources = await job.readPace().catch(() => {
    // intentional-swallow: the reader can contain account details. Report the gap instead.
    return null;
  });
  const incomplete =
    weekly !== null && fileNotices(job, trustedInput(weekly, sources?.claude ?? null));
  const comparison = compare(job, sources, weekly);
  const failed = comparison.state === "unavailable" || comparison.state === "conflict";
  return { exit: incomplete || failed ? NOTICES_INCOMPLETE_EXIT : 0, comparison };
}
