#!/usr/bin/env bun
/**
 * What local Claude work costs in points of the weekly allowances (mt#5794), from the stored
 * readings of the signed-in account and this machine's transcripts. Read only.
 *
 * Reads the client's own config (the account id only, kept in memory), the local history
 * database over a read-only connection, the recorded promotions and the transcripts. Egress:
 * stdout and stderr only, carrying counts, times, percentages and listed model ids. The account
 * id also goes to the configured local database, as a query parameter.
 *
 *   bun --no-env-file scripts/report-claude-cost.ts                 last 7 days
 *     --since <ISO>            start of the range, included; overrides --days
 *     --until <ISO>            end of the range, excluded (default and latest: now)
 *     --days <n>               start n days before --until (default: 7)
 *     --boost <ISO>/<ISO>      a temporary boost, used only when no boost is recorded.
 *                              December 2026: 2026-12-21T19:00Z/2027-01-04T00:00Z
 *     --summary                leave out the single windows
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  SETTLED_WINDOWS,
  estimateClaudeCost,
  type Boost,
  type CostEstimate,
  type CostPeriod,
  type CostWindow,
  type Rate,
  type ShareCheck,
} from "../packages/domain/src/capacity/claude-cost";
import type { ClaudeCostScope } from "../packages/domain/src/capacity/claude-cost-figure";
import { UUID_SHAPE } from "../packages/domain/src/capacity/collector";
import { defaultCapacityStateDir, nodeLocalFs } from "../packages/domain/src/capacity/live";
import { createClaudeConfigReader } from "../packages/domain/src/capacity/local-sources";
import { createFilePromotionStore } from "../packages/domain/src/capacity/promotion-store";
import {
  accountBindingFor,
  foldPromotions,
  isolationWindows,
} from "../packages/domain/src/capacity/promotions";
import {
  readWeeklyReadings,
  withRecentHistory,
  type RecentReading,
} from "../packages/domain/src/capacity/recent-history";
import { dedupeMessages, type Range } from "../packages/domain/src/capacity/transcript-usage";
import {
  nodeTranscriptFs,
  readTranscriptUsage,
  type TranscriptRead,
} from "../packages/domain/src/capacity/transcript-usage-files";
import { resolveClaudeJsonPath } from "../packages/domain/src/mcp/claude-code-paths";

const DAY_MS = 86_400_000;
const CONFIG_DEADLINE_MS = 3_000;
const PROVIDER = "anthropic";
const SCOPES: readonly ClaudeCostScope[] = ["all", "model:fable"];
const USAGE =
  "usage: report-claude-cost.ts [--since <ISO>] [--until <ISO>] [--days <n>] " +
  "[--boost <ISO>/<ISO>] [--summary]";

export interface CostReportDeps {
  readonly now: () => number;
  /** The signed-in account's native id, or null. */
  readonly account: () => Promise<string | null>;
  readonly readings: (account: string, range: Range) => Promise<readonly RecentReading[] | null>;
  /** Boosts recorded for the account. */
  readonly boosts: (account: string) => Promise<readonly Boost[]>;
  readonly transcripts: (sinceMs: number) => Promise<TranscriptRead>;
}

/** A stop whose message is safe to print. */
class Stop extends Error {
  constructor(
    message: string,
    readonly code: 1 | 2 = 1
  ) {
    super(message);
  }
}

function instant(value: string): number {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw new Stop(USAGE, 2);
  return ms;
}

function parseBoost(value: string): Boost {
  const [from, to, ...extra] = value.split("/").map(instant);
  if (from === undefined || to === undefined || extra.length > 0 || from >= to) {
    throw new Stop(USAGE, 2);
  }
  return { from, to };
}

function parseOptions(args: readonly string[], now: number) {
  let values;
  try {
    ({ values } = parseArgs({
      args: [...args],
      options: {
        since: { type: "string" },
        until: { type: "string" },
        days: { type: "string", default: "7" },
        boost: { type: "string" },
        summary: { type: "boolean", default: false },
      },
    }));
  } catch {
    // intentional-swallow: the usage line answers every argument error
    throw new Stop(USAGE, 2);
  }
  const days = Number(values.days);
  if (!(days > 0)) throw new Stop(USAGE, 2);
  const untilMs = Math.min(now, values.until === undefined ? now : instant(values.until));
  const sinceMs = values.since === undefined ? untilMs - days * DAY_MS : instant(values.since);
  if (!Number.isFinite(sinceMs) || sinceMs >= untilMs) throw new Stop(USAGE, 2);
  return {
    range: { sinceMs, untilMs },
    boost: values.boost === undefined ? null : parseBoost(values.boost),
    summary: values.summary,
  };
}

/** Recorded boosts win; the flag fills in when there are none. Never guesses past a failure. */
async function chooseBoosts(read: Promise<readonly Boost[]>, flag: Boost | null) {
  let recorded: readonly Boost[] = [];
  let unreadable = false;
  try {
    recorded = await read;
  } catch {
    // intentional-swallow: store errors can carry paths; the report or the stop below says so
    unreadable = true;
    if (flag === null) {
      throw new Stop("the recorded promotions could not be read; pass --boost <from>/<to> instead");
    }
  }
  if (recorded.length > 0) {
    const note = flag && "--boost was ignored because boosts are recorded for this account.";
    return { source: "recorded promotions", boosts: recorded, note };
  }
  if (flag !== null) {
    const note = unreadable ? "The recorded promotions could not be read; --boost was used." : null;
    return { source: "--boost", boosts: [flag], note };
  }
  const note =
    "No boost is recorded and none was given. If one ran in this range, its windows are mixed " +
    "in; pass --boost.";
  return { source: "none", boosts: [], note };
}

const iso = (ms: number) => new Date(ms).toISOString();
const short = (n: number) => Number(n.toPrecision(3));
const percent = (share: number) => `${Math.round(share * 100)}%`;
const shortOrNull = (n: number | null) => (n === null ? null : short(n));

const showRate = (r: Rate | null) =>
  r && { overall: short(r.overall), low: short(r.low), high: short(r.high) };

const showCheck = (c: ShareCheck | null) =>
  c && {
    lowestShare: short(c.min),
    highestShare: short(c.max),
    pointsPerMillionWhereLower: short(c.whereLower),
    pointsPerMillionWhereHigher: short(c.whereHigher),
  };

const showWindow = (w: CostWindow) => ({
  from: iso(w.from),
  to: iso(w.to),
  excluded: w.excluded,
  points: shortOrNull(w.points),
  weightedTokens: Math.round(w.weighted),
  pointsPerMillion: shortOrNull(w.pointsPerMillion),
  cachedShare: shortOrNull(w.cachedShare),
  models: Object.fromEntries(Object.entries(w.models).map(([m, share]) => [m, short(share)])),
});

function evidence({ figure, missingWindows }: CostPeriod): string {
  const have = `${figure.windows} usable windows.`;
  if (missingWindows === 0) return have;
  return figure.kind === "figure"
    ? `${have} ${missingWindows} more are needed before the figure stops being provisional.`
    : `${have} ${missingWindows} more are needed for a figure that is not provisional.`;
}

/** Missing tokens shrink the divisor, so every ratio built on them reads high. */
function unreadableWarning(files: number, lines: number): string | null {
  const parts = [
    ...(files === 0
      ? []
      : [`${files} transcript ${files === 1 ? "file or folder" : "files or folders"}`]),
    ...(lines === 0 ? [] : [`${lines} damaged ${lines === 1 ? "line" : "lines"}`]),
  ];
  if (parts.length === 0) return null;
  return (
    `${parts.join(" and ")} could not be read. Their tokens are missing, so points per token ` +
    "may be too high."
  );
}

function showPeriod(p: CostPeriod, summary: boolean, warning: string | null) {
  const { figure, listPriceCheck: check } = p;
  return {
    start: iso(figure.periodStart),
    end: iso(figure.periodEnd),
    boost: p.boost,
    cost:
      figure.kind === "figure"
        ? {
            pointsPerMillionWeightedTokens: short(figure.pointsPerMillion),
            low: short(figure.low),
            high: short(figure.high),
            provisional: figure.provisional,
            ...(warning === null ? {} : { warning }),
          }
        : null,
    ...(figure.kind === "abstained" ? { noFigureBecause: figure.reason } : {}),
    evidence: evidence(p),
    readings: p.readings,
    onePointRises: p.onePointRises,
    usableWindows: figure.windows,
    excludedWindows: p.excluded,
    unexplainedShare: shortOrNull(p.unexplainedShare),
    flatPointsPerHour: showRate(p.pointsPerHour),
    listPriceCheck: check && {
      cachedTokens: showCheck(check.cachedShare),
      mainModel: check.mainModel,
      mainModelTokens: showCheck(check.mainModelShare),
    },
    ...(summary ? {} : { windows: p.windows.map(showWindow) }),
  };
}

const allowanceName = ({ scope }: CostEstimate) => (scope === "all" ? "shared week" : "Fable week");

function cachedNote(estimate: CostEstimate): string[] {
  const shares = estimate.periods
    .flatMap((p) => p.windows)
    .flatMap((w) => (w.excluded === null && w.cachedShare !== null ? [w.cachedShare] : []));
  if (shares.length === 0) return [];
  return [
    `Cached tokens were ${percent(Math.min(...shares))} to ${percent(Math.max(...shares))} of all ` +
      `tokens in the usable windows of the ${allowanceName(estimate)}. Where that share hardly ` +
      "varies, a wrong weight for cached tokens cannot be seen.",
  ];
}

function notesFor(
  estimates: readonly CostEstimate[],
  boostNote: string | null,
  warning: string | null
) {
  return [
    ...(warning === null ? [] : [warning]),
    "Token weights come from published list prices. That the allowance follows them is assumed.",
    "Use from claude.ai, a phone or another computer moves the same meter and can only push the " +
      "ratio up.",
    "Every transcript on this machine is counted, but only the signed-in account's meter is read, " +
      "and this is not checked. Use by another account or an API key pushes the ratio down. The " +
      "truth is near the low end only if all use on this machine drew on the signed-in account.",
    "Each figure holds for its own period. A boost changes what a point is worth.",
    `Fewer than ${SETTLED_WINDOWS} usable windows are thin evidence. No figure is tested on ` +
      "later windows yet, and points per worker are not estimated.",
    "flatPointsPerHour measures the same windows by the clock. When many chats run steadily, " +
      "tokens and hours rise together, so a similar spread does not show that tokens are the " +
      "wrong measure.",
    ...estimates.flatMap(cachedNote),
    ...(boostNote === null ? [] : [boostNote]),
  ];
}

async function buildReport(args: readonly string[], deps: CostReportDeps): Promise<string> {
  const { range, boost, summary } = parseOptions(args, deps.now());
  const account = await deps.account();
  if (account === null) throw new Stop("no signed-in Claude account was found");
  const { source, boosts, note } = await chooseBoosts(deps.boosts(account), boost);
  const readings = await deps.readings(account, range);
  if (readings === null) {
    throw new Stop("the stored readings are damaged or too many; try a shorter range");
  }
  if (readings.length === 0) {
    throw new Stop("no stored weekly readings for the signed-in account in this range");
  }
  const { sources, unreadableFiles, skippedOldFiles } = await deps.transcripts(range.sinceMs);
  const messages = dedupeMessages(sources);
  // A file's cut-off last line is most often one still being written, so it is not damage.
  const damagedLines = sources.reduce((n, s) => n + s.unreadableLines - (s.cutOff ? 1 : 0), 0);
  const warning = unreadableWarning(unreadableFiles, damagedLines);
  const estimates = SCOPES.map((scope) =>
    estimateClaudeCost({ scope, range, readings, messages, boosts })
  );
  return JSON.stringify(
    {
      range: { since: iso(range.sinceMs), until: iso(range.untilMs) },
      boosts: { source, periods: boosts.map((b) => ({ from: iso(b.from), to: iso(b.to) })) },
      allowances: estimates.map((e) => ({
        allowance: allowanceName(e),
        scope: e.scope,
        readings: e.readings,
        readingsWithoutValue: e.unknownReadings,
        periods: e.periods.map((p) => showPeriod(p, summary, warning)),
      })),
      notes: notesFor(estimates, note, warning),
      scan: { files: sources.length, skippedOldFiles, unreadableFiles },
    },
    null,
    2
  );
}

/** Runs the report over `deps`. `text` is for stdout when `code` is 0, otherwise for stderr. */
export async function runCostReport(
  args: readonly string[],
  deps: CostReportDeps
): Promise<{ code: number; text: string }> {
  try {
    return { code: 0, text: await buildReport(args, deps) };
  } catch (error) {
    if (error instanceof Stop) return { code: error.code, text: error.message };
    // Only the class: a driver or file error can carry a path, an address or an account.
    const name = error instanceof Error ? error.name : "unknown error";
    return { code: 1, text: `cost report failed: ${name}` };
  }
}

async function signedInAccount(): Promise<string | null> {
  const reader = createClaudeConfigReader({
    configPath: resolveClaudeJsonPath(process.env, homedir()),
    fs: nodeLocalFs,
  });
  const { accountUuid } = await reader.read(AbortSignal.timeout(CONFIG_DEADLINE_MS));
  return typeof accountUuid === "string" && UUID_SHAPE.test(accountUuid)
    ? accountUuid.toLowerCase()
    : null;
}

const liveDeps: CostReportDeps = {
  now: () => Date.now(),
  account: signedInAccount,
  readings: (account, range) =>
    withRecentHistory((sql) => readWeeklyReadings(sql, PROVIDER, account, range)),
  async boosts(account) {
    const store = createFilePromotionStore(defaultCapacityStateDir());
    const events = await store.events(accountBindingFor(PROVIDER, account));
    return isolationWindows(foldPromotions(events));
  },
  transcripts: (sinceMs) =>
    readTranscriptUsage(
      nodeTranscriptFs,
      join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "projects"),
      sinceMs
    ),
};

if (import.meta.main) {
  const { code, text } = await runCostReport(process.argv.slice(2), liveDeps);
  if (code === 0) console.log(text);
  else console.error(text);
  process.exitCode = code;
}
