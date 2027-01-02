#!/usr/bin/env bun
/**
 * Paired-evaluation runner (mt#2726 Milestone A, wave 3).
 *
 * Replays an arbitrary list of model/provider configs against the committed
 * ground-truth corpus (`../eval/corpus/ground-truth-v1.jsonl`, see
 * `../src/eval-corpus.ts`) and reports precision/recall/F1/severity-stratified
 * recall/FP-rate/verdict-MCC/pass@k/pass^k for every config **in one run over
 * the identical corpus**, writing a single comparative JSON artifact.
 *
 * Generalizes `measure-calibration.ts`: reuses its `fetchIterationContext`
 * (PR-context reconstruction) and the `IterationContext` shape rather than
 * reimplementing them. Its `runAttempts` is OpenAI-client-specific
 * (`callOpenAIWithClient`); this runner instead calls `providers.ts`'s
 * `callReviewer()` directly (the multi-provider dispatcher) so the same
 * multi-attempt-loop PATTERN generalizes across openai/google/anthropic
 * configs in one pass, per the mt#2726 spec's explicit multi-config
 * requirement.
 *
 * Usage:
 *   bun services/reviewer/scripts/paired-eval-runner.ts --dry-run
 *   bun services/reviewer/scripts/paired-eval-runner.ts \
 *     --model openai:gpt-5 --model openai:gpt-5-mini --sample 8 --attempts 3
 *
 * Flags:
 *   --corpus <path>    Corpus JSONL path. Default: the committed v1 corpus.
 *   --model <p:m[:e]>  Repeatable. "<provider>:<model>" or
 *                      "<provider>:<model>:<effort>", e.g. "openai:gpt-5" or
 *                      "openai:gpt-5:high". Effort is one of low|medium|high
 *                      and is OPTIONAL.
 *                      Default: [openai:gpt-5, openai:gpt-5-mini] — the
 *                      exact mt#2718 comparison this benchmark exists to
 *                      answer (spec Acceptance Test #4).
 *
 *                      Effort is an ARM dimension rather than a run-wide flag
 *                      (mt#4554) so a factorial lands in ONE artifact:
 *                        --model openai:gpt-5:low --model openai:gpt-5:high
 *                      compares effort with everything else held fixed. A
 *                      run-wide flag would put those two in separate runs.
 *
 *                      OMITTING the effort is not a neutral baseline: this
 *                      runner always passes a tools object, so
 *                      providers.ts derives "low" for an unpinned OpenAI arm.
 *                      Both the pinned and the resolved value are written to
 *                      the results artifact; GROUP BY the resolved one.
 *   --sample N         Number of corpus PRs to replay. Default 8.
 *   --attempts K       Attempts per PR per config. Default 1.
 *   --out <path>       Output artifact path. Default: a non-clobbering,
 *                      corpus-version + sample + attempts + timestamp-keyed
 *                      path under ../eval/results/.
 *   --dry-run          Load the corpus, print the PR grouping + sample +
 *                      config summary, and exit — no network calls at all
 *                      (neither GitHub nor the model). Unlike
 *                      measure-calibration.ts's dry-run (which also
 *                      exercises the GitHub fetch to print prompt-size
 *                      diagnostics), this runner's dry-run intentionally
 *                      stops before ANY network call: its job is to
 *                      validate corpus + config wiring, not per-PR context
 *                      fetch — the live path is what exercises
 *                      fetchIterationContext.
 *
 * Live runs require at least one of OPENAI_API_KEY / GOOGLE_AI_API_KEY /
 * ANTHROPIC_API_KEY matching a requested --model provider (gating check
 * below — a missing key for one requested provider SKIPs just that arm; the
 * whole run only skips when NONE of the requested providers are runnable),
 * plus OCTOKIT_AUTH or GITHUB_TOKEN for fetchIterationContext's PR-context
 * reconstruction. Neither is required for --dry-run.
 *
 * Credential resolution is env-first, then falls back to Minsky's own
 * configuration (mt#3547 for OpenAI/GitHub, extended to google/anthropic by
 * mt#4620 — see harness-config-auth.ts and services/reviewer/HARNESS.md's
 * "Config fallback" section). On a developer machine or an agent session,
 * the key or token typically lives in Minsky's config rather than as a raw
 * exported env var; without the fallback this script reports "no key
 * configured" even when e.g. `ai_complete`/`ai_validate` against that same
 * provider would succeed.
 */

import { Octokit } from "@octokit/rest";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { parseCorpusJsonlWithStats, type CorpusRow } from "../src/eval-corpus";
import {
  f1,
  falsePositiveRate,
  passAtK,
  passCaretK,
  precision,
  recall,
  severityStratifiedRecall,
  verdictMcc,
  type FindingVerdict,
} from "../src/eval-metrics";
import { parseFindingsFromBody, type FlatFinding } from "../src/replay-summary";
import {
  callReviewer,
  REASONING_EFFORTS,
  resolveReasoningEffort,
  type ReasoningEffort,
  type ReviewOutput,
} from "../src/providers";
import { REVIEWER_PROVIDERS } from "../src/config";
import { buildCriticConstitution, buildReviewPrompt } from "../src/prompt";
import type { ReviewerConfig } from "../src/config";
import { fetchIterationContext, type IterationContext } from "./measure-calibration";
import {
  resolveGitHubTokenWithConfig,
  resolveProviderApiKeyWithConfig,
} from "./harness-config-auth";

// ---------------------------------------------------------------------------
// Paths + constants
// ---------------------------------------------------------------------------

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_CORPUS_PATH = join(SCRIPT_DIR, "..", "eval", "corpus", "ground-truth-v1.jsonl");
const RESULTS_DIR = join(SCRIPT_DIR, "..", "eval", "results");

const DEFAULT_SAMPLE = 8;
const DEFAULT_ATTEMPTS = 1;

/** Per-call timeout budget for the eval harness — independent of production's
 * REVIEWER_MODEL_TIMEOUT_MS (mt#1086); generous since eval runs are offline. */
const EVAL_MODEL_TIMEOUT_MS = 300_000;

type Provider = ReviewerConfig["provider"];

interface ModelConfigArg {
  provider: Provider;
  model: string;
  /**
   * Reasoning effort to send for this arm (mt#4554). `undefined` means "let
   * `providers.ts` derive it", which is NOT the same as a neutral baseline —
   * see `ARM_EFFORT_NOTE` below.
   */
  reasoningEffort?: ReasoningEffort;
}

/**
 * Why effort is an ARM dimension rather than a run-wide flag (mt#4554).
 *
 * mt#4554's `## Context` names "a `--reasoning-effort` flag". A run-wide flag
 * cannot express the factorial that task's `## Scope` asks for: comparing
 * (gpt-5, low) against (gpt-5, high) requires both in ONE artifact, and a
 * single global setting puts them in two runs whose only difference is also
 * every other thing that changed between them. Making effort part of the arm
 * keeps the comparison paired, which is the whole point of this runner.
 *
 * It is also why the arm LABEL carries the effort: mt#4554's `## Context`
 * requires each arm's actual effort be recorded rather than assumed, and a
 * label that omits it would make two different arms indistinguishable in the
 * results artifact.
 *
 * The deviation from the spec's wording is recorded in mt#4554's
 * `## Implementation` section.
 */
const ARM_EFFORT_NOTE =
  "Effort is per-arm (third segment of --model), not run-wide, so a factorial lands in one artifact.";

/**
 * The allowed efforts and providers are IMPORTED, not re-listed (PR #3366 R1).
 *
 * Both were hand-enumerated here, duplicating unions that live in
 * `providers.ts` and `config.ts`. The drift is not hypothetical: mt#3526
 * proposes widening the effort union with `"minimal"`, and a stale copy here
 * would reject a value the rest of the service accepts — as an argument error
 * that looks like a user typo.
 */
const VALID_REASONING_EFFORTS = REASONING_EFFORTS;

/** The exact gpt-5-vs-gpt-5-mini comparison mt#2718 needs (spec Acceptance
 * Test #4) — the default so a bare `--dry-run` invocation (no --model flags)
 * still prints a meaningful config summary. */
const DEFAULT_MODELS: readonly ModelConfigArg[] = [
  { provider: "openai", model: "gpt-5" },
  { provider: "openai", model: "gpt-5-mini" },
];

// ---------------------------------------------------------------------------
// Argument parsing
// ---------------------------------------------------------------------------

interface ParsedArgs {
  corpusPath: string;
  models: ModelConfigArg[];
  sample: number;
  attempts: number;
  outPath: string | undefined;
  dryRun: boolean;
}

export type ModelSpecResult = { ok: true; value: ModelConfigArg } | { ok: false; error: string };

/**
 * Parse one `--model` value into an arm, returning the outcome rather than
 * exiting.
 *
 * Split out from `parseModelArg` so every branch — including the rejections —
 * is observable without patching `process.exit`. `parseModelArg` keeps the
 * process-exiting behaviour the CLI needs; this holds the decision.
 */
export function splitModelSpec(raw: string): ModelSpecResult {
  const sep = raw.indexOf(":");
  if (sep <= 0 || sep === raw.length - 1) {
    return { ok: false, error: `--model must be "<provider>:<model>[:<effort>]", got "${raw}"` };
  }
  const rawProvider = raw.slice(0, sep);
  if (!REVIEWER_PROVIDERS.includes(rawProvider as Provider)) {
    return {
      ok: false,
      error: `--model provider must be one of ${REVIEWER_PROVIDERS.join("|")}, got "${rawProvider}"`,
    };
  }
  const provider = rawProvider as Provider;

  // Split the remainder on the LAST colon, not the first: a model id may
  // contain dots and dashes but the effort suffix is always the final segment.
  // `openai:gpt-5` (no suffix) and `openai:gpt-5:high` must both parse, so the
  // suffix is only treated as an effort when it IS one — otherwise a typo'd
  // effort would be silently swallowed into the model name, where it surfaces
  // as an opaque 404 from the provider rather than as an argument error.
  const remainder = raw.slice(sep + 1);
  const lastSep = remainder.lastIndexOf(":");
  if (lastSep === -1) {
    return { ok: true, value: { provider, model: remainder } };
  }

  const suffix = remainder.slice(lastSep + 1);
  const modelPart = remainder.slice(0, lastSep);
  if (!VALID_REASONING_EFFORTS.includes(suffix as ReasoningEffort)) {
    return {
      ok: false,
      error:
        `--model effort suffix must be one of ${VALID_REASONING_EFFORTS.join("|")}, got "${suffix}".\n` +
        `       ${ARM_EFFORT_NOTE}\n` +
        `       If "${suffix}" is part of the model id, the id cannot contain a colon.`,
    };
  }
  if (modelPart.length === 0) {
    return { ok: false, error: `--model has an effort suffix but no model id, got "${raw}"` };
  }
  return {
    ok: true,
    value: { provider, model: modelPart, reasoningEffort: suffix as ReasoningEffort },
  };
}

function parseModelArg(raw: string): ModelConfigArg {
  const result = splitModelSpec(raw);
  if (!result.ok) {
    console.error(`ERROR: ${result.error}`);
    process.exit(2);
  }
  return result.value;
}

/**
 * The arm's display key, used as the results artifact's `modelConfig` and in
 * every console line. Carries the effort ONLY when one was pinned, so an
 * unpinned arm's label stays byte-identical to what pre-mt#4554 runs produced
 * and old artifacts remain comparable.
 */
export function armLabel(m: ModelConfigArg): string {
  return m.reasoningEffort === undefined
    ? `${m.provider}:${m.model}`
    : `${m.provider}:${m.model}:${m.reasoningEffort}`;
}

function parseArgs(): ParsedArgs {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  const models: ModelConfigArg[] = [];
  let corpusPath = DEFAULT_CORPUS_PATH;
  let sample = DEFAULT_SAMPLE;
  let attempts = DEFAULT_ATTEMPTS;
  let outPath: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;

    if (arg === "--corpus") {
      const value = args[++i];
      if (value !== undefined) corpusPath = value;
    } else if (arg === "--model") {
      const value = args[++i];
      if (value !== undefined) models.push(parseModelArg(value));
    } else if (arg === "--sample") {
      const value = args[++i];
      const parsed = value !== undefined ? parseInt(value, 10) : NaN;
      if (Number.isFinite(parsed) && parsed > 0) sample = parsed;
    } else if (arg === "--attempts") {
      const value = args[++i];
      const parsed = value !== undefined ? parseInt(value, 10) : NaN;
      if (Number.isFinite(parsed) && parsed > 0) attempts = parsed;
    } else if (arg === "--out") {
      const value = args[++i];
      if (value !== undefined) outPath = value;
    }
  }

  return {
    corpusPath,
    models: models.length > 0 ? models : [...DEFAULT_MODELS],
    sample,
    attempts,
    outPath,
    dryRun,
  };
}

// ---------------------------------------------------------------------------
// Corpus grouping + sampling (pure)
// ---------------------------------------------------------------------------

/** Group corpus rows by source PR — each PR's rows are its labeled ground
 * truth (possibly spanning multiple review rounds). Exported for tests. */
export function groupCorpusRowsByPr(rows: readonly CorpusRow[]): Map<number, CorpusRow[]> {
  const grouped = new Map<number, CorpusRow[]>();
  for (const row of rows) {
    const existing = grouped.get(row.prNumber);
    if (existing) {
      existing.push(row);
    } else {
      grouped.set(row.prNumber, [row]);
    }
  }
  return grouped;
}

/**
 * Deterministically sample up to `sampleSize` PR numbers from the grouped
 * corpus: ascending PR number, so repeated dry-runs and repeated live runs
 * over the same corpus + --sample pick the identical subset (reproducible
 * comparisons across model configs run in separate invocations). Exported
 * for tests.
 */
export function samplePrNumbers(
  grouped: ReadonlyMap<number, CorpusRow[]>,
  sampleSize: number
): number[] {
  return Array.from(grouped.keys())
    .sort((a, b) => a - b)
    .slice(0, sampleSize);
}

/**
 * A ground-truth row is "positive" (the underlying finding was real) when
 * its label confidence is `gold` (injected-bug, unambiguous) or
 * `noisy-positive` (git-diff-fixed — the region was touched in a later
 * round, deterministic-but-imperfect evidence of a real fix). All other
 * confidence tags (`noisy-negative`: dismissed-no-change,
 * carried-forward-unchanged) are treated as negative ground truth.
 *
 * This is the confidence-tag reading of the mt#2726 spec's explicit mapping
 * ("A corpus row whose label indicates the finding was real/addressed
 * (git-diff-fixed) counts as a positive ground-truth; dismissed-no-change is
 * a weak-negative") — using `confidence` rather than hardcoding `value`
 * strings keeps this correct as the mining pipeline's label taxonomy grows
 * (e.g. a future `judge-verdict` row is positive/negative purely by which
 * confidence tag the judge pass assigned it, with no change needed here).
 *
 * Pure. Exported for tests.
 */
export function isPositiveGroundTruth(row: CorpusRow): boolean {
  return row.label.confidence === "gold" || row.label.confidence === "noisy-positive";
}

// ---------------------------------------------------------------------------
// Matching + scoring (pure, unit-tested)
// ---------------------------------------------------------------------------

/** Max line-number distance for a produced finding to count as citing the
 * same location as a ground-truth finding. Mirrors
 * `mine-ground-truth-corpus.ts`'s `RE_RAISE_LINE_PROXIMITY` convention (same
 * ±5-line window used there to decide whether a next-round finding re-raises
 * a prior one) — kept as a separate local constant since the two scripts
 * don't share a module boundary, but the value and rationale are identical:
 * review rounds routinely re-cite the same concern with a slightly different
 * line number as unrelated code shifts above it. */
const LOCATION_LINE_PROXIMITY = 5;

function locationsMatch(
  a: { file: string; line?: number },
  b: { file: string; line?: number }
): boolean {
  if (a.file !== b.file) return false;
  // Either side lacking a line number: file match is the best signal
  // available, mirroring findingReRaised's same-fallback in
  // mine-ground-truth-corpus.ts.
  if (a.line === undefined || b.line === undefined) return true;
  return Math.abs(a.line - b.line) <= LOCATION_LINE_PROXIMITY;
}

export interface FindingMatch {
  producedIndex: number;
  groundTruthIndex: number;
}

export interface ScoreModelFindingsResult {
  /** Produced findings matching >=1 POSITIVE ground-truth row. */
  tp: number;
  /** Produced findings matching NO positive ground-truth row (precision/
   * recall sense — broad: covers both "matched a negative row" and "matched
   * nothing at all", since either way the model asserted something the
   * corpus doesn't confirm as real). */
  fp: number;
  /** POSITIVE ground-truth rows matched by no produced finding (missed). */
  fn: number;
  /** NEGATIVE ground-truth rows matched by no produced finding (correctly
   * not re-flagged — the MCC "true negative" quadrant). */
  tn: number;
  /** Narrower false-positive count (MCC sense): produced findings that
   * specifically re-flag a NEGATIVE (dismissed) ground-truth row, as
   * opposed to asserting something with no ground-truth row at all. Not
   * used by precision/recall (see `fp` above) — only by the verdict
   * taxonomy below. */
  fpMatchingNegative: number;
  /**
   * Per-produced-finding verdict, same order as the `produced` input, for
   * `eval-metrics.falsePositiveRate`'s Bug-Hit/Valid/Noise taxonomy:
   *   - BUG_HIT: matches >=1 positive ground-truth row.
   *   - NOISE:   matches >=1 negative ground-truth row and no positive one.
   *   - VALID:   matches no ground-truth row at all — a novel assertion
   *              the corpus has no opinion on either way, so it's neither
   *              confirmed-bug nor confirmed-spurious.
   */
  verdicts: FindingVerdict[];
  /** tp/fn split by the ground-truth finding's severity bucket, for
   * `eval-metrics.severityStratifiedRecall`. */
  severityCounts: Record<string, { tp: number; fn: number }>;
  matches: FindingMatch[];
}

/**
 * Score one model's produced findings against a PR's ground-truth corpus
 * rows. Matching: same file + line within `LOCATION_LINE_PROXIMITY` (or a
 * file-only match when either side lacks a line number).
 *
 * tp/fp/fn mapping (documented per the mt#2726 spec's explicit instruction):
 *   - tp: a produced finding matches >=1 POSITIVE ground-truth row.
 *   - fp: a produced finding matches NO positive ground-truth row (whether
 *     it matches a negative row or nothing at all — asserting something the
 *     corpus doesn't confirm as real).
 *   - fn: a POSITIVE ground-truth row matched by no produced finding (the
 *     model missed a real, previously-fixed issue).
 *   - tn: a NEGATIVE ground-truth row matched by no produced finding (the
 *     model correctly stayed silent on a dismissed non-issue) — the MCC
 *     "true negative" quadrant, which precision/recall/F1 don't need but
 *     `verdictMcc` does.
 *
 * A single produced finding can match multiple ground-truth rows (e.g. two
 * corpus rows from different review rounds citing the same location); each
 * match is recorded, and a produced finding counts as tp once it matches
 * ANY positive row (not once per matching row) — see the per-produced-finding
 * loop below.
 *
 * Pure. No I/O, no network. Exported for unit testing.
 */
export function scoreModelFindings(
  produced: readonly FlatFinding[],
  groundTruth: readonly CorpusRow[]
): ScoreModelFindingsResult {
  const matches: FindingMatch[] = [];
  const matchedPositiveGtIndices = new Set<number>();
  const matchedNegativeGtIndices = new Set<number>();
  const verdicts: FindingVerdict[] = [];

  let tp = 0;
  let fp = 0;
  let fpMatchingNegative = 0;

  for (let pi = 0; pi < produced.length; pi++) {
    const p = produced[pi];
    if (p === undefined) continue;

    let matchedPositive = false;
    let matchedNegative = false;

    for (let gi = 0; gi < groundTruth.length; gi++) {
      const gt = groundTruth[gi];
      if (gt === undefined) continue;
      if (!locationsMatch(p, gt.finding)) continue;

      matches.push({ producedIndex: pi, groundTruthIndex: gi });

      if (isPositiveGroundTruth(gt)) {
        matchedPositive = true;
        matchedPositiveGtIndices.add(gi);
      } else {
        matchedNegative = true;
        matchedNegativeGtIndices.add(gi);
      }
    }

    if (matchedPositive) {
      tp += 1;
      verdicts.push("BUG_HIT");
    } else {
      fp += 1;
      if (matchedNegative) {
        fpMatchingNegative += 1;
        verdicts.push("NOISE");
      } else {
        verdicts.push("VALID");
      }
    }
  }

  let fn = 0;
  let tn = 0;
  const severityCounts: Record<string, { tp: number; fn: number }> = {};

  for (let gi = 0; gi < groundTruth.length; gi++) {
    const gt = groundTruth[gi];
    if (gt === undefined) continue;

    const positive = isPositiveGroundTruth(gt);
    const bucket = severityCounts[gt.finding.severity] ?? { tp: 0, fn: 0 };

    if (positive) {
      if (matchedPositiveGtIndices.has(gi)) {
        bucket.tp += 1;
      } else {
        fn += 1;
        bucket.fn += 1;
      }
    } else if (!matchedNegativeGtIndices.has(gi)) {
      tn += 1;
    }

    severityCounts[gt.finding.severity] = bucket;
  }

  return { tp, fp, fn, tn, fpMatchingNegative, verdicts, severityCounts, matches };
}

// ---------------------------------------------------------------------------
// Aggregation across PRs/attempts for one model config (uses eval-metrics.ts)
// ---------------------------------------------------------------------------

interface AggregateMetrics {
  tp: number;
  fp: number;
  fn: number;
  tn: number;
  precision: number;
  recall: number;
  f1: number;
  severityStratifiedRecall: Record<string, number>;
  falsePositiveRate: number;
  verdictMcc: number;
}

function aggregateScores(scores: readonly ScoreModelFindingsResult[]): AggregateMetrics {
  let tp = 0;
  let fp = 0;
  let fn = 0;
  let tn = 0;
  const verdicts: FindingVerdict[] = [];
  const severityCounts: Record<string, { tp: number; fn: number }> = {};

  for (const s of scores) {
    tp += s.tp;
    fp += s.fp;
    fn += s.fn;
    tn += s.tn;
    verdicts.push(...s.verdicts);
    for (const [severity, counts] of Object.entries(s.severityCounts)) {
      const bucket = severityCounts[severity] ?? { tp: 0, fn: 0 };
      bucket.tp += counts.tp;
      bucket.fn += counts.fn;
      severityCounts[severity] = bucket;
    }
  }

  return {
    tp,
    fp,
    fn,
    tn,
    precision: precision(tp, fp),
    recall: recall(tp, fn),
    f1: f1(tp, fp, fn),
    severityStratifiedRecall: severityStratifiedRecall(severityCounts),
    falsePositiveRate: falsePositiveRate(verdicts),
    verdictMcc: verdictMcc(tp, tn, fp, fn),
  };
}

function mean(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const finite = values.filter((v) => Number.isFinite(v));
  if (finite.length === 0) return 0;
  return finite.reduce((sum, v) => sum + v, 0) / finite.length;
}

// ---------------------------------------------------------------------------
// Model invocation (reuses providers.ts's callReviewer — multi-provider
// dispatch — and prompt.ts's builders, matching measure-calibration.ts's
// runAttempts prompt construction exactly).
// ---------------------------------------------------------------------------

/** Exported (PR #2151 R1): `run-judge-pass.ts` reuses this per-provider key
 * resolution rather than duplicating it — see that script's provider-gating
 * logic.
 *
 * Config-backed as of mt#4620: on a developer machine (or an agent session)
 * the raw env var is typically unset while Minsky's own configuration has
 * the key — `resolveProviderApiKeyWithConfig` falls back to
 * `ai.providers.<provider>.apiKey` the same way `harness-config-auth.ts`
 * already does for OpenAI (mt#3547). Reading env only made this runner
 * report "no key configured" for every provider from a session shell even
 * when `ai_complete`/`ai_validate` against that same provider succeeded. */
export async function resolveProviderApiKey(provider: Provider): Promise<string | undefined> {
  switch (provider) {
    case "openai":
      return resolveProviderApiKeyWithConfig("openai", "OPENAI_API_KEY");
    case "google":
      return resolveProviderApiKeyWithConfig("google", "GOOGLE_AI_API_KEY");
    case "anthropic":
      return resolveProviderApiKeyWithConfig("anthropic", "ANTHROPIC_API_KEY");
    case "grok":
      return undefined;
  }
}

/**
 * Build a minimal `ReviewerConfig` for the eval harness. Only the four
 * fields `callReviewer`/`callOpenAI`/`callGoogle`/`callAnthropic` actually
 * read (provider, providerApiKey, providerModel, modelTimeoutMs) matter;
 * the rest (App auth, MCP wiring, port, etc.) are unused placeholders —
 * this script never boots the reviewer server or authenticates as the App.
 */
function buildEvalReviewerConfig(modelConfig: ModelConfigArg, apiKey: string): ReviewerConfig {
  return {
    appId: 0,
    privateKey: "",
    installationId: 0,
    webhookSecret: "",
    provider: modelConfig.provider,
    providerApiKey: apiKey,
    providerModel: modelConfig.model,
    tier2Enabled: false,
    mcpUrl: undefined,
    mcpToken: undefined,
    port: 0,
    logLevel: "info",
    modelTimeoutMs: EVAL_MODEL_TIMEOUT_MS,
    githubTimeoutMs: EVAL_MODEL_TIMEOUT_MS,
  };
}

/**
 * Extract flat findings from a model's review output: primary path is
 * `submit_finding` tool calls; falls back to `parseFindingsFromBody` on the
 * free-text channel when no tool calls were emitted (mirrors
 * `measure-calibration.ts`'s `extractFindings` — reimplemented rather than
 * imported since that function isn't exported and this runner's needs are
 * simpler: no `findingSource` provenance tracking is required here).
 */
function extractProducedFindings(output: ReviewOutput): FlatFinding[] {
  const fromToolCalls: FlatFinding[] = output.toolCalls
    .filter((tc) => tc.name === "submit_finding")
    .map((tc) => {
      if (tc.name !== "submit_finding") throw new Error("unreachable");
      return { file: tc.args.file, severity: tc.args.severity, line: tc.args.line };
    });

  if (fromToolCalls.length > 0) return fromToolCalls;
  return parseFindingsFromBody(output.text);
}

/** Run one replay attempt for `modelConfig` against `ctx`, returning the
 * produced findings (tool-calls path, else free-text fallback). */
async function runSingleAttempt(
  modelConfig: ModelConfigArg,
  apiKey: string,
  ctx: IterationContext
): Promise<FlatFinding[]> {
  const systemPrompt = buildCriticConstitution(true, "normal", true);
  const userPrompt = buildReviewPrompt({
    prNumber: ctx.prNumber,
    prTitle: ctx.title,
    prBody: ctx.body,
    taskSpec: null,
    diff: ctx.diffAtIteration,
    authorshipTier: 3,
    branchName: ctx.branchName,
    baseBranch: ctx.baseBranch,
    priorReviews: ctx.priorReviewsMarkdown || undefined,
  });

  const config = buildEvalReviewerConfig(modelConfig, apiKey);
  const output = await callReviewer(
    config,
    systemPrompt,
    userPrompt,
    {
      readFile: async () => null,
      listDirectory: async () => null,
    },
    // mt#4554: the fifth argument this call previously omitted. Passing the
    // options object only when an effort is pinned keeps the unpinned path
    // byte-identical to the pre-mt#4554 call, so an arm without a suffix is
    // still exactly the run this corpus was calibrated against.
    //
    // Worth knowing when reading results: the tools object above is always
    // non-null, so `resolveReasoningEffort` sees toolsActive=true and derives
    // "low" for an unpinned OpenAI arm (providers.ts:1073). "Unpinned" is
    // therefore a LOW-effort baseline, not a neutral one.
    modelConfig.reasoningEffort === undefined
      ? undefined
      : { reasoningEffort: modelConfig.reasoningEffort }
  );

  return extractProducedFindings(output);
}

// ---------------------------------------------------------------------------
// Output path (non-clobbering per the mt#2726 spec)
// ---------------------------------------------------------------------------

function buildDefaultOutputPath(corpusVersion: string, sample: number, attempts: number): string {
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  return join(
    RESULTS_DIR,
    `paired-eval-${corpusVersion}-s${sample}-a${attempts}-${timestamp}.json`
  );
}

// ---------------------------------------------------------------------------
// Per-config result shape (the comparative JSON artifact)
// ---------------------------------------------------------------------------

interface PerConfigResult extends AggregateMetrics {
  modelConfig: string;
  /**
   * The effort explicitly pinned on this arm, or `null` when none was.
   * mt#4554's `## Context` asks that each arm's effort be RECORDED rather than
   * assumed — and the two fields answer different questions, which is why both
   * are here rather than one.
   */
  pinnedReasoningEffort: ReasoningEffort | null;
  /**
   * What `providers.ts` actually resolved and sent, derived the same way the
   * live call derives it. `null` means the model takes no `reasoning_effort`
   * parameter at all (every non-OpenAI arm, and OpenAI non-reasoning models).
   *
   * This is the field to GROUP BY. An unpinned OpenAI arm records `"low"` here
   * and `null` above, and reading only the pinned column would score it as an
   * effort-free baseline it never was.
   */
  resolvedReasoningEffort: ReasoningEffort | null;
  sampledPrCount: number;
  positiveGroundTruthCount: number;
  attemptsPerPr: number;
  meanPassAt1: number;
  meanPassCaretK: number;
  errors: string[];
}

/**
 * The effort clause on a post-run summary line (PR #3366 R1).
 *
 * The reviewer's blocking finding: the per-arm effort fields were added to the
 * artifact and shown in the DRY-RUN config block, but the summary printed after
 * a real run showed neither. A reader comparing `openai:gpt-5` against
 * `openai:gpt-5:high` there had nothing telling them the first ran at "low", so
 * it read as an effort-free baseline — the exact mis-scoring those fields exist
 * to prevent.
 *
 * Reports the RESOLVED effort, since that is what was sent. `(derived)` vs
 * `(pinned)` is kept alongside because it answers a different question: whether
 * the operator CHOSE that effort or inherited it.
 *
 * Pure and exported so the fix is testable without a live arm run — the
 * reporting path is the thing under test, and spending API budget to observe a
 * format string would be the wrong trade.
 */
export function formatArmEffort(config: {
  resolvedReasoningEffort: ReasoningEffort | null;
  pinnedReasoningEffort: ReasoningEffort | null;
}): string {
  if (config.resolvedReasoningEffort === null) return "effort=none";
  const origin = config.pinnedReasoningEffort === null ? "(derived)" : "(pinned)";
  return `effort=${config.resolvedReasoningEffort}${origin}`;
}

interface PairedEvalArtifact {
  runStartedAt: string;
  corpusPath: string;
  corpusVersion: string;
  sample: number;
  attempts: number;
  sampledPrNumbers: number[];
  configs: PerConfigResult[];
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const args = parseArgs();
  const runStartedAt = new Date().toISOString();

  console.log("=== Paired-Eval Runner (mt#2726 Milestone A) ===");
  console.log(`Corpus: ${args.corpusPath}`);

  const corpusText = readFileSync(args.corpusPath, "utf-8");
  const { rows, skippedLineCount } = parseCorpusJsonlWithStats(corpusText);
  const corpusVersion = rows[0]?.corpusVersion ?? "unknown";

  console.log(
    `  corpusVersion=${corpusVersion} rows=${rows.length} skippedLines=${skippedLineCount}`
  );

  // Only "git-diff-mined" rows are tied to a real, replayable PR —
  // fetchIterationContext needs an actual PR to fetch. The injected-bug
  // slice (source="injected-bug") uses prNumber=0 as a sentinel (there is no
  // real PR #0) and is a separate, non-PR-replay ground-truth source (per
  // the mt#2726 spec's "Injected-bug slice" scope note); it's excluded from
  // this runner's PR-based sampling rather than fed to fetchIterationContext
  // and inevitably 404ing.
  const replayEligibleRows = rows.filter((row) => row.source === "git-diff-mined");
  const excludedNonPrRows = rows.length - replayEligibleRows.length;
  if (excludedNonPrRows > 0) {
    console.log(
      `  excluded ${excludedNonPrRows} non-PR row(s) (e.g. injected-bug) from PR-based sampling`
    );
  }

  const grouped = groupCorpusRowsByPr(replayEligibleRows);
  const sampledPrNumbers = samplePrNumbers(grouped, args.sample);

  console.log(
    `Grouped into ${grouped.size} distinct PRs; sampling ${sampledPrNumbers.length} (--sample ${args.sample}).`
  );
  for (const prNumber of sampledPrNumbers) {
    const prRows = grouped.get(prNumber) ?? [];
    const positiveCount = prRows.filter(isPositiveGroundTruth).length;
    console.log(`  PR #${prNumber}: ${prRows.length} row(s), ${positiveCount} positive`);
  }

  console.log(`Model configs (${args.models.length}):`);
  for (const m of args.models) {
    // Print the RESOLVED effort, not the pinned one — an unpinned OpenAI arm
    // is a low-effort arm, and a summary that showed it blank would invite
    // exactly the "default effort baseline" reading mt#4554 warns against.
    const resolved = resolveReasoningEffort(m.provider, m.model, true, m.reasoningEffort);
    const effortNote =
      resolved === null
        ? " (model takes no reasoning_effort)"
        : m.reasoningEffort === undefined
          ? ` (effort ${resolved}, derived)`
          : ` (effort ${resolved}, pinned)`;
    console.log(`  ${armLabel(m)}${effortNote}`);
  }
  console.log(`Attempts per PR per config: ${args.attempts}`);

  const outputPath =
    args.outPath ?? buildDefaultOutputPath(corpusVersion, args.sample, args.attempts);
  console.log(`Output path: ${outputPath}`);

  if (args.dryRun) {
    console.log("\n[DRY-RUN] Corpus + grouping + config wiring validated. No network calls made.");
    process.exit(0);
  }

  // Gate on a per-PROVIDER basis, not a blanket OPENAI_API_KEY requirement:
  // a Google-only or Anthropic-only --model list should not be blocked by an
  // unset OpenAI key. The per-config loop below independently SKIPs any
  // individual config whose provider key is missing; this top-level check
  // only short-circuits the whole run when NONE of the requested configs
  // are runnable at all (nothing useful to do otherwise).
  const runnableFlags = await Promise.all(
    args.models.map(async (m) => (await resolveProviderApiKey(m.provider)) !== undefined)
  );
  const runnableModels = args.models.filter((_m, i) => runnableFlags[i]);
  if (runnableModels.length === 0) {
    const requestedProviders = [...new Set(args.models.map((m) => m.provider))];
    console.log(
      `\nSKIP: no API key configured for any requested provider (${requestedProviders.join(", ")}). ` +
        "Live paired-eval run requires at least one of OPENAI_API_KEY / GOOGLE_AI_API_KEY / ANTHROPIC_API_KEY " +
        "(env var, OR the matching key configured in Minsky — see HARNESS.md's Config fallback section) " +
        "matching a --model provider."
    );
    console.log("HINT: re-run with --dry-run to validate wiring without API calls.");
    process.exit(0);
  }

  const githubToken = await resolveGitHubTokenWithConfig();
  if (!githubToken) {
    console.error(
      "ERROR: Neither OCTOKIT_AUTH nor GITHUB_TOKEN set. Live run requires GitHub API access."
    );
    process.exit(1);
  }
  const octokit = new Octokit({ auth: githubToken });

  const perConfigResults: PerConfigResult[] = [];

  for (const modelConfig of args.models) {
    const configLabel = armLabel(modelConfig);
    const apiKey = await resolveProviderApiKey(modelConfig.provider);
    const errors: string[] = [];

    if (!apiKey) {
      console.error(
        `  SKIPPING ${configLabel}: no API key configured for provider "${modelConfig.provider}".`
      );
      continue;
    }

    console.log(`\n--- Config: ${configLabel} ---`);

    const perPrScores: ScoreModelFindingsResult[] = [];
    /** Per-positive-corpus-row hit count across attempts, for pass@k/pass^k. */
    const positiveRowHitCounts = new Map<string, number>();
    let positiveGroundTruthCount = 0;
    let sampledPrCount = 0;

    for (const prNumber of sampledPrNumbers) {
      const groundTruthForPr = grouped.get(prNumber) ?? [];
      for (const row of groundTruthForPr) {
        if (isPositiveGroundTruth(row) && !positiveRowHitCounts.has(row.id)) {
          positiveRowHitCounts.set(row.id, 0);
          positiveGroundTruthCount += 1;
        }
      }

      let ctx: IterationContext;
      try {
        ctx = await fetchIterationContext(octokit, prNumber, 1);
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`  ERROR fetching context for PR #${prNumber}: ${message}`);
        errors.push(`PR #${prNumber} context fetch: ${message}`);
        continue;
      }
      sampledPrCount += 1;

      for (let attempt = 1; attempt <= args.attempts; attempt++) {
        let produced: FlatFinding[];
        try {
          produced = await runSingleAttempt(modelConfig, apiKey, ctx);
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : String(err);
          console.error(`  PR #${prNumber} attempt ${attempt} ERROR: ${message}`);
          errors.push(`PR #${prNumber} attempt ${attempt}: ${message}`);
          produced = [];
        }

        const scored = scoreModelFindings(produced, groundTruthForPr);
        perPrScores.push(scored);

        console.log(
          `  PR #${prNumber} attempt ${attempt}/${args.attempts}: tp=${scored.tp} fp=${scored.fp} fn=${scored.fn}`
        );

        for (const match of scored.matches) {
          const gtRow = groundTruthForPr[match.groundTruthIndex];
          if (gtRow && isPositiveGroundTruth(gtRow)) {
            positiveRowHitCounts.set(gtRow.id, (positiveRowHitCounts.get(gtRow.id) ?? 0) + 1);
          }
        }
      }
    }

    const aggregate = aggregateScores(perPrScores);

    const hitCounts = Array.from(positiveRowHitCounts.values());
    const meanPassAt1 = mean(
      hitCounts.map((hits) => passAtK(args.attempts, Math.min(hits, args.attempts), 1))
    );
    const meanPassCaretK = mean(
      hitCounts.map((hits) =>
        passCaretK(args.attempts, Math.min(hits, args.attempts), args.attempts)
      )
    );

    perConfigResults.push({
      modelConfig: configLabel,
      pinnedReasoningEffort: modelConfig.reasoningEffort ?? null,
      // Derived through the SAME function the live call uses, rather than
      // re-implementing its rules here: `toolsActive` is true because
      // runSingleAttempt always passes a tools object.
      resolvedReasoningEffort: resolveReasoningEffort(
        modelConfig.provider,
        modelConfig.model,
        true,
        modelConfig.reasoningEffort
      ),
      sampledPrCount,
      positiveGroundTruthCount,
      attemptsPerPr: args.attempts,
      meanPassAt1,
      meanPassCaretK,
      errors,
      ...aggregate,
    });
  }

  const artifact: PairedEvalArtifact = {
    runStartedAt,
    corpusPath: args.corpusPath,
    corpusVersion,
    sample: args.sample,
    attempts: args.attempts,
    sampledPrNumbers,
    configs: perConfigResults,
  };

  if (!existsSync(RESULTS_DIR)) mkdirSync(RESULTS_DIR, { recursive: true });
  const outDir = dirname(outputPath);
  if (!existsSync(outDir)) mkdirSync(outDir, { recursive: true });
  writeFileSync(outputPath, JSON.stringify(artifact, null, 2), "utf-8");

  console.log("\n=== Summary ===");
  for (const config of perConfigResults) {
    const effort = formatArmEffort(config);
    console.log(
      `${config.modelConfig}: ${effort} precision=${config.precision.toFixed(3)} recall=${config.recall.toFixed(3)} ` +
        `f1=${config.f1.toFixed(3)} fpRate=${config.falsePositiveRate.toFixed(3)} mcc=${config.verdictMcc.toFixed(3)} ` +
        `passAt1=${config.meanPassAt1.toFixed(3)}`
    );
  }
  console.log(`\nResults written to: ${outputPath}`);

  process.exit(0);
}

// Bun sets import.meta.main to true when the file is the entry point (not
// when it's imported for testing).
if (import.meta.main) {
  main().catch((err) => {
    const message = err instanceof Error ? err.message : String(err);
    console.error("Paired-eval runner error:", message);
    if (err instanceof Error && err.stack) console.error(err.stack);
    process.exit(1);
  });
}
