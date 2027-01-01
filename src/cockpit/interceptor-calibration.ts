import type {
  CalibrationGap,
  CalibrationLogJoin,
  InterceptorAggregatesSnapshot,
} from "@minsky/domain/guard-events/aggregates";
import {
  calibrationLogPath,
  calibrationReviewStorePath,
  WATERMARK_STORE_FILENAME,
} from "@minsky/shared/calibration-review-store-paths";
import {
  computeReviewDueLogs,
  guardNameForCalibrationLog,
  runSweep,
  type CalibrationLogEntry,
  type CalibrationLogResult,
  type LogWatermark,
  type WatermarkStore,
} from "../domain/calibration/calibration-sweep";

type ReadText = (path: string) => Promise<string>;
type LogFailure = Exclude<CalibrationGap["reason"], "review">;

interface CalibrationSections {
  byGuard: Map<string, CalibrationLogJoin[]>;
  reviewDue: InterceptorAggregatesSnapshot["calibrationReviewDue"];
  reviewAvailable: boolean;
  unavailable: CalibrationGap[];
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

function isWatermark(value: unknown): value is LogWatermark {
  if (typeof value !== "object" || value === null) return false;
  const mark = value as Partial<LogWatermark>;
  return (
    typeof mark.lastReviewedCount === "number" &&
    Number.isSafeInteger(mark.lastReviewedCount) &&
    mark.lastReviewedCount >= 0 &&
    typeof mark.lastReviewedAt === "string" &&
    /^\d{4}-\d{2}-\d{2}T/.test(mark.lastReviewedAt) &&
    Number.isFinite(Date.parse(mark.lastReviewedAt)) &&
    (mark.openAskId === undefined || typeof mark.openAskId === "string")
  );
}

/** A missing store is normal before the first review. A damaged store is not
 * evidence that all records are new. Keep intact positions from other logs. */
async function readWatermarks(repoRoot: string, entries: CalibrationLogEntry[], read: ReadText) {
  const marks: WatermarkStore = {};
  const invalid = new Set<string>();
  let parsed: unknown;
  try {
    parsed = JSON.parse(await read(calibrationReviewStorePath(WATERMARK_STORE_FILENAME, repoRoot)));
  } catch (error) {
    // intentional-swallow: a read or parse failure makes review counts unavailable below.
    if (isMissing(error)) return { marks, invalid };
    parsed = null;
  }
  for (const { path } of entries) {
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      invalid.add(path);
    } else if (Object.hasOwn(parsed, path)) {
      const mark = (parsed as Record<string, unknown>)[path];
      if (isWatermark(mark)) marks[path] = mark;
      else invalid.add(path);
    }
  }
  return { marks, invalid };
}

function logJoin(
  result: CalibrationLogResult,
  mark: LogWatermark | undefined,
  failure: CalibrationGap["reason"] | undefined,
  dueReason: string | undefined
): CalibrationLogJoin {
  const logName = result.entry.name;
  const lastReviewedAt = mark?.lastReviewedAt ?? null;
  if (failure) {
    const unknownReview = {
      logName,
      lastReviewedAt,
      firesSinceLastReview: null,
      injectedFiresSinceLastReview: null,
      reviewDue: null,
    };
    return failure === "review"
      ? { ...unknownReview, unavailable: failure, totalFires: result.totalFires }
      : { ...unknownReview, unavailable: failure, totalFires: null };
  }
  // The sweep clamps these differences to zero when the log shrinks. The
  // previous review is no longer a valid starting point for either count.
  if (dueReason === "watermark-stranded") {
    return {
      logName,
      lastReviewedAt,
      totalFires: result.totalFires,
      firesSinceLastReview: null,
      injectedFiresSinceLastReview: null,
      reviewDue: true,
      reviewDueReason: dueReason,
      unavailable: "stranded",
    };
  }
  return {
    logName,
    lastReviewedAt,
    totalFires: result.totalFires,
    firesSinceLastReview: result.firesSinceLastReview,
    injectedFiresSinceLastReview: result.injectedFiresSinceLastReview,
    reviewDue: dueReason !== undefined,
    ...(dueReason ? { reviewDueReason: dueReason } : {}),
  };
}

/** Read-only. The command also coordinates review ownership, which a page view
 * must never acquire. Share its sweep, clock input and logical registry keys. */
export async function readCalibrationSections(
  repoRoot: string,
  entries: CalibrationLogEntry[],
  read: ReadText,
  now: number
): Promise<CalibrationSections> {
  const { marks, invalid } = await readWatermarks(repoRoot, entries, read);
  const failures = new Map<string, LogFailure>();
  const nonEmpty = new Set<string>();
  const results = await runSweep(
    entries,
    async (path) => {
      try {
        const content = await read(calibrationLogPath(repoRoot, path));
        if (content.trim()) nonEmpty.add(path);
        return content;
      } catch (error) {
        // intentional-swallow: report the failed stream without losing healthy neighbors.
        failures.set(path, isMissing(error) ? "missing" : "unreadable");
        return null;
      }
    },
    marks
  );

  // The sweep can turn both an absent file and a file with no parseable
  // records into a never-fired verdict. Only a readable empty log warrants it.
  for (const { entry, totalFires } of results) {
    if (totalFires === 0 && nonEmpty.has(entry.path)) failures.set(entry.path, "invalid");
  }
  const reliable = results.filter(
    ({ entry }) => !failures.has(entry.path) && !invalid.has(entry.path)
  );
  const due = computeReviewDueLogs(reliable, marks, now);
  const dueByName = new Map(due.map((row) => [row.name, row.reason]));
  const unavailable: CalibrationGap[] = [];
  const byGuard = new Map<string, CalibrationLogJoin[]>();
  for (const result of results) {
    const { path, name } = result.entry;
    const failure = failures.get(path) ?? (invalid.has(path) ? "review" : undefined);
    if (failure) unavailable.push({ logName: name, reason: failure });
    const guard = guardNameForCalibrationLog(name);
    const logs = byGuard.get(guard) ?? [];
    logs.push(logJoin(result, marks[path], failure, dueByName.get(name)));
    byGuard.set(guard, logs);
  }

  return {
    byGuard,
    unavailable,
    reviewAvailable: reliable.length > 0 || results.length === 0,
    reviewDue: due.map((row) => ({
      logName: row.name,
      mappedGuardName: guardNameForCalibrationLog(row.name),
      reason: row.reason,
      injectedFiresSinceLastReview:
        row.reason === "watermark-stranded" ? null : row.injectedFiresSinceLastReview,
    })),
  };
}
