/**
 * Plans and runs offline reviews of the merged changes in the missed-faults corpus.
 *
 * A review gets the prompts, the size routing and the file tools of the running Reviewer, by
 * calling the same functions, and is never posted. `scripts/replay-missed-faults.ts` supplies
 * git, GitHub, the disk and the model call.
 */

import { createHash } from "node:crypto";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import { parseUnifiedDiff } from "@minsky/domain/utils/parse-diff";
import {
  buildChunkDiff,
  buildChunkedReviewPrompt,
  capSinglePassDiff,
  CHARS_PER_TOKEN,
  chunkFiles,
  MAX_FILE_PATCH_CHARS,
  runChunkedReview,
  shouldChunkReview,
} from "./chunked-review";
import { buildReviewOutputSchema, structuredOutputInstructions } from "./claude-cli-provider";
import { DEFAULT_MAX_RELAY_CALLS } from "./claude-tool-relay";
import type { ReviewerConfig } from "./config";
import { FILE_TOOL_DEFINITIONS } from "./file-tool-definitions";
import type { PrFileEntry } from "./github-client";
import type { MissedFaultRow } from "./missed-faults-corpus";
import {
  isLeftOutFile,
  readReviewResult,
  readRunInfo,
  REPLAY_RESULT_VERSION,
  reviewFileName,
  RUN_FILE,
  type ReplayRunInfo,
  type ReplayStore,
  type ReviewResult,
} from "./missed-faults-scoring";
import { classifyPRScope, scopeBucketFor } from "./pr-scope";
import { buildCriticConstitution, buildReviewPrompt, type ReviewPromptInput } from "./prompt";
import { MAX_READ_FILE_CHARS, MAX_READ_FILE_LINES, type ReviewOutput } from "./providers";
import { callReviewerWithRetry, type CallReviewerFn } from "./review-output-validation";
import { isPlanOrSignInRefusal } from "./subscription-limit-error";
import type { ReviewerToolContext } from "./tools";

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

/**
 * Why this configuration may not run, or null when it reviews on the Claude subscription.
 * Everything else would use a metered key, or the ChatGPT sign-in, whose single-use renewal
 * token is in a file that the running Reviewer also renews from.
 */
export function refuseConfiguration(
  config: Pick<ReviewerConfig, "provider" | "anthropicAuth">
): string | null {
  if (config.provider !== "anthropic") {
    return (
      `Provider ${config.provider} would need an API key here, and this script never uses one. ` +
      "It reviews only on the Claude subscription: --provider anthropic."
    );
  }
  if (config.anthropicAuth !== "subscription") {
    return "This configuration would use ANTHROPIC_API_KEY. The script runs only on the subscription.";
  }
  return null;
}

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** Hash of what shapes every review but stands in no prompt. */
export function settingsHash(): string {
  return sha256(
    JSON.stringify([
      buildReviewOutputSchema(),
      FILE_TOOL_DEFINITIONS,
      MAX_READ_FILE_LINES,
      MAX_READ_FILE_CHARS,
      DEFAULT_MAX_RELAY_CALLS,
    ])
  );
}

/**
 * Hash of all text one review sends. It covers the split and the caps of a large change and
 * the sections that only some pull requests get, because it is taken from the built prompts.
 */
export function reviewInputHash(systemPrompt: string, prompts: readonly string[]): string {
  return sha256(JSON.stringify([systemPrompt, structuredOutputInstructions(true), ...prompts]));
}

/** Records the configuration of a label, or refuses to add to a run made with another one. */
export function openRun(store: ReplayStore, info: ReplayRunInfo): void {
  const existing = readRunInfo(store);
  if (existing === null) {
    store.write(RUN_FILE, toJson(info));
    return;
  }
  const fields = ["provider", "model", "effort", "corpusHash", "settingsHash"] as const;
  const changed = fields.filter((field) => existing[field] !== info[field]);
  if (changed.length > 0) {
    throw new Error(
      `Label "${info.label}" already holds a run with another ${changed.join(", ")}. ` +
        "Use a new label."
    );
  }
}

// ---------------------------------------------------------------------------
// Planning
// ---------------------------------------------------------------------------

export interface ReplayTarget {
  prNumber: number;
  mergeCommit: string;
}

export interface PullRequestText {
  title: string;
  body: string;
  branchName: string;
  baseBranch: string;
}

/** One review per pull request and merge commit, in order of the pull request number. */
export function replayTargets(rows: readonly MissedFaultRow[]): ReplayTarget[] {
  const targets = new Map(
    rows.map(({ prNumber, mergeCommit }) => [
      `${prNumber} ${mergeCommit}`,
      { prNumber, mergeCommit },
    ])
  );
  return [...targets.values()].sort((a, b) => a.prNumber - b.prNumber);
}

const FILE_STATUS = {
  added: "added",
  modified: "modified",
  deleted: "removed",
  renamed: "renamed",
} as const;

/** The per-file entries GitHub would list for this diff; `patch` starts at the first hunk. */
export function fileEntriesOf(diff: string): PrFileEntry[] {
  return diff
    .split(/^(?=diff --git )/m)
    .filter((section) => section.startsWith("diff --git "))
    .map((section) => {
      const [file] = parseUnifiedDiff(section);
      if (file === undefined || file.warning !== undefined) {
        throw new Error(`cannot read the diff section "${section.split("\n", 1)[0]}"`);
      }
      const lines = file.hunks.flatMap((hunk) => hunk.lines);
      const hunksAt = section.search(/^@@ /m);
      return {
        filename: file.path,
        status: FILE_STATUS[file.status],
        additions: lines.filter((line) => line.side === "RIGHT").length,
        deletions: lines.filter((line) => line.side === "LEFT").length,
        ...(hunksAt >= 0 ? { patch: section.slice(hunksAt).trimEnd() } : {}),
        ...(file.oldPath !== undefined ? { previousFilename: file.oldPath } : {}),
      };
    });
}

export interface PlannedReview {
  target: ReplayTarget;
  systemPrompt: string;
  /** The single-pass prompt. */
  userPrompt: string;
  promptInput: Omit<ReviewPromptInput, "diff">;
  diff: string;
  files: PrFileEntry[];
  split: boolean;
  /** Model calls: 1, or the number of parts. */
  parts: number;
  /** Files whose patch the split review cuts at its per-file limit. */
  cutFiles: number;
  inputHash: string;
  /** Estimate over all parts, before anything the model reads with its file tools. */
  promptTokens: number;
}

/** Builds the review of one change the way `runReview` does for a first review. */
export function planReview(
  target: ReplayTarget,
  diff: string,
  text: PullRequestText
): PlannedReview {
  const files = fileEntriesOf(diff);
  const scope = classifyPRScope({
    diff,
    filesChanged: files.map((file) => file.filename),
    prBody: text.body,
  });
  // The "emit submit_* calls" section is for OpenAI; the Claude path adds its own.
  const systemPrompt = buildCriticConstitution(true, scopeBucketFor(scope), false);
  const promptInput = {
    prNumber: target.prNumber,
    prTitle: text.title,
    prBody: text.body,
    taskSpec: null,
    authorshipTier: null,
    branchName: text.branchName,
    baseBranch: text.baseBranch,
  };
  const userPrompt = buildReviewPrompt({ ...promptInput, diff: capSinglePassDiff(diff) });
  const split = shouldChunkReview(files, diff.split("\n").length, diff.length);
  const prompts = split
    ? chunkFiles(files).map((chunk) =>
        buildChunkedReviewPrompt(promptInput, chunk, buildChunkDiff(chunk, diff))
      )
    : [userPrompt];
  const fixedChars = systemPrompt.length + structuredOutputInstructions(true).length;
  const chars = prompts.reduce((sum, prompt) => sum + fixedChars + prompt.length, 0);
  return {
    target,
    systemPrompt,
    userPrompt,
    promptInput,
    diff,
    files,
    split,
    parts: prompts.length,
    cutFiles: split
      ? files.filter((file) => (file.patch?.length ?? 0) > MAX_FILE_PATCH_CHARS).length
      : 0,
    inputHash: reviewInputHash(systemPrompt, prompts),
    promptTokens: Math.ceil(chars / CHARS_PER_TOKEN),
  };
}

export interface LeftOut {
  target: ReplayTarget;
  reason: string;
}

export interface ReplayPlan {
  /** Reviews this start would run. */
  toRun: PlannedReview[];
  leftOut: LeftOut[];
  /** Pull requests an earlier start of the same label finished. */
  finished: ReplayTarget[];
  /** Finished under this label, but the review would get another input today. */
  changed: ReplayTarget[];
  /** Rows no review can find, because their file is left out of every review. */
  notReviewable: MissedFaultRow[];
  /** Reviews that `limit` keeps for a later start. */
  beyondLimit: number;
}

export interface PlanInput {
  /** One review per pull request in these rows. */
  rows: readonly MissedFaultRow[];
  /** Null when the merge commit or its first parent is not in the clone. */
  diffOf: (target: ReplayTarget) => string | null;
  /** Null when it could not be read: the plan then goes by the diff alone. */
  textOf: (target: ReplayTarget) => PullRequestText | null;
  /** Folder of the label, when there is one. */
  store?: ReplayStore;
  limit?: number;
  maxPromptTokens?: number;
}

const NO_TEXT: PullRequestText = { title: "", body: "", branchName: "", baseBranch: "" };

/** A failed review and one that was left out are planned again; a finished one is not. */
export function planReplay(input: PlanInput): ReplayPlan {
  const { store, limit, maxPromptTokens } = input;
  const plan: ReplayPlan = {
    toRun: [],
    leftOut: [],
    finished: [],
    changed: [],
    notReviewable: input.rows.filter((row) => isLeftOutFile(row.finding.file)),
    beyondLimit: 0,
  };
  for (const target of replayTargets(input.rows)) {
    const earlier = store ? readReviewResult(store, reviewFileName(target)) : null;
    const diff = input.diffOf(target);
    const text = input.textOf(target);
    const review = diff?.trim() ? planReview(target, diff, text ?? NO_TEXT) : null;

    if (earlier?.status === "reviewed") {
      const same = review?.inputHash === earlier.inputHash;
      (same || text === null ? plan.finished : plan.changed).push(target);
      continue;
    }
    if (review === null) {
      const reason = diff === null ? "merge commit is not in this clone" : "nothing left to review";
      plan.leftOut.push({ target, reason: `not reviewed: ${reason}` });
      continue;
    }
    if (maxPromptTokens !== undefined && review.promptTokens > maxPromptTokens) {
      const reason = `about ${review.promptTokens} prompt tokens, limit ${maxPromptTokens}`;
      plan.leftOut.push({ target, reason: `not reviewed: too large (${reason})` });
      continue;
    }
    if (limit !== undefined && plan.toRun.length >= limit) plan.beyondLimit++;
    else plan.toRun.push(review);
  }
  return plan;
}

const count = (n: number) => n.toLocaleString("en-US");

export function formatPlan(plan: ReplayPlan): string {
  const lines = plan.toRun.map((review) => {
    const parts = review.split ? `split review in ${review.parts} part(s)` : "single pass";
    const cut = review.cutFiles > 0 ? `, ${review.cutFiles} file(s) cut` : "";
    return (
      `#${review.target.prNumber}: ${count(review.files.length)} files, ` +
      `${count(review.diff.length)} diff characters, ` +
      `about ${count(review.promptTokens)} prompt tokens, ${parts}${cut}`
    );
  });
  lines.push(...plan.leftOut.map(({ target, reason }) => `#${target.prNumber}: ${reason}`));

  const sum = (of: (review: PlannedReview) => number) =>
    plan.toRun.reduce((total, review) => total + of(review), 0);
  const [largest] = [...plan.toRun].sort((a, b) => b.diff.length - a.diff.length);
  lines.push(
    "",
    `Reviews to run: ${plan.toRun.length} (${sum((r) => r.parts)} model calls, ` +
      `${plan.toRun.filter((r) => r.split).length} as a split review)`,
    `Estimated prompt tokens: ${count(sum((r) => r.promptTokens))} ` +
      `(${CHARS_PER_TOKEN} characters each; without what the model reads with its file tools)`
  );
  if (largest) {
    lines.push(
      `Largest diff: #${largest.target.prNumber}, ${count(largest.diff.length)} characters`
    );
  }
  lines.push(`Left out: ${plan.leftOut.length}`);
  lines.push(`Rows in a left-out file, not reviewable: ${plan.notReviewable.length}`);
  lines.push(...plan.notReviewable.map((row) => `  ${row.id}: ${row.finding.file}`));
  if (plan.changed.length > 0) {
    const names = plan.changed.map((target) => `#${target.prNumber}`).join(", ");
    lines.push(`Finished before with another input than today: ${names}`);
  }
  if (plan.finished.length > 0) lines.push(`Finished before: ${plan.finished.length}`);
  if (plan.beyondLimit > 0) lines.push(`Kept for a later start: ${plan.beyondLimit}`);
  lines.push(
    "Stopping the process can interrupt the current review.",
    "On restart, the replay reuses only saved, completed reviews with matching inputs.",
    "A subscription refusal stops the run after recording the failure."
  );
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Running
// ---------------------------------------------------------------------------

export interface RunReplayInput {
  plan: ReplayPlan;
  config: ReviewerConfig;
  store: ReplayStore;
  toolsFor: (target: ReplayTarget) => ReviewerToolContext;
  callReviewerFn: CallReviewerFn;
  report: (line: string) => void;
  now?: () => Date;
}

export interface RunReplayOutcome {
  reviewed: number;
  failed: number;
  /** Set when the plan or the sign-in was refused: every later review would fail too. */
  stopped: boolean;
}

/** Runs the planned reviews one after another and writes each result as soon as it is there. */
export async function runReplay(input: RunReplayInput): Promise<RunReplayOutcome> {
  const { plan, config, store, report, now = () => new Date() } = input;
  const refusal = refuseConfiguration(config);
  if (refusal !== null) throw new Error(refusal);
  if (plan.changed.length > 0) {
    throw new Error(
      `This label holds ${plan.changed.length} reviews made with another prompt, or with a large ` +
        "change handled another way. Use a new label."
    );
  }

  const save = (result: ReviewResult) => store.write(reviewFileName(result), toJson(result));
  const keyOf = (target: ReplayTarget) => ({
    version: REPLAY_RESULT_VERSION as typeof REPLAY_RESULT_VERSION,
    prNumber: target.prNumber,
    mergeCommit: target.mergeCommit,
    at: now().toISOString(),
  });

  for (const { target, reason } of plan.leftOut) {
    save({ ...keyOf(target), status: "left-out", reason });
  }

  const outcome: RunReplayOutcome = { reviewed: 0, failed: 0, stopped: false };
  for (const review of plan.toRun) {
    const { target } = review;
    const startedAt = now().getTime();
    let output: ReviewOutput;
    try {
      output = await callModel(review, input);
    } catch (err: unknown) {
      const reason = getLoggableErrorSummary(err);
      save({ ...keyOf(target), status: "failed", reason });
      outcome.failed++;
      report(`#${target.prNumber}: failed, ${reason}`);
      if (isPlanOrSignInRefusal(err)) {
        outcome.stopped = true;
        report("Stopped: the subscription refused the review. Start again to go on.");
        break;
      }
      continue;
    }
    const findings = output.toolCalls.flatMap((c) => (c.name === "submit_finding" ? [c.args] : []));
    save({
      ...keyOf(target),
      status: "reviewed",
      inputHash: review.inputHash,
      parts: review.parts,
      durationMs: now().getTime() - startedAt,
      promptTokens: output.usage?.promptTokens ?? null,
      completionTokens: output.usage?.completionTokens ?? null,
      findings,
      conclusions: output.toolCalls.flatMap((c) => (c.name === "conclude_review" ? [c.args] : [])),
    });
    outcome.reviewed++;
    report(`#${target.prNumber}: ${findings.length} findings`);
  }
  return outcome;
}

async function callModel(review: PlannedReview, input: RunReplayInput): Promise<ReviewOutput> {
  const { config, callReviewerFn } = input;
  const tools = input.toolsFor(review.target);
  const { output, validation } = review.split
    ? await runChunkedReview({
        config,
        systemPrompt: review.systemPrompt,
        userPrompt: review.userPrompt,
        basePromptInput: review.promptInput,
        tools,
        outputToolsActive: true,
        fileEntries: review.files,
        diff: review.diff,
        owner: "",
        repo: "",
        prNumber: review.target.prNumber,
        totalDiffLines: review.diff.split("\n").length,
        callReviewerFn,
      })
    : await callReviewerWithRetry(
        config,
        review.systemPrompt,
        review.userPrompt,
        tools,
        callReviewerFn,
        true
      );
  if (!validation.ok) throw new Error(validation.reason);
  // Without its conclusion a review is not whole, and its silence would read as misses.
  const conclusions = output.toolCalls.filter((call) => call.name === "conclude_review").length;
  if (conclusions < review.parts) {
    throw new Error(`the review is not complete: ${conclusions} of ${review.parts} conclusions`);
  }
  return output;
}

function toJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}
