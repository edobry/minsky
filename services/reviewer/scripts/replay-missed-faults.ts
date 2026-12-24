#!/usr/bin/env bun
/**
 * Reviews the merged changes of `eval/corpus/missed-faults-v1.jsonl` again with one reviewer
 * configuration, posts nothing, and counts how many of the known faults it reports.
 *
 *   bun services/reviewer/scripts/replay-missed-faults.ts
 *   bun services/reviewer/scripts/replay-missed-faults.ts \
 *     --label <name> --model <id> [--effort <level>] [--limit <n>] --execute
 *
 * Without --execute it calls no model: it prints the reviews it would run, their size and
 * what it would leave out. With --execute it spends usage of the Claude subscription.
 *
 *   --label <name>           Folder of the run. The same label goes on where it stopped.
 *   --model <id>             Model of the review.
 *   --provider <name>        Default anthropic. Any other is refused: it would need an API key.
 *   --effort <level>         low, medium, high, xhigh or max. Default: the Reviewer's.
 *   --limit <n>              Run at most n of the reviews that are not finished.
 *   --only <pull request>    Only this pull request. Repeatable.
 *   --max-prompt-tokens <n>  Leave out a change whose estimate is above n. Default: no limit.
 *
 * What a review sees: the diff of the merge commit against its first parent, read with git
 * from this clone, without lock and snapshot files, and no task spec. The corpus's own fresh
 * reviews were made the same way. The prompts, the split of a large change and the two file
 * tools are the Reviewer's; the tools read the repository at the merge commit. Title, body
 * and branch come from GitHub, one read per pull request, and are kept beside the runs.
 *
 * `compare-missed-faults.ts` scores a run again or compares two.
 */

import { Octokit } from "@octokit/rest";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import { z } from "zod";
import { DEFAULT_CLAUDE_EFFORT } from "../src/claude-cli-provider";
import { CLAUDE_EFFORTS, type ClaudeEffort } from "../src/claude-effort";
import { REVIEWER_PROVIDERS, type ReviewerConfig, type ReviewerProvider } from "../src/config";
import { normalizeContentPath, type DirEntry, type DirEntryType } from "../src/github-client";
import { loadMissedFaults } from "../src/missed-faults-corpus";
import {
  fixedPromptText,
  formatPlan,
  openRun,
  planReplay,
  refuseConfiguration,
  replayTargets,
  runReplay,
  type PullRequestText,
  type ReplayTarget,
} from "../src/missed-faults-replay";
import {
  formatScore,
  readReviewResults,
  REPLAY_RESULT_VERSION,
  scoreReplay,
  type ReplayStore,
} from "../src/missed-faults-scoring";
import { callReviewer } from "../src/providers";
import type { CallReviewerFn } from "../src/review-output-validation";
import type { ReviewerToolContext } from "../src/tools";
import { resolveGitHubTokenWithConfig } from "./harness-config-auth";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(SCRIPT_DIR, "..", "..", "..");
const EVAL_DIR = join(SCRIPT_DIR, "..", "eval");
const CORPUS_PATH = join(EVAL_DIR, "corpus", "missed-faults-v1.jsonl");
const RUNS_DIR = join(EVAL_DIR, "results", "missed-faults-replay");
const PULL_REQUESTS_DIR = join(EVAL_DIR, "results", "missed-faults-pull-requests");

const OWNER = "edobry";
const REPO = "minsky";
const GIT_TIMEOUT_MS = 60_000;
const GITHUB_TIMEOUT_MS = 30_000;
/** Bound of one file-tool call. A whole review has the Claude path's own limit. */
const FILE_TOOL_TIMEOUT_MS = 120_000;

/** Lock files, test snapshots and the schema snapshots of the migration tool. */
const EXCLUDED_FILES = [
  "**/bun.lock",
  "**/bun.lockb",
  "**/uv.lock",
  "**/Cargo.lock",
  "**/yarn.lock",
  "**/package-lock.json",
  "**/pnpm-lock.yaml",
  "**/*.snap",
  "**/__snapshots__/**",
  "**/migrations/**/meta/*_snapshot.json",
];

// ---------------------------------------------------------------------------
// Command line
// ---------------------------------------------------------------------------

export interface ReplayArgs {
  execute: boolean;
  label?: string;
  provider: ReviewerProvider;
  model?: string;
  effort: ClaudeEffort;
  limit?: number;
  only: number[];
  maxPromptTokens?: number;
}

function positiveInteger(flag: string, raw: string): number {
  if (!/^[1-9]\d*$/.test(raw)) throw new Error(`${flag} must be a whole number above 0`);
  return Number(raw);
}

function oneOf<T extends string>(flag: string, allowed: readonly T[], raw: string): T {
  const value = allowed.find((candidate) => candidate === raw);
  if (value === undefined) throw new Error(`${flag} must be one of ${allowed.join(", ")}`);
  return value;
}

export function checkLabel(label: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(label)) {
    throw new Error("A label holds only letters, digits, dots, dashes and underscores");
  }
  return label;
}

export function parseReplayArgs(argv: readonly string[]): ReplayArgs {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      execute: { type: "boolean", default: false },
      label: { type: "string" },
      provider: { type: "string", default: "anthropic" },
      model: { type: "string" },
      effort: { type: "string", default: DEFAULT_CLAUDE_EFFORT },
      limit: { type: "string" },
      only: { type: "string", multiple: true, default: [] },
      "max-prompt-tokens": { type: "string" },
    },
  });
  const maxTokens = values["max-prompt-tokens"];
  if (values.execute && (!values.label || !values.model)) {
    throw new Error("--execute needs --label and --model");
  }
  return {
    execute: values.execute,
    provider: oneOf("--provider", REVIEWER_PROVIDERS, values.provider),
    effort: oneOf("--effort", CLAUDE_EFFORTS, values.effort),
    only: values.only.map((raw) => positiveInteger("--only", raw)),
    ...(values.label !== undefined ? { label: checkLabel(values.label) } : {}),
    ...(values.model !== undefined ? { model: values.model } : {}),
    ...(values.limit !== undefined ? { limit: positiveInteger("--limit", values.limit) } : {}),
    ...(maxTokens !== undefined
      ? { maxPromptTokens: positiveInteger("--max-prompt-tokens", maxTokens) }
      : {}),
  };
}

/** Only the provider fields matter; the rest belongs to the service, which this never starts. */
export function replayConfig(args: ReplayArgs): ReviewerConfig {
  return {
    appId: 0,
    privateKey: "",
    installationId: 0,
    webhookSecret: "",
    provider: args.provider,
    providerApiKey: "",
    providerModel: args.model ?? "",
    ...(args.provider === "anthropic" ? { anthropicAuth: "subscription" as const } : {}),
    claudeEffort: args.effort,
    // One model call at a time, also within a change that is split.
    chunkConcurrency: 1,
    tier2Enabled: false,
    mcpUrl: undefined,
    mcpToken: undefined,
    port: 0,
    logLevel: "info",
    modelTimeoutMs: FILE_TOOL_TIMEOUT_MS,
    githubTimeoutMs: GITHUB_TIMEOUT_MS,
  };
}

// ---------------------------------------------------------------------------
// Git
// ---------------------------------------------------------------------------

/** Output of a git command, or null when git says the object does not exist (exit 128). */
function git(args: readonly string[]): Buffer | null {
  const result = Bun.spawnSync(["git", "-c", "core.quotepath=false", ...args], {
    cwd: REPO_ROOT,
    timeout: GIT_TIMEOUT_MS,
  });
  if (result.success) return result.stdout;
  if (result.exitCode === 128) return null;
  throw new Error(`git ${args[0]} failed (exit ${result.exitCode}): ${String(result.stderr)}`);
}

export function readDiff({ mergeCommit }: ReplayTarget): string | null {
  const diff = git([
    "diff-tree",
    "-p",
    "-M",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    "--src-prefix=a/",
    "--dst-prefix=b/",
    `${mergeCommit}^1`,
    mergeCommit,
    "--",
    ":(top)",
    ...EXCLUDED_FILES.map((pattern) => `:(top,exclude,glob)${pattern}`),
  ]);
  return diff === null ? null : diff.toString("utf8");
}

const TREE_ENTRY_TYPES: Record<string, DirEntryType> = {
  "040000": "dir",
  "120000": "symlink",
  "160000": "submodule",
};

/** Parses `git ls-tree -z`: `<mode> <type> <object>\t<path>`, ended by a null byte. */
export function parseTreeEntries(listing: string): DirEntry[] {
  return listing
    .split("\0")
    .filter((entry) => entry !== "")
    .map((entry) => {
      const path = entry.slice(entry.indexOf("\t") + 1);
      return {
        name: path.slice(path.lastIndexOf("/") + 1),
        type: TREE_ENTRY_TYPES[entry.slice(0, 6)] ?? "file",
      };
    });
}

/** The Reviewer's two file tools, answered from this clone at the merge commit. */
function toolsFor({ mergeCommit }: ReplayTarget): ReviewerToolContext {
  return {
    readFile: async (path) => {
      const content = git(["cat-file", "blob", `${mergeCommit}:${normalizeContentPath(path)}`]);
      if (content === null) return null;
      return content.subarray(0, 8192).includes(0)
        ? { kind: "binary", size: content.length, truncated: false }
        : { kind: "text", content: content.toString("utf8"), truncated: false };
    },
    listDirectory: async (path) => {
      const folder = normalizeContentPath(path);
      const listing = git([
        "--literal-pathspecs",
        "ls-tree",
        "-z",
        mergeCommit,
        ...(folder === "" ? [] : ["--", `${folder}/`]),
      ]);
      const entries = parseTreeEntries(listing?.toString("utf8") ?? "");
      return entries.length === 0 ? null : entries;
    },
  };
}

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

export function folderStore(folder: string): ReplayStore {
  return {
    read: (name) => {
      const path = join(folder, name);
      return existsSync(path) ? readFileSync(path, "utf8") : null;
    },
    write: (name, text) => {
      mkdirSync(folder, { recursive: true });
      const path = join(folder, name);
      writeFileSync(`${path}.part`, text);
      renameSync(`${path}.part`, path);
    },
    list: () => (existsSync(folder) ? readdirSync(folder) : []),
  };
}

export function runStore(label: string): ReplayStore {
  return folderStore(join(RUNS_DIR, checkLabel(label)));
}

export function readCorpus() {
  const text = readFileSync(CORPUS_PATH, "utf8");
  return { rows: loadMissedFaults(text), hash: sha256(text) };
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

// ---------------------------------------------------------------------------
// Titles, bodies and branches
// ---------------------------------------------------------------------------

const pullRequestTextSchema = z.strictObject({
  title: z.string(),
  body: z.string(),
  branchName: z.string(),
  baseBranch: z.string(),
});

const NO_TEXT: PullRequestText = { title: "", body: "", branchName: "", baseBranch: "" };

export type FetchPullRequestText = (prNumber: number) => Promise<PullRequestText>;

/** Reads what the store does not hold yet. Without a way to fetch, or on an error, it is missing. */
export async function readPullRequestTexts(
  targets: readonly ReplayTarget[],
  store: ReplayStore,
  connect: () => Promise<FetchPullRequestText | null>
): Promise<{ texts: Map<number, PullRequestText>; problem: string | null }> {
  const texts = new Map<number, PullRequestText>();
  const toFetch: number[] = [];
  for (const { prNumber } of targets) {
    const kept = store.read(`pr-${prNumber}.json`);
    if (kept === null) toFetch.push(prNumber);
    else texts.set(prNumber, pullRequestTextSchema.parse(JSON.parse(kept)));
  }
  if (toFetch.length === 0) return { texts, problem: null };

  let problem: string | null = null;
  try {
    const fetchText = await connect();
    if (fetchText === null) {
      problem = "no GitHub token (set GITHUB_TOKEN, or github.token in the Minsky configuration)";
    } else {
      for (const prNumber of toFetch) {
        const text = await fetchText(prNumber);
        store.write(`pr-${prNumber}.json`, `${JSON.stringify(text, null, 2)}\n`);
        texts.set(prNumber, text);
      }
    }
  } catch (err: unknown) {
    problem = getLoggableErrorSummary(err);
  }
  return { texts, problem };
}

async function connectToGitHub(): Promise<FetchPullRequestText | null> {
  const token = await resolveGitHubTokenWithConfig();
  if (!token) return null;
  const octokit = new Octokit({ auth: token });
  return async (prNumber) => {
    const { data } = await octokit.rest.pulls.get({
      owner: OWNER,
      repo: REPO,
      pull_number: prNumber,
      request: { signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS) },
    });
    return {
      title: data.title,
      body: data.body ?? "",
      branchName: data.head.ref,
      baseBranch: data.base.ref,
    };
  };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

/** Returns the exit code. The model call is a parameter so that a test never reaches a model. */
export async function replayMissedFaults(
  argv: readonly string[],
  callReviewerFn: CallReviewerFn = callReviewer
): Promise<number> {
  const args = parseReplayArgs(argv);
  const config = replayConfig(args);
  const refusal = refuseConfiguration(config);
  if (refusal !== null) throw new Error(refusal);

  const corpus = readCorpus();
  const all = replayTargets(corpus.rows);
  const unknown = args.only.filter((pr) => !all.some((target) => target.prNumber === pr));
  if (unknown.length > 0) throw new Error(`Not in the corpus: ${unknown.join(", ")}`);
  const targets = all.filter((t) => args.only.length === 0 || args.only.includes(t.prNumber));

  const { texts, problem } = await readPullRequestTexts(
    targets,
    folderStore(PULL_REQUESTS_DIR),
    connectToGitHub
  );
  const missing = targets.filter((target) => !texts.has(target.prNumber)).length;
  if (missing > 0) {
    const message = `Title, body and branch are missing for ${missing} pull requests: ${problem}`;
    if (args.execute) throw new Error(message);
    console.log(`${message}\nThe token estimate leaves them out.\n`);
  }

  const store = args.label === undefined ? undefined : runStore(args.label);
  const plan = planReplay({
    targets,
    diffOf: readDiff,
    textOf: (target) => texts.get(target.prNumber) ?? NO_TEXT,
    store,
    limit: args.limit,
    maxPromptTokens: args.maxPromptTokens,
  });
  console.log(formatPlan(plan));

  if (!args.execute || store === undefined || args.label === undefined) {
    console.log("\nNo model was called. Add --label, --model and --execute to run the reviews.");
    return 0;
  }

  openRun(store, {
    version: REPLAY_RESULT_VERSION,
    label: args.label,
    provider: args.provider,
    model: config.providerModel,
    effort: args.effort,
    corpusHash: corpus.hash,
    promptHash: sha256(fixedPromptText()),
    startedAt: new Date().toISOString(),
  });
  const outcome = await runReplay({
    plan,
    config,
    store,
    toolsFor,
    callReviewerFn,
    report: (line) => console.log(line),
  });
  console.log(`\n${formatScore(scoreReplay(corpus.rows, readReviewResults(store)))}`);
  return outcome.failed > 0 ? 1 : 0;
}

if (import.meta.main) {
  replayMissedFaults(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err: unknown) => {
      console.error(getLoggableErrorSummary(err));
      process.exit(1);
    }
  );
}
