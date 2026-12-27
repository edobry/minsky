/**
 * Result files of a missed-faults replay, and the scoring over them.
 *
 * A replay (`scripts/replay-missed-faults.ts`) reviews merged changes again and writes one
 * file per review. The score says how many faults of `eval/corpus/missed-faults-v1.jsonl`
 * those reviews report. It needs no model: a fault counts as found by where a finding
 * points, at two widths, never by what the finding says.
 *
 * Only a finished review is scored. A change that was left out, a failed call and a review
 * that never ran are listed apart and are in no denominator.
 *
 * No file I/O: a run is read through `ReplayStore`.
 */

import { z } from "zod";
import { CLAUDE_EFFORTS } from "./claude-effort";
import { REVIEWER_PROVIDERS } from "./config";
import { normalizeContentPath } from "./github-client";
import type { MissedFaultRow, MissedFaultVerdict } from "./missed-faults-corpus";
import { ConcludeReviewArgsSchema, SubmitFindingArgsSchema } from "./output-tools";
import type { SubmitFindingArgs } from "./output-tools";

/**
 * Files a replayed review never sees, as patterns that git and `Bun.Glob` read alike: lock
 * files, test snapshots and the schema snapshots of the migration tool.
 */
export const LEFT_OUT_FILES = [
  "**/*.lock",
  "**/bun.lockb",
  "**/package-lock.json",
  "**/pnpm-lock.yaml",
  "**/*_snapshot.json",
  "**/*.snap",
  "**/__snapshots__/**",
];

const leftOutGlobs = LEFT_OUT_FILES.map((pattern) => new Bun.Glob(pattern));

export function isLeftOutFile(path: string): boolean {
  return leftOutGlobs.some((glob) => glob.match(normalizeContentPath(path)));
}

// ---------------------------------------------------------------------------
// Files of one run
// ---------------------------------------------------------------------------

/** Raise it when the shape changes: a reader refuses a version it does not know. */
export const REPLAY_RESULT_VERSION = 1;
export const RUN_FILE = "run.json";

const version = z.literal(REPLAY_RESULT_VERSION);

const runInfoSchema = z.strictObject({
  version,
  label: z.string().min(1),
  provider: z.enum(REVIEWER_PROVIDERS),
  model: z.string().min(1),
  effort: z.enum(CLAUDE_EFFORTS),
  /** SHA-256 of the corpus file. */
  corpusHash: z.string().min(1),
  /** SHA-256 over what every review shares outside its prompts: output schema, file tools. */
  settingsHash: z.string().min(1),
  startedAt: z.iso.datetime(),
});

/** What makes one configuration. Two starts under one label must agree on all of it. */
export type ReplayRunInfo = z.infer<typeof runInfoSchema>;

const reviewKey = {
  version,
  prNumber: z.number().int().positive(),
  mergeCommit: z.string().min(1),
  at: z.iso.datetime(),
};

const reviewResultSchema = z.discriminatedUnion("status", [
  z.strictObject({
    ...reviewKey,
    status: z.literal("reviewed"),
    /** SHA-256 over the prompts of all parts: another split or prompt text gives another one. */
    inputHash: z.string().min(1),
    /** Model calls the change was split into; 1 for a single pass. */
    parts: z.number().int().positive(),
    durationMs: z.number().nonnegative(),
    promptTokens: z.number().nullable(),
    completionTokens: z.number().nullable(),
    /** Every finding as the model gave it, of any severity. */
    findings: z.array(SubmitFindingArgsSchema),
    /** One per part. */
    conclusions: z.array(ConcludeReviewArgsSchema),
  }),
  z.strictObject({ ...reviewKey, status: z.literal("failed"), reason: z.string() }),
  z.strictObject({ ...reviewKey, status: z.literal("left-out"), reason: z.string() }),
]);

export type ReviewResult = z.infer<typeof reviewResultSchema>;

/** The folder of one run. */
export interface ReplayStore {
  /** The file's text, or null when there is no such file. */
  read(name: string): string | null;
  /** Replaces the file whole, so that a stopped process leaves no half-written one. */
  write(name: string, text: string): void;
  list(): string[];
}

const REVIEW_FILE = /^pr-\d+-[0-9a-f]+\.json$/;

export function reviewFileName(target: { prNumber: number; mergeCommit: string }): string {
  return `pr-${target.prNumber}-${target.mergeCommit.slice(0, 12)}.json`;
}

function parseFile<T>(schema: z.ZodType<T>, name: string, text: string): T {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (err: unknown) {
    throw new Error(`${name}: not valid JSON`, { cause: err });
  }
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  const problems = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
  throw new Error(`${name}: ${problems}`);
}

export function readRunInfo(store: ReplayStore): ReplayRunInfo | null {
  const text = store.read(RUN_FILE);
  return text === null ? null : parseFile(runInfoSchema, RUN_FILE, text);
}

export function readReviewResult(store: ReplayStore, name: string): ReviewResult | null {
  const text = store.read(name);
  return text === null ? null : parseFile(reviewResultSchema, name, text);
}

export function readReviewResults(store: ReplayStore): ReviewResult[] {
  return store
    .list()
    .filter((name) => REVIEW_FILE.test(name))
    .sort()
    .map((name) => readReviewResult(store, name))
    .filter((result) => result !== null);
}

// ---------------------------------------------------------------------------
// Matching
// ---------------------------------------------------------------------------

export const WIDTHS = ["narrow", "wide"] as const;
export type Width = (typeof WIDTHS)[number];

export const NARROW_LINE_DISTANCE = 5;

type FaultLocation = Pick<MissedFaultRow["finding"], "file" | "line" | "lineEnd">;
type FindingLocation = Pick<SubmitFindingArgs, "file" | "lineEnd" | "side"> & { line?: number };

/**
 * How closely a finding points at a known fault: `narrow` implies `wide`; null is another file.
 *
 * Narrow means that at most 5 lines lie from the nearest end of one line range to the nearest
 * end of the other; ranges that overlap are 0 apart. A location without an end is one line,
 * and an end before its start is read the other way round. A finding without a line, or on the
 * old side of the diff (`LEFT`, whose numbers belong to the file before the change), can only
 * match at the wide width.
 */
export function matchWidth(finding: FindingLocation, fault: FaultLocation): Width | null {
  if (normalizeContentPath(finding.file) !== normalizeContentPath(fault.file)) return null;
  if (finding.line === undefined || finding.side === "LEFT") return "wide";
  const [from, to] = lineRange(finding.line, finding.lineEnd);
  const [faultFrom, faultTo] = lineRange(fault.line, fault.lineEnd);
  const distance = Math.max(faultFrom - to, from - faultTo, 0);
  return distance <= NARROW_LINE_DISTANCE ? "narrow" : "wide";
}

function lineRange(line: number, lineEnd: number | null | undefined): [number, number] {
  const end = lineEnd ?? line;
  return [Math.min(line, end), Math.max(line, end)];
}

function matchesAt(width: Width, match: Width | null): boolean {
  return width === "wide" ? match !== null : match === "narrow";
}

// ---------------------------------------------------------------------------
// Scoring
// ---------------------------------------------------------------------------

const BLOCKING = "BLOCKING";

/** Whether a fault was reported: not at all, only as a remark, or as a blocking finding. */
export type Reported = "no" | "not-blocking" | "blocking";

export interface ScoredRow {
  row: MissedFaultRow;
  state: "scored";
  reported: Record<Width, Reported>;
}

export interface UnscoredRow {
  row: MissedFaultRow;
  state: "left-out" | "failed" | "not-run" | "not-reviewable";
  reason: string;
}

export type RowOutcome = ScoredRow | UnscoredRow;

export interface ReplayScore {
  rows: RowOutcome[];
  blockingFindings: number;
  /** Blocking findings that point at no row of their pull request. Not judged. */
  blockingWithoutRow: Record<Width, number>;
}

function reportedAt(width: Width, row: MissedFaultRow, findings: readonly SubmitFindingArgs[]) {
  const matching = findings.filter((f) => matchesAt(width, matchWidth(f, row.finding)));
  if (matching.some((f) => f.severity === BLOCKING)) return "blocking";
  return matching.length > 0 ? "not-blocking" : "no";
}

/**
 * Score a run. A finding of any severity counts as a report of the fault, and one finding can
 * report several rows that lie close together. A row in a left-out file could never be found,
 * so it is not scored.
 */
export function scoreReplay(
  rows: readonly MissedFaultRow[],
  results: readonly ReviewResult[]
): ReplayScore {
  const byReview = new Map(results.map((result) => [reviewFileName(result), result]));

  const outcomes = rows.map((row): RowOutcome => {
    if (isLeftOutFile(row.finding.file)) {
      return { row, state: "not-reviewable", reason: "its file is left out of every review" };
    }
    const result = byReview.get(reviewFileName(row));
    if (result === undefined) return { row, state: "not-run", reason: "not run yet" };
    if (result.status !== "reviewed") return { row, state: result.status, reason: result.reason };
    return {
      row,
      state: "scored",
      reported: {
        narrow: reportedAt("narrow", row, result.findings),
        wide: reportedAt("wide", row, result.findings),
      },
    };
  });

  let blockingFindings = 0;
  const blockingWithoutRow = { narrow: 0, wide: 0 };
  for (const result of results) {
    if (result.status !== "reviewed") continue;
    const ofReview = rows.filter((row) => reviewFileName(row) === reviewFileName(result));
    for (const finding of result.findings) {
      if (finding.severity !== BLOCKING) continue;
      blockingFindings++;
      const matches = ofReview.map((row) => matchWidth(finding, row.finding));
      for (const width of WIDTHS) {
        if (!matches.some((match) => matchesAt(width, match))) blockingWithoutRow[width]++;
      }
    }
  }
  return { rows: outcomes, blockingFindings, blockingWithoutRow };
}

export interface Tally {
  found: number;
  /** Of `found`, those a blocking finding reports. */
  foundAsBlocking: number;
  /** Rows whose pull request was reviewed: the denominator. */
  scored: number;
  /** Rows in the corpus, scored or not. */
  inCorpus: number;
}

export function tallyRows(
  outcomes: readonly RowOutcome[],
  width: Width,
  verdict: MissedFaultVerdict
): Tally {
  const ofVerdict = outcomes.filter((o) => o.row.check.verdict === verdict);
  const scored = ofVerdict.filter((o) => o.state === "scored");
  return {
    found: scored.filter((o) => o.reported[width] !== "no").length,
    foundAsBlocking: scored.filter((o) => o.reported[width] === "blocking").length,
    scored: scored.length,
    inCorpus: ofVerdict.length,
  };
}

// ---------------------------------------------------------------------------
// Comparing two runs
// ---------------------------------------------------------------------------

export interface ReplayComparison {
  /** Rows both runs scored: the only ones compared. */
  compared: { row: MissedFaultRow; first: ScoredRow; second: ScoredRow }[];
  notCompared: { row: MissedFaultRow; first: RowOutcome["state"]; second: RowOutcome["state"] }[];
}

/** Pair two scores made from the same corpus rows. */
export function compareReplays(first: ReplayScore, second: ReplayScore): ReplayComparison {
  const secondById = new Map(second.rows.map((outcome) => [outcome.row.id, outcome]));
  const comparison: ReplayComparison = { compared: [], notCompared: [] };
  for (const a of first.rows) {
    const b = secondById.get(a.row.id);
    if (b === undefined) throw new Error(`row ${a.row.id} is missing from the second score`);
    if (a.state === "scored" && b.state === "scored") {
      comparison.compared.push({ row: a.row, first: a, second: b });
    } else {
      comparison.notCompared.push({ row: a.row, first: a.state, second: b.state });
    }
  }
  return comparison;
}

/** Rows that one run reports at this width and the other does not. */
export function foundByOneOnly(comparison: ReplayComparison, width: Width) {
  const found = (outcome: ScoredRow) => outcome.reported[width] !== "no";
  const pick = (a: "first" | "second", b: "first" | "second") =>
    comparison.compared.filter((c) => found(c[a]) && !found(c[b])).map((c) => c.row);
  return { onlyFirst: pick("first", "second"), onlySecond: pick("second", "first") };
}

/** What sets two runs apart, besides what their reviews found. */
export function runDifferences(
  first: { info: ReplayRunInfo; results: readonly ReviewResult[] },
  second: { info: ReplayRunInfo; results: readonly ReviewResult[] }
): string[] {
  const differences: string[] = (["provider", "model", "effort"] as const).filter(
    (field) => first.info[field] !== second.info[field]
  );
  if (first.info.settingsHash !== second.info.settingsHash) {
    differences.push("output schema or file tools");
  }
  const secondByName = new Map(second.results.map((result) => [reviewFileName(result), result]));
  let both = 0;
  let otherInput = 0;
  for (const a of first.results) {
    const b = secondByName.get(reviewFileName(a));
    if (a.status !== "reviewed" || b?.status !== "reviewed") continue;
    both++;
    if (a.inputHash !== b.inputHash) otherInput++;
  }
  if (otherInput > 0) differences.push(`prompts of ${otherInput} of ${both} reviews`);
  return differences;
}

// ---------------------------------------------------------------------------
// Text
// ---------------------------------------------------------------------------

const WIDTH_TITLES: Record<Width, string> = {
  narrow: `Narrow (same file, within ${NARROW_LINE_DISTANCE} lines)`,
  wide: "Wide (same file)",
};

const MATCH_NOTE =
  "A location match can concern a different issue. A finding elsewhere can describe the same " +
  "issue. Neither width sets a lower or upper bound on actual detection.";

const VERDICT_TITLES: Record<MissedFaultVerdict, string> = {
  "REAL-SERIOUS": "serious faults",
  "REAL-MINOR": "minor faults",
  FALSE: "false claims",
  UNDECIDED: "undecided claims",
  "PRE-EXISTING": "older faults",
};

const REPORTED_VERDICTS = Object.keys(VERDICT_TITLES) as MissedFaultVerdict[];
const SPLIT_VERDICTS: MissedFaultVerdict[] = ["REAL-SERIOUS", "REAL-MINOR", "FALSE"];

function tallyText(verdict: MissedFaultVerdict, tally: Tally): string {
  const missing = tally.inCorpus - tally.scored;
  const note = missing > 0 ? `, ${missing} of ${tally.inCorpus} not scored` : "";
  return (
    `Location matches for ${VERDICT_TITLES[verdict]}: ${tally.found} of ${tally.scored}` +
    ` (${tally.foundAsBlocking} as blocking${note})`
  );
}

export function formatScore(score: ReplayScore): string {
  const lines = [MATCH_NOTE];
  const models = [...new Set(score.rows.map((o) => o.row.firstReviewModel))].sort();

  for (const width of WIDTHS) {
    lines.push(`${WIDTH_TITLES[width]}:`);
    for (const verdict of REPORTED_VERDICTS) {
      lines.push(`  ${tallyText(verdict, tallyRows(score.rows, width, verdict))}`);
    }
    for (const model of models) {
      lines.push(`  first review by ${model}:`);
      const ofModel = score.rows.filter((o) => o.row.firstReviewModel === model);
      for (const verdict of SPLIT_VERDICTS) {
        lines.push(`    ${tallyText(verdict, tallyRows(ofModel, width, verdict))}`);
      }
    }
    lines.push(
      `  blocking findings that match no row (not judged): ` +
        `${score.blockingWithoutRow[width]} of ${score.blockingFindings}`
    );
  }

  const unscored = score.rows.filter((o) => o.state !== "scored");
  if (unscored.length > 0) {
    lines.push(`Rows not scored (${unscored.length}), in no figure above:`);
    for (const { row, state, reason } of unscored) {
      lines.push(`  #${row.prNumber} ${row.id} (${row.check.verdict}): ${state}, ${reason}`);
    }
  }
  return lines.join("\n");
}

export function formatComparison(
  comparison: ReplayComparison,
  names: { first: string; second: string }
): string {
  const lines = [MATCH_NOTE, `Rows scored in both runs: ${comparison.compared.length}`];
  const describe = (row: MissedFaultRow) =>
    `    ${row.id} (${row.check.verdict}) ${row.finding.file}:${row.finding.line}`;

  for (const width of WIDTHS) {
    lines.push(`${WIDTH_TITLES[width]}:`);
    for (const verdict of REPORTED_VERDICTS) {
      const count = (side: "first" | "second") =>
        tallyRows(
          comparison.compared.map((c) => c[side]),
          width,
          verdict
        );
      const first = count("first");
      lines.push(
        `  Location matches for ${VERDICT_TITLES[verdict]}: ${names.first} ${first.found}, ` +
          `${names.second} ${count("second").found}, of ${first.scored}`
      );
    }
    const { onlyFirst, onlySecond } = foundByOneOnly(comparison, width);
    lines.push(`  only ${names.first} (${onlyFirst.length}):`, ...onlyFirst.map(describe));
    lines.push(`  only ${names.second} (${onlySecond.length}):`, ...onlySecond.map(describe));
  }

  if (comparison.notCompared.length > 0) {
    lines.push(`Rows not compared (${comparison.notCompared.length}):`);
    for (const { row, first, second } of comparison.notCompared) {
      lines.push(`  ${row.id}: ${names.first} ${first}, ${names.second} ${second}`);
    }
  }
  return lines.join("\n");
}
