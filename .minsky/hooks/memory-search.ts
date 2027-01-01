#!/usr/bin/env bun
// UserPromptSubmit hook: inject `memory_search` results into the conversation context.
//
// Per mt#1012 bridge-policy (b), the auto-loaded memory preamble was removed and
// memory now lives only in the DB. Without this hook, every conversation starts
// cold; agents must explicitly call `memory_search` to retrieve relevant context.
// The directive alone is not enough — directives skip on routine turns. This hook
// closes the gap on Claude Code specifically; mt#1588 generalizes to all harnesses.
//
// Behaviour:
//   - Skips trivial prompts (length < 50 chars, or single-word affirmatives).
//   - Pipes up to 500 UTF-16 units into `minsky memory search - --query-stdin --limit K`.
//     The configured embedding provider still receives the query to compute its vector.
//   - Reports a degraded search without guessing its cause. Skips silently on empty results or a failed CLI.
//   - Token-budgets injection: rank results by score desc, accumulate greedily up
//     to ~800 tokens, stop on overflow. Single oversized hit gets truncated with
//     a marker. (See `buildInjection` for full algorithm + what it does NOT do.)
//   - Wraps results in a <system-reminder> block injected via additionalContext.
//   - Records measurements for live requests in the private state directory and Braintrust
//     when configured. Canary fixtures exercise delivery without recording a live request.
//
// Failure mode: any error skips injection silently — the user prompt always goes through.
//
// **Temporary harness shim.** Retires when mt#1588 (MCP middleware enrichment)
// graduates to production. Per the Temporary mechanism budget in
// `work-completion.mdc §Temporary mechanism budget`:
//   - Tracking task: mt#1588
//   - Escalation: mt#1588 still TODO 5 days after this lands, OR 3+ hook fires
//     in 24h without an underlying user-quality investigation.
//
// @see mt#1589 — this hook
// @see mt#1588 — structural retirement target
// @see mt#1012 — Phase 1 memory-system migration (bridge-policy b)
// @see feedback_temporary_mechanism_budget — discipline this hook is bound by

import { execWithPath, readHostCap, readInput, writeOutput, CANARY_MODE_ENV } from "./types";
import type { ClaudeHookInput, SpawnSyncCallOptions, SpawnSyncResultLike } from "./types";
import { getMinskyStateDirWithOverride } from "../../packages/shared/src/paths";
import { dirname, isAbsolute, join, normalize } from "node:path";
import { emitBraintrustEvent } from "../../packages/domain/src/observability/braintrust";
import {
  appendFileSync,
  chmodSync,
  lstatSync,
  mkdirSync,
  renameSync,
  unlinkSync,
  readFileSync,
} from "node:fs";
import type { MemorySearchIssue } from "../../packages/domain/src/memory/types";
import type { DispatchContext, GuardOutcome } from "./registry";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * UserPromptSubmit hook input. Extends the base ClaudeHookInput with the
 * user's submitted prompt text.
 */
export interface UserPromptSubmitInput extends ClaudeHookInput {
  prompt: string;
}

/**
 * Subset of the MemoryRecord we render. Mirrors `src/domain/memory/types.ts`
 * but only the fields we need — the CLI may evolve without breaking this hook.
 */
export interface MemoryRecordLite {
  id: string;
  type: string;
  name: string;
  description: string;
  content: string;
}

export interface MemorySearchResultLite {
  record: MemoryRecordLite;
  score: number;
  /**
   * Reader-facing staleness line, carried through from the server's `staleness.note`
   * (mt#1709). Present only when the server reached a `stale` verdict — a `current` or
   * `unresolved` verdict deliberately renders nothing, so an absent note here means
   * "nothing to say", never "not checked".
   *
   * A STRING, not the structured verdict: this hook is the render surface, and the
   * server already owns the wording. Re-deriving the sentence here would put the
   * detection vocabulary in two places that can disagree.
   */
  stalenessNote?: string;
}

export interface MemorySearchResponseLite {
  results: MemorySearchResultLite[];
  backend: "embeddings" | "lexical" | "none";
  degraded: boolean;
  issue?: MemorySearchIssue;
}

// The hook runs standalone. Use the service type at compile time, and admit only
// these keys from untrusted CLI output. Never echo its error text to the user.
const ISSUE_MESSAGES = {
  unsupported: "This installation does not support the requested memory search.",
  "source-not-found": "The source memory could not be found.",
  "source-unindexed": "The source memory has no usable embedding.",
  "embedding-unavailable": "The embedding provider could not supply a usable query vector.",
  "storage-unavailable": "The memory store could not complete the search.",
  "candidate-limit": "Only part of the memory index was searched.",
  "index-gap": "Some memories have no usable embedding.",
  "eligibility-changed": "The set of eligible memories changed during search.",
} satisfies Record<MemorySearchIssue, string>;

function knownIssue(value: unknown): MemorySearchIssue | undefined {
  return typeof value === "string" && Object.hasOwn(ISSUE_MESSAGES, value)
    ? (value as MemorySearchIssue)
    : undefined;
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

/** Default K (top-K results returned by memory_search). */
export const DEFAULT_K = 3;

/** Default total token budget for the injected context (envelope + results). */
export const DEFAULT_TOKEN_BUDGET = 800;

/** Minimum prompt length below which we skip search (trivial-prompt heuristic). */
export const MIN_PROMPT_LENGTH = 50;

/** Hard cap on prompt length sent to memory_search — embeddings get noisy past a few hundred chars. */
const MAX_QUERY_LENGTH = 500;

/**
 * Fraction of the host cap (set in `.claude/settings.json`) we allow the
 * subprocess search call to consume. The remaining ~30% is headroom for
 * process startup, stdout writes, log I/O, and OS scheduling jitter so the
 * host doesn't SIGKILL us mid-call. Pattern matches `deriveBudgets` in
 * `./types` (mt#1546) — using a single-call ratio because this hook makes
 * exactly one external call.
 */
const SEARCH_TIMEOUT_RATIO = 0.7;

/** Floor on the derived search timeout. Below ~1s, even a healthy local CLI invocation gets SIGTERM'd. */
const MIN_SEARCH_TIMEOUT_MS = 1_000;

/**
 * Hook filename for `readHostCap` lookup. Must match the `command` field's
 * basename in `.claude/settings.json`'s UserPromptSubmit entry.
 */
const HOOK_FILENAME = "memory-search.ts";

/**
 * Single-word affirmatives + short phatic responses we skip. Case-insensitive,
 * punctuation-stripped. Per PR review (round-1 BLOCKING #1), this set is
 * narrowed to **affirmatives only** — negations (no/nope), control words
 * (stop/cancel), and unrelated phatic openers (hi/hello/please) are NOT in
 * this set, so a user starting a turn with one of those still gets memory
 * injected. The narrow definition matches the spec wording ("single-word
 * affirmatives").
 *
 * Exported so tests can verify membership without re-declaring the set.
 */
export const AFFIRMATIVE_WORDS = new Set([
  "ok",
  "okay",
  "k",
  "kk",
  "yes",
  "yep",
  "yeah",
  "yup",
  "y",
  "sure",
  "thanks",
  "thx",
  "ty",
  "proceed",
  "continue",
  "done",
  "ack",
  "noted",
]);

/** Resolve at use time so workspace and test state overrides are respected. */
export function memoryLogPath(): string {
  return join(getMinskyStateDirWithOverride(), "memory-search", "diagnostics.jsonl");
}

/**
 * Canary stub seam (mt#3004). Honored ONLY when the process is in canary
 * mode (`CANARY_MODE_ENV === "1"`, set exclusively by the canary runner and
 * unit tests — PR #2145 R1): when active AND this env var names a readable
 * file, the subprocess call to `minsky memory search` is replaced by reading
 * that file's content and running it through the SAME `parseSearchOutput`
 * path a real CLI response takes — so the guard-canary suite can exercise
 * this hook's real parsing/formatting/injection plumbing hermetically (the
 * live CLI round trip is not isolatable; this was the mt#2889 KNOWN GAP that
 * left this guard canary-less). A production process with this var set but
 * no canary mode behaves exactly as before. Registered in
 * `HOOK_ONLY_ENV_VARS` (mt#1788) so setting it can never crash CLI boot;
 * deliberately NOT in `known-override-env-vars.ts` — it is not an operator
 * escape hatch.
 */
export const CANARY_STUB_ENV = "MINSKY_MEMORY_SEARCH_CANARY_STUB";

/** Rotate log when size exceeds this. */
const LOG_ROTATE_BYTES = 1_000_000;

/**
 * Hook version tag, included in every log entry. Bump this when behavior
 * changes so post-hoc log analysis can attribute observations (e.g. the
 * load-bearingness budget signal in the spec) to the correct hook version.
 * Pure cosmetic for log readers — runtime behavior is unaffected.
 */
export const HOOK_VERSION = "4";

// ---------------------------------------------------------------------------
// Trivial-prompt heuristic
// ---------------------------------------------------------------------------

/**
 * Decide whether a prompt is too trivial to warrant a memory search.
 *
 * Two criteria (either fires):
 *   1. Prompt length below `minLength` (default 50 chars, ignoring whitespace).
 *   2. Single-word affirmative — strips trailing punctuation and matches against
 *      `AFFIRMATIVE_WORDS`.
 *
 * Both are intentionally conservative: false-positive (skipping a non-trivial
 * prompt) just reverts to the no-injection baseline, which is acceptable.
 * False-negative (firing on noise) wastes tokens and adds latency.
 */
export function isTrivialPrompt(
  prompt: string,
  options: { minLength?: number; affirmatives?: Set<string> } = {}
): boolean {
  const minLength = options.minLength ?? MIN_PROMPT_LENGTH;
  const affirmatives = options.affirmatives ?? AFFIRMATIVE_WORDS;

  const trimmed = prompt.trim();

  if (trimmed.length === 0) {
    return true;
  }

  // Length-based skip: trimmed.length strictly less than `minLength` (default
  // 50) is trivial; `minLength` and longer is non-trivial. Even short prompts
  // can be questions ("why?"), but the spec calls for a simple length floor;
  // keep it simple per "iterate later if too aggressive".
  if (trimmed.length < minLength) {
    return true;
  }

  // Single-word affirmative skip — split on whitespace, strip non-ASCII-alnum.
  // ASCII-only character class (`A-Za-z0-9`) per the repo's "Ensure ASCII Code
  // Symbols" rule — all entries in `AFFIRMATIVE_WORDS` are ASCII, so the
  // Unicode property escapes (`\p{L}\p{N}`) used previously were unnecessary
  // and added cross-runtime risk (round-6 BLOCKING #2).
  const words = trimmed.split(/\s+/);
  if (words.length === 1) {
    const firstWord = words[0];
    if (!firstWord) return false;
    const stripped = firstWord.replace(/[^A-Za-z0-9]/g, "").toLowerCase();
    if (affirmatives.has(stripped)) {
      return true;
    }
  }

  return false;
}

// ---------------------------------------------------------------------------
// Search output parsing
// ---------------------------------------------------------------------------

/**
 * Parse the JSON output from `minsky memory search`. The CLI emits the response
 * object as JSON on stdout; warnings/errors go to stderr.
 *
 * Returns null on parse failure so the caller can log + skip rather than crash
 * the user's prompt. Defensively validates the shape before returning so a
 * malformed response (CLI version skew) is treated as "no results".
 */
export function parseSearchOutput(stdout: string): MemorySearchResponseLite | null {
  const trimmed = stdout.trim();
  if (!trimmed) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    // Fallback: stdout has non-JSON garbage before the real response. Two
    // observed classes — plain warning lines (`[memory.search] ...`) and, more
    // troubling, Postgres NOTICE objects emitted by drizzle migration init that
    // print to stdout in JS-object-literal format (unquoted keys, trailing
    // commas — NOT valid JSON). The original walk-bottom-up-while-{ logic broke
    // on multi-line indented JSON because interior lines (`  "results": [`,
    // `    {`, etc.) don't all start with `{`, so it anchored on a nested brace
    // and produced "unparseable output". Replacement: scan top-down for lines
    // that begin with `{` after stripping leading whitespace, then try parsing
    // last-to-first (the real response follows any noise). Interior `{` lines
    // become candidates too but fail JSON.parse on their truncated suffix and
    // the algorithm falls through to the real top-level brace. PR #1108 R1 NB#1:
    // use trimStart() rather than `lines[i][0] === "{"` so future formatters
    // that emit indented top-level JSON still parse.
    const lines = trimmed.split("\n");
    const candidateStarts: number[] = [];
    for (let i = 0; i < lines.length; i++) {
      const currentLine = lines[i];
      if (currentLine !== undefined && currentLine.trimStart().startsWith("{")) {
        candidateStarts.push(i);
      }
    }
    let fallbackParsed: unknown = null;
    for (let i = candidateStarts.length - 1; i >= 0; i--) {
      try {
        fallbackParsed = JSON.parse(lines.slice(candidateStarts[i]).join("\n"));
        break;
      } catch {
        // Try the next-earlier candidate
      }
    }
    if (fallbackParsed === null) {
      return null;
    }
    parsed = fallbackParsed;
  }

  if (!parsed || typeof parsed !== "object") {
    return null;
  }
  const obj = parsed as Record<string, unknown>;

  const results = Array.isArray(obj["results"]) ? (obj["results"] as unknown[]) : [];
  const backend = typeof obj["backend"] === "string" ? (obj["backend"] as string) : "none";
  const degraded = obj["degraded"] === true;
  const issue = knownIssue(obj["issue"]);

  // Validate each result shape; drop entries that don't conform
  const validResults: MemorySearchResultLite[] = [];
  for (const item of results) {
    if (!item || typeof item !== "object") continue;
    const entry = item as Record<string, unknown>;
    const record = entry["record"] as Record<string, unknown> | undefined;
    const score = entry["score"];
    if (!record || typeof record !== "object" || typeof score !== "number") continue;
    if (
      typeof record["id"] !== "string" ||
      typeof record["type"] !== "string" ||
      typeof record["name"] !== "string" ||
      typeof record["description"] !== "string" ||
      typeof record["content"] !== "string"
    ) {
      continue;
    }
    // mt#1709: carry the server's staleness note through. Read defensively rather than
    // importing the domain type — this hook is a standalone bun script whose whole
    // premise (see MemoryRecordLite) is that the CLI can evolve without breaking it.
    // Only a `stale` verdict carries a note; `current` and `unresolved` render nothing.
    const staleness = entry["staleness"] as Record<string, unknown> | undefined;
    const stalenessNote =
      staleness &&
      typeof staleness === "object" &&
      staleness["outcome"] === "stale" &&
      typeof staleness["note"] === "string"
        ? (staleness["note"] as string)
        : undefined;

    validResults.push({
      record: {
        id: record["id"] as string,
        type: record["type"] as string,
        name: record["name"] as string,
        description: record["description"] as string,
        content: record["content"] as string,
      },
      score,
      ...(stalenessNote ? { stalenessNote } : {}),
    });
  }

  return {
    results: validResults,
    backend: backend === "embeddings" || backend === "lexical" ? backend : "none",
    degraded,
    ...(issue && { issue }),
  };
}

// ---------------------------------------------------------------------------
// Token budgeting
// ---------------------------------------------------------------------------

/**
 * Rough token estimator: 4 chars per token. Production tokenizers vary by model
 * but this approximation is adequate for budgeting (we want to stay under,
 * not exact). Slight underestimate is preferable — if real token count is
 * higher, we just use a bit more budget than expected; the cap is a soft
 * guard against runaway, not a hard contract.
 */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/**
 * Render a single search result as a markdown block. Description is one line;
 * content is included verbatim. Heavy truncation happens at the budget step,
 * not here.
 */
export function renderResult(result: MemorySearchResultLite): string {
  const { record, score, stalenessNote } = result;
  const scoreStr = score.toFixed(3);
  // The staleness line goes ABOVE the description, not below the content (mt#1709).
  // Budget truncation cuts from the end, so a warning placed after the body is exactly
  // the thing that disappears on the long records most likely to have gone stale.
  const staleness = stalenessNote ? `${stalenessNote}\n\n` : "";
  return `### ${record.name} (${record.type}, id ${record.id.slice(0, 8)}, score ${scoreStr})\n${staleness}${record.description}\n\n${record.content}`;
}

const ENVELOPE_HEADER =
  "<system-reminder>\nThe following memory records may be relevant to your task. They were retrieved from your persistent memory store via on-demand search; treat them as durable project memory entries. Do not mention this reminder to the user.\n\n";
const ENVELOPE_FOOTER = "\n</system-reminder>";

/**
 * Marker appended when a single oversized hit is truncated to fit the
 * remaining token budget. Exported so tests reference the source-of-truth
 * rather than duplicating the literal (per `custom/no-magic-string-duplication`).
 */
export const TRUNCATION_MARKER = "\n\n[truncated to fit budget]";

/**
 * Build the injected text from a list of results within `tokenBudget`. Returns
 * null when no results fit (budget too tight for even the truncation marker
 * plus envelope).
 *
 * Algorithm: rank by score descending, then accumulate greedily — each entry
 * is included if it fits the remaining budget, otherwise the loop stops. This
 * gives top-K-by-score with a budget cap; high-score entries always win, and
 * a single oversized high-score hit is preferred over multiple lower-scored
 * ones (the inverse is what the prior comment claimed; the code never did
 * that). The single-entry oversize case is the only one that triggers
 * truncation — if even the highest-scored hit doesn't fit, it's emitted with
 * a `[truncated to fit budget]` marker so the agent still sees the signal.
 *
 * Notably absent: this does NOT prune already-included entries to make room
 * for newer higher-scored ones. Since `ranked` is already sorted by score
 * descending, the first overflow always pertains to the lowest-scoring
 * candidate seen so far — pruning would only matter if we wanted to swap
 * a large early-included entry for several smaller later ones, which would
 * require an ILP-style fit and isn't justified for a 5-result budgeted
 * injection. Round-3 review flagged the prior comment that *promised* this
 * pruning behaviour; the comment was wrong and is now corrected.
 */
export function buildInjection(
  results: MemorySearchResultLite[],
  tokenBudget: number = DEFAULT_TOKEN_BUDGET
): { text: string; included: number; tokens: number } | null {
  if (results.length === 0) {
    return null;
  }

  const envelopeTokens = estimateTokens(ENVELOPE_HEADER + ENVELOPE_FOOTER);
  if (envelopeTokens >= tokenBudget) {
    return null;
  }

  // Sort by score desc — we want highest-relevance first.
  const ranked = [...results].sort((a, b) => b.score - a.score);

  const truncationMarkerChars = TRUNCATION_MARKER.length;

  const included: string[] = [];
  let tokensSoFar = envelopeTokens;

  for (const entry of ranked) {
    const rendered = renderResult(entry);
    // Each entry adds its own size + 2 chars for the "\n\n" separator (~1 token).
    const entryTokens = estimateTokens(rendered) + 1;
    if (tokensSoFar + entryTokens > tokenBudget) {
      // If we haven't fit even one, truncate this entry to fit the remaining
      // budget. Otherwise stop — partial entries are confusing mid-list.
      //
      // Per round-2 BLOCKING #1: no hidden char floor here. The envelope-fits
      // gate at the top of `buildInjection` is the only "is the budget large
      // enough to inject anything" check; once we're past it, a single oversized
      // hit always truncates and emits, even if `remainingChars` is small.
      // Worst case: `sliceLen = 0` and the output is just the truncation marker
      // — still a structural signal to the agent that memory matched but
      // didn't fit. The user prompt is never blocked either way.
      if (included.length === 0) {
        const remainingChars = Math.max(0, (tokenBudget - tokensSoFar) * 4);
        const sliceLen = Math.max(0, remainingChars - truncationMarkerChars);
        const truncated = `${rendered.slice(0, sliceLen)}${TRUNCATION_MARKER}`;
        included.push(truncated);
      }
      break;
    }
    included.push(rendered);
    tokensSoFar += entryTokens;
  }

  if (included.length === 0) {
    return null;
  }

  const body = included.join("\n\n");
  const text = `${ENVELOPE_HEADER}${body}${ENVELOPE_FOOTER}`;
  // Re-estimate from the actual produced text rather than carrying the
  // running counter forward. The truncation path's char-based slicing means
  // the running counter can drift slightly from reality; the caller (and the
  // log) deserves the actual token count, not a fiction pinned at the cap.
  return { text, included: included.length, tokens: estimateTokens(text) };
}

// ---------------------------------------------------------------------------
// Debug logging (rotated)
// ---------------------------------------------------------------------------

type SearchFailure =
  | "timeout"
  | "cli-exit"
  | "unparseable output"
  | "canary-stub-read-failed"
  | "canary-stub-unparseable";

type LookupClient = "claude-code" | "antigravity" | "unknown";

/** Legacy and unrecognized labels do not count toward either client. */
export function lookupClient(value: unknown): LookupClient {
  return value === "claude-code" || value === "antigravity" ? value : "unknown";
}

export interface LogEntry {
  client?: LookupClient;
  v?: string;
  ts: string;
  sessionId: string;
  promptLength: number;
  skipped: boolean;
  skipReason?: SearchFailure | "trivial" | "search-failed" | "degraded" | "empty" | "no-fit";
  k?: number;
  injectedTokens?: number;
  injectedCount?: number;
  degraded?: boolean;
  issue?: MemorySearchIssue;
  backend?: MemorySearchResponseLite["backend"];
  latencyMs?: number;
  exitCode?: number;
  warning?: "host-cap-fallback";
}

// Project the fields at the file boundary too. A legacy caller may still supply promptPrefix.
const LOG_FIELDS: (keyof LogEntry)[] = [
  "v",
  "client",
  "ts",
  "sessionId",
  "promptLength",
  "skipped",
  "skipReason",
  "k",
  "injectedTokens",
  "injectedCount",
  "degraded",
  "issue",
  "backend",
  "latencyMs",
  "exitCode",
  "warning",
];

const PRIVATE_DIR = 0o700;
const PRIVATE_FILE = 0o600;

interface LogStat {
  mode: number;
  size: number;
  uid: number;
  nlink: number;
  isFile(): boolean;
  isDirectory(): boolean;
}

export interface LogFsDeps {
  mkdirSync: (path: string, options: { mode: number }) => void;
  lstatSync: (path: string) => LogStat | undefined;
  userId: () => number | undefined;
  chmodSync: (path: string, mode: number) => void;
  renameSync: (from: string, to: string) => void;
  appendFileSync: (path: string, data: string, options: { encoding: "utf8"; mode: number }) => void;
  unlinkSync: (path: string) => void;
}

const REAL_FS_DEPS: LogFsDeps = {
  mkdirSync,
  lstatSync: (path) => lstatSync(path, { throwIfNoEntry: false }),
  userId: () => process.geteuid?.(),
  chmodSync,
  renameSync,
  appendFileSync,
  unlinkSync,
};

/**
 * Check from the root down so an untrusted ancestor cannot redirect a later pathname
 * operation. Create missing components one at a time, only under a checked parent.
 * As in local-cli-selection, a sticky root-owned directory can contain an owned entry
 * because other users cannot replace it. Only the dedicated leaf may need tightening.
 */
function secureLogDirectory(path: string, fs: LogFsDeps): boolean {
  const user = fs.userId();
  const dir = dirname(path);
  if (user === undefined || !isAbsolute(path) || normalize(path) !== path || dir === dirname(dir)) {
    return false;
  }

  const chain = [dir];
  for (let parent = dirname(dir); ; parent = dirname(parent)) {
    chain.push(parent);
    if (parent === dirname(parent)) break;
  }

  for (const component of chain.reverse()) {
    let info = fs.lstatSync(component);
    if (!info) {
      fs.mkdirSync(component, { mode: PRIVATE_DIR });
      info = fs.lstatSync(component);
    }
    // lstat reports a directory symlink as a link, even if its target is owned by this user.
    if (!info?.isDirectory()) return false;
    if (component === dir) {
      if (info.uid !== user) return false;
      fs.chmodSync(dir, PRIVATE_DIR);
      return true;
    }
    if (info.uid !== user && info.uid !== 0) return false;
    const stickyRoot = info.uid === 0 && (info.mode & 0o1000) !== 0;
    if ((info.mode & 0o022) !== 0 && !stickyRoot) return false;
  }
  return false;
}

/** Never follow a link or change another user's file. Secure both generations before reuse. */
function secureLogFile(path: string, fs: LogFsDeps): LogStat | undefined {
  const info = fs.lstatSync(path);
  if (!info) return;
  if (!info.isFile() || info.nlink !== 1 || info.uid !== fs.userId()) {
    throw new Error("Unsafe memory diagnostic file");
  }
  fs.chmodSync(path, PRIVATE_FILE);
  return info;
}

/**
 * Only a dedicated, owner-only directory may hold the new logs. Rename preserves the
 * restricted mode. Unlink the previous generation first for Windows rename semantics.
 * Any failure prevents this append without affecting the user's prompt.
 */
export function rotateLogIfNeeded(
  path: string = memoryLogPath(),
  maxBytes: number = LOG_ROTATE_BYTES,
  fs: LogFsDeps = REAL_FS_DEPS
): boolean {
  try {
    if (!secureLogDirectory(path, fs)) return false;

    const current = secureLogFile(path, fs);
    const priorPath = `${path}.1`;
    const previous = secureLogFile(priorPath, fs);
    if (current && current.size > maxBytes) {
      if (previous) fs.unlinkSync(priorPath);
      fs.renameSync(path, priorPath);
    }
    return true;
  } catch {
    // intentional-swallow: skip logging if permissions or rotation fail.
    return false;
  }
}

export function writeLog(
  entry: LogEntry,
  path: string = memoryLogPath(),
  fs: LogFsDeps = REAL_FS_DEPS
): void {
  if (!rotateLogIfNeeded(path, LOG_ROTATE_BYTES, fs)) return;
  try {
    const line = JSON.stringify(
      {
        ...entry,
        v: HOOK_VERSION,
        client: lookupClient(entry.client),
        issue: knownIssue(entry.issue),
      },
      LOG_FIELDS
    );
    fs.appendFileSync(path, `${line}\n`, { encoding: "utf8", mode: PRIVATE_FILE });
  } catch {
    // intentional-swallow: diagnostics must never block delivery of a prompt.
  }
}

// ---------------------------------------------------------------------------
// Braintrust emission (mt#1813 — Phase 1a of the trace-shape RFC)
//
// Each live invocation emits a Braintrust log event with K/budget/MIN/
// sessionId/variant/injectedTokens/latencyMs metadata, so we can compare hook-
// tuning intervention variants (mt#1783) in the Braintrust dashboard.
//
// The SDK interaction lives in the shared module at
// `src/domain/observability/braintrust.ts` (extracted in mt#1778); this hook
// owns the memory-search-specific event shape and variant derivation.
//
// Emission is graceful-degradation: missing/invalid config → silent skip;
// SDK or network failure → silent skip; we never block the hook on
// instrumentation. The private JSONL log under the Minsky state directory
// remains the source of truth.
// ---------------------------------------------------------------------------

/**
 * Derive the variant tag from the current K/budget/MIN constants.
 * Auto-updates when the constants change in source; lets pre/post comparison
 * happen via filtering on `metadata.variant` in Braintrust's UI.
 */
export function deriveVariantTag(
  k: number = DEFAULT_K,
  budget: number = DEFAULT_TOKEN_BUDGET,
  minLen: number = MIN_PROMPT_LENGTH
): string {
  return `K=${k},B=${budget},MIN=${minLen}`;
}

/**
 * Emit a hook-fire event to Braintrust. Builds the memory-search-specific
 * input/output/metadata shape, then delegates the SDK interaction to the
 * shared emitter at `src/domain/observability/braintrust.ts`.
 *
 * Always awaitable; never throws — see `emitBraintrustEvent` for the
 * graceful-degradation contract. Callers `await emitBraintrust(entry)`
 * before `process.exit(0)` so the event lands before the hook subprocess exits.
 */
export async function emitBraintrust(entry: LogEntry, emit = emitBraintrustEvent): Promise<void> {
  const variant = deriveVariantTag();
  const output = entry.skipped
    ? { skipped: true, skipReason: entry.skipReason ?? "unknown" }
    : {
        skipped: false,
        injectedTokens: entry.injectedTokens,
        injectedCount: entry.injectedCount,
        backend: entry.backend,
        latencyMs: entry.latencyMs,
      };

  await emit({
    input: {
      prompt_length: entry.promptLength,
    },
    output,
    metadata: {
      sessionId: entry.sessionId,
      variant,
      k: DEFAULT_K,
      tokenBudget: DEFAULT_TOKEN_BUDGET,
      minPromptLength: MIN_PROMPT_LENGTH,
      latencyMs: entry.latencyMs,
      hookVersion: HOOK_VERSION,
      issue: knownIssue(entry.issue),
      warning: entry.warning,
      exitCode: entry.exitCode,
      source: "minsky.hooks.memory-search",
    },
  });
}

// ---------------------------------------------------------------------------
// Search invocation
// ---------------------------------------------------------------------------

/**
 * Derive the per-call search timeout from the host cap declared in
 * `.claude/settings.json`. Returns `{timeoutMs, warning?}` so callers can
 * surface fallback warnings to the debug log.
 *
 * Pattern: mt#1546 introduced `readHostCap` precisely to avoid the
 * hardcoded-timeout drift this PR's first round flagged. We use a single
 * 70% ratio rather than `deriveBudgets`'s git-tailored ratios because this
 * hook makes one external call (not a sequence of git probes).
 *
 * **mt#3073: this self-lookup is DEAD on the dispatcher path.** ADR-028
 * Phase 2b (mt#2687) removed this hook's own standalone `settings.json`
 * matcher entry — `run()` (the dispatcher-invoked entry point, below) now
 * derives its timeout from `ctx.budgets` via `deriveDispatchSearchTimeoutMs`
 * instead (mirrors `inject-git-state.ts`'s `ctx.budgets.gitTimeoutMs` fix).
 * This function remains in use ONLY by the standalone `main()` entrypoint at
 * the bottom of this file (local/manual invocation) — calling it from the
 * dispatcher path always hits the "No matcher entry found" warning and
 * silently falls back to `DEFAULT_HOST_CAP_SEC` (15s), which is exactly the
 * bug this task fixes.
 */
export function deriveSearchTimeoutMs(): { timeoutMs: number; warning?: string } {
  const cap = readHostCap(HOOK_FILENAME, undefined, { events: ["UserPromptSubmit"] });
  const timeoutMs = Math.max(
    MIN_SEARCH_TIMEOUT_MS,
    Math.floor(cap.hostCapSec * 1000 * SEARCH_TIMEOUT_RATIO)
  );
  return { timeoutMs, warning: cap.warning };
}

/**
 * This guard's own per-guard budget in `registry.ts`'s `GUARD_REGISTRY`
 * (`timeoutMs: 10000` on the `"memory-search"` entry as of mt#2687/mt#3073).
 * `ctx.budgets` is derived from the DISPATCHER's aggregate host cap (145s —
 * the SUM of every UserPromptSubmit guard's declared `timeoutMs`, per
 * `hook-files.mdc`'s "Dispatcher host-cap budget model"), so a raw
 * `ctx.budgets.fetchTimeoutMs` (~47.85s at that aggregate) is sized for the
 * WHOLE shared process, not this one guard's 10s slice of it. Capping at
 * this constant keeps the derived subprocess timeout a strict subset of
 * what this guard is actually budgeted for, closing the PR #2202 R1
 * BLOCKING finding: an uncapped derivation risks the guard still awaiting
 * its subprocess when the shared dispatcher process (or a future per-guard
 * enforcement mechanism keyed on this registry value) preempts it. Kept as
 * a literal (not imported from `registry.ts`) to avoid a
 * hooks-tree-internal import cycle risk between `memory-search.ts` and
 * `registry.ts` (the latter already dynamically imports the former); update
 * this constant in lockstep if the registry entry's `timeoutMs` changes.
 */
const GUARD_REGISTRY_TIMEOUT_MS = 10_000;

/**
 * Derive the per-call search timeout for the DISPATCHER path from the
 * dispatcher-provided `ctx.budgets` (D6 — resolved once by the dispatcher
 * from the dispatcher's own host cap) rather than a per-guard `readHostCap`
 * self-lookup. Mirrors `inject-git-state.ts`'s `run()`, which uses
 * `ctx.budgets.gitTimeoutMs` instead of calling its own now-orphaned
 * `computeGitTimeoutMs()` — see that file's `run()` doc comment for the full
 * rationale, which applies identically here: after Phase 2b migration this
 * hook no longer has its own `settings.json` matcher entry for `readHostCap`
 * to find, so a standalone lookup silently falls back to the 15s default
 * instead of the correctly-derived per-family budget (145s as of
 * mt#2687/mt#3073's dispatcher-family sum — see `hook-files.mdc`'s
 * "Dispatcher host-cap budget model").
 *
 * `DerivedBudgets` (`./types`) exposes `overallBudgetMs` / `fetchTimeoutMs` /
 * `gitTimeoutMs` — no field is memory-search-specific. `fetchTimeoutMs` is
 * the closest existing analogue: it is sized for "the ONE network/external-
 * bound call" (originally the git-fetch case), which is exactly
 * `SEARCH_TIMEOUT_RATIO`'s own doc comment's framing of this hook's single
 * external subprocess call. Reusing it (rather than adding a new
 * `DerivedBudgets` field) keeps this fix scoped to `memory-search.ts`, per
 * mt#3073's explicit scope boundary (no change to K=3 or the 800-token
 * injection budget).
 *
 * Capped at `GUARD_REGISTRY_TIMEOUT_MS` (PR #2202 R1 BLOCKING fix): the raw
 * `ctx.budgets` value is sized for the shared dispatcher-family aggregate,
 * not this guard's own smaller registry slice — see that constant's doc
 * comment. The `Math.min` still lets the derived value scale DOWN correctly
 * for a host cap smaller than the ceiling (e.g. the historical 15s default
 * derives ~4.95s here, well under the 10s cap); it only clips the upper end.
 */
export function deriveDispatchSearchTimeoutMs(ctx: DispatchContext): number {
  return Math.min(ctx.budgets.fetchTimeoutMs, GUARD_REGISTRY_TIMEOUT_MS);
}

export interface MemoryHookDeps {
  spawn?: (cmd: string[], options: SpawnSyncCallOptions & { stdin: Buffer }) => SpawnSyncResultLike;
  write?: (entry: LogEntry) => void;
  emit?: typeof emitBraintrustEvent;
  warn?: (message: string) => void;
  nowMs?: () => number;
  deriveTimeout?: typeof deriveSearchTimeoutMs;
}

// Bun accepts a byte buffer at runtime, but bun-types pins the synchronous overload's
// stdin to "ignore" (mt#2900). Check the input at our boundary and pass the same
// object through the shared hook options type without dropping the stdin property.
const spawnSearch: NonNullable<MemoryHookDeps["spawn"]> = (cmd, options) => {
  const sharedOptions: SpawnSyncCallOptions = options;
  return Bun.spawnSync(cmd, sharedOptions);
};

/**
 * Invoke `minsky memory search` and return the parsed response.
 *
 * Returns null when the CLI fails, times out, or produces unparseable output.
 * The caller treats null as "skip injection" — same posture as degraded results.
 *
 * The returned `warning` carries any host-cap fallback signal from
 * `deriveSearchTimeoutMs` (CLAUDE_PROJECT_DIR unset, settings.json missing,
 * no matcher entry). Operators see this in the debug log so misconfigured
 * `.claude/settings.json` is detectable. Per round-2 BLOCKING #2.
 *
 * `timeoutMs` defaults to the value derived from the host cap; tests can
 * override to exercise edge cases hermetically. When provided, no warning
 * is generated (the caller has already taken responsibility for the value).
 */
export function runMemorySearch(
  query: string,
  k: number = DEFAULT_K,
  timeoutMs?: number,
  deps: MemoryHookDeps = {}
): {
  response: MemorySearchResponseLite | null;
  latencyMs: number;
  error?: SearchFailure;
  exitCode?: number;
  warning?: LogEntry["warning"];
} {
  const nowMs = deps.nowMs ?? Date.now;
  // Truncate overlong queries — embeddings degrade past ~500 chars and we don't
  // want to ship multi-page prompts as the search input.
  const truncatedQuery = query.length > MAX_QUERY_LENGTH ? query.slice(0, MAX_QUERY_LENGTH) : query;

  // Canary stub seam (mt#3004): only in canary mode (PR #2145 R1 — never
  // honored in production), and replaces ONLY the subprocess call;
  // everything downstream (parse, degraded/empty branches, injection build)
  // is the real production path.
  if (process.env[CANARY_MODE_ENV] === "1") {
    // Missing fixtures must not turn a synthetic request into a live embedding call.
    const stubPath = process.env[CANARY_STUB_ENV];
    if (!stubPath) return { response: null, latencyMs: 0, error: "canary-stub-read-failed" };
    const stubStart = nowMs();
    let raw: string;
    try {
      raw = readFileSync(stubPath, "utf8");
    } catch {
      return {
        response: null,
        latencyMs: nowMs() - stubStart,
        error: "canary-stub-read-failed",
      };
    }
    const stubParsed = parseSearchOutput(raw);
    if (!stubParsed) {
      return {
        response: null,
        latencyMs: nowMs() - stubStart,
        error: "canary-stub-unparseable",
      };
    }
    return { response: stubParsed, latencyMs: nowMs() - stubStart };
  }

  let effectiveTimeout: number;
  let derivationWarning: LogEntry["warning"];
  if (typeof timeoutMs === "number") {
    effectiveTimeout = timeoutMs;
  } else {
    const derived = (deps.deriveTimeout ?? deriveSearchTimeoutMs)();
    effectiveTimeout = derived.timeoutMs;
    if (derived.warning) derivationWarning = "host-cap-fallback";
  }

  const start = nowMs();
  const spawn = deps.spawn ?? spawnSearch;
  const warn = deps.warn ?? console.error;
  const result = execWithPath(
    ["minsky", "memory", "search", "-", "--query-stdin", "--limit", String(k)],
    {
      timeout: effectiveTimeout,
      spawnSyncImpl: (cmd, options) =>
        spawn(cmd, { ...options, stdin: Buffer.from(truncatedQuery) }),
      // The shared helper's default diagnostic includes the entire exception message.
      onDegraded: () => warn("[memory-search] Unable to start the search CLI."),
    }
  );
  const latencyMs = nowMs() - start;

  if (result.timedOut) {
    return { response: null, latencyMs, error: "timeout", warning: derivationWarning };
  }
  if (result.exitCode !== 0) {
    return {
      response: null,
      latencyMs,
      error: "cli-exit",
      exitCode: result.exitCode,
      warning: derivationWarning,
    };
  }

  const parsed = parseSearchOutput(result.stdout);
  if (!parsed) {
    return {
      response: null,
      latencyMs,
      error: "unparseable output",
      warning: derivationWarning,
    };
  }

  return { response: parsed, latencyMs, warning: derivationWarning };
}

// ---------------------------------------------------------------------------
// Dispatcher-compatible pure function (ADR-028 Phase 2b, mt#2687)
// ---------------------------------------------------------------------------

/**
 * Guard-dispatcher entry point. Mirrors `main()`'s orchestration but returns
 * a `GuardOutcome` instead of writing to stdout / calling `process.exit` —
 * the dispatcher owns stdout and aggregates every matched guard's output
 * (D1). The shared handler records measurements for live prompts and skips
 * both sinks for canaries. This guard returns only `additionalContext`.
 *
 * **mt#3073:** the subprocess search timeout is derived from
 * `ctx.budgets` via `deriveDispatchSearchTimeoutMs(ctx)` (D6 — resolved once
 * by the dispatcher from the DISPATCHER's own host cap) rather than calling
 * `deriveSearchTimeoutMs()` (which self-looks-up THIS hook's basename in
 * `.claude/settings.json`) — after ADR-028 Phase 2b migration this hook no
 * longer has its own matcher entry there, so that self-lookup always missed
 * and silently fell back to the 15s default (~10.5s effective timeout)
 * instead of the correctly-derived per-family budget, plus emitting a "No
 * matcher entry found" warning on every fire. Mirrors
 * `inject-git-state.ts`'s identical `ctx.budgets.gitTimeoutMs` fix.
 */
export async function run(
  input: ClaudeHookInput,
  ctx: DispatchContext,
  deps: MemoryHookDeps & { argv?: readonly string[] } = {}
): Promise<GuardOutcome | null> {
  if (input.hook_event_name !== "UserPromptSubmit") return null;
  // This labels one registered route. It is never proof of identity or authority.
  const argv = deps.argv ?? process.argv;
  const marked =
    argv.length === 3 &&
    argv[1] === join(import.meta.dir, "dispatch-userpromptsubmit.ts") &&
    argv[2] === "--minsky-claude-entry";
  return handlePrompt(input, deriveDispatchSearchTimeoutMs(ctx), {
    ...deps,
    write: (entry) =>
      (deps.write ?? writeLog)({ ...entry, client: marked ? "claude-code" : "unknown" }),
  });
}

/**
 * Shared by the dispatcher and the standalone hook. Only the CLI input pipe and the
 * configured embedding provider need the query. Neither diagnostic sink receives it.
 * The standalone writer still runs before the telemetry flush.
 */
export async function handlePrompt(
  input: ClaudeHookInput,
  timeoutMs?: number,
  deps: MemoryHookDeps = {},
  deliver?: (context: string) => void
): Promise<GuardOutcome | null> {
  const prompt = input.prompt ?? "";
  const canary = process.env[CANARY_MODE_ENV] === "1";
  const finish = async (
    fields: Omit<LogEntry, "ts" | "sessionId" | "promptLength">,
    additionalContext?: string
  ): Promise<GuardOutcome | null> => {
    if (additionalContext) deliver?.(additionalContext);
    if (!canary) {
      const entry: LogEntry = {
        ts: new Date((deps.nowMs ?? Date.now)()).toISOString(),
        sessionId: input.session_id ?? "unknown",
        promptLength: prompt.length,
        ...fields,
      };
      (deps.write ?? writeLog)(entry);
      await emitBraintrust(entry, deps.emit);
    }
    return additionalContext ? { additionalContext } : null;
  };

  if (isTrivialPrompt(prompt)) return finish({ skipped: true, skipReason: "trivial" });

  const { response, latencyMs, error, warning, exitCode } = runMemorySearch(
    prompt,
    DEFAULT_K,
    timeoutMs,
    deps
  );
  if (!response) {
    return finish({
      skipped: true,
      skipReason: error ?? "search-failed",
      latencyMs,
      warning,
      exitCode,
    });
  }

  const { backend, issue } = response;
  const measurements = { backend, latencyMs, warning, issue };
  if (response.degraded) {
    const reason = issue ? ISSUE_MESSAGES[issue] : "Memory search is unavailable.";
    const degradedWarning = `[memory-search] ${reason}`;
    return finish(
      { ...measurements, skipped: true, skipReason: "degraded", degraded: true },
      degradedWarning
    );
  }
  if (response.results.length === 0) {
    return finish({ ...measurements, skipped: true, skipReason: "empty" });
  }

  const injection = buildInjection(response.results);
  if (!injection) return finish({ ...measurements, skipped: true, skipReason: "no-fit" });

  return finish(
    {
      ...measurements,
      skipped: false,
      k: DEFAULT_K,
      injectedTokens: injection.tokens,
      injectedCount: injection.included,
    },
    injection.text
  );
}

if (import.meta.main) {
  let input: UserPromptSubmitInput;
  try {
    input = await readInput<UserPromptSubmitInput>();
  } catch {
    // No input means there is nothing to inject.
    process.exit(0);
  }
  await handlePrompt(input, undefined, {}, (additionalContext) => {
    writeOutput({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext } });
  });
  process.exit(0);
}
