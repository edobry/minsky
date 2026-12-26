// Standalone-creation duplicate probe (mt#2813).
//
// Split out of parallel-work-guard.ts (which was pushing past the
// custom/max-lines 1500-line hard error) — this module is imported by, and
// wired into, that file's `tasks_create` PreToolUse entrypoint.
//
// The duplicate-CHILD matcher in parallel-work-guard.ts (mt#1435/mt#2683)
// only fires when `parent`/`parentTaskId` is set — a standalone (parentless)
// `tasks_create` has no sibling pool to compare against. Evidence this leaves
// a real gap: mt#2734 was filed standalone on 2026-07-10 and turned out to be
// a full duplicate of mt#2351+mt#2407 — caught only by a manual /plan-task
// gate-(g) pass three days later. Fresh evidence (2026-07-16): mt#2887 and
// mt#2888 were filed 4 minutes apart by two independent agents describing the
// SAME incident (a `gh api` 503 breaking session_pr_merge's check-runs query)
// with completely different titles/framing — zero cross-detection until a
// human closed mt#2887 as subsumed.
//
// FAIL-OPEN IS DELIBERATE, AND MUST STAY LOUD (mt#3358 SC4).
// When the probe cannot complete — deadline exceeded, persistence or embeddings
// unavailable — this guard PERMITS the create rather than blocking it. That is the
// correct availability tradeoff: a slow or degraded search must never make task
// creation impossible, and this guard is a backstop under the agent's own manual
// parallel-work sweep (`/plan-task` gate (g)), not the sole line of defence.
//
// The hazard fail-open carries is that "checked, nothing found" and "never looked"
// are indistinguishable from outside. That is why the degraded path below writes
// stderr AND records a guard-health check-skip AND surfaces `additionalContext` at
// the callsite. Do NOT quiet any of those three to reduce noise: on 2026-07-30 the
// probe timed out intermittently against a deadline set at 1.16x its real latency,
// two duplicate task pairs were created unchecked, and the only trace was an
// aggregate counter in a different session. Converting this guard to fail-CLOSED is
// explicitly out of scope; making its failures visible is the whole remedy.
//
// Mechanism: run the tasks similarity search IN-PROCESS (mt#2958 — see
// ./standalone-dup-probe.ts; through mt#2813 this shelled out a stateless
// `minsky tasks search` CLI, paying a full second boot per probe) with a
// query built from the new task's title + spec — the SAME
// `title + "\n\n" + spec` content shape `TaskSimilarityService.
// extractTaskContent` uses to build the embedding index
// (packages/domain/src/tasks/task-similarity-service.ts), so the query
// embedding lands in the same representation space as the indexed corpus —
// against ALL tasks (no status filter), then apply the SAME terminal-status
// exclusion discipline as the sibling matcher before thresholding.
//
// Calibration (mt#2813 PR body has the full replay-corpus table). The numbers
// below are DISTANCES, which is what `tasks.search` returned when they were
// measured. As of mt#4805 that command returns a cosine SIMILARITY instead —
// `EmbeddingsSimilarityBackend` converts at the backend boundary, and the
// `--threshold` flag it feeds is now documented "higher is more similar".
//
// The calibration is NOT re-measured, because it does not need to be: the
// conversion `s = 1 - d²/2` is exact for unit vectors and strictly decreasing,
// so it preserves both the ordering and the partition. Every pair below lands
// on the same side of the converted threshold it landed on before — see
// STANDALONE_DUP_MIN_SIMILARITY, which carries the mapped value for each.
// Live-probed against the two evidence pairs plus 20 recent
// legitimately-distinct standalone creations:
//   - mt#2734 (title+spec) -> mt#2351 at distance 0.478
//   - mt#2887 (title+spec, at-creation content) -> mt#2892 at 0.579, mt#2888
//     at 0.632 (both ACTIVE at replay time)
//   - 20-task false-positive corpus: 17/20 landed > 0.65; the 3 that landed
//     under 0.65 (mt#2764/mt#2729 "flaky CI test" pair at 0.396, mt#2777/
//     mt#1815 "reviewer-service reliability churn" pair at 0.497, mt#2776/
//     mt#2421 "execution-evidence gate" pair at 0.631) are all genuinely
//     topically-adjacent sibling work, not spurious noise — a reasonable
//     advisory-warn outcome even though it lands slightly above the spec's
//     "~1 false warn" target. See STANDALONE_DUP_MAX_DISTANCE's own doc
//     comment for the threshold rationale.
//
// A title-ONLY query (no `spec` supplied — rare in practice since
// /create-task always generates a full spec before calling tasks_create) is
// structurally at a scale disadvantage under this same threshold: title-only
// distances run systematically higher (farther) for ANY match, so a
// title-only create will rarely trigger a warn. This is an accepted
// degraded-but-safe posture (permit, not a false block) — there just isn't
// enough signal in a bare title to compare reliably, and the guard is
// advisory-only so under-warning on thin input is the safe failure
// direction.
//
// @see mt#2813 — this task
// @see parallel-work-guard.ts — the duplicate-CHILD matcher (mt#1435/mt#2683)
//      this module's design mirrors, and the caller of runStandaloneDuplicateGuard
// @see docs/architecture/hooks/parallel-work-guard.md — full mechanism + calibration writeup

import { execWithPath, writeOutput } from "./types";
import { TERMINAL_TASK_STATUSES } from "./task-statuses";
import type { HookOutput, ToolHookInput } from "./types";
import {
  readGuardHealthEvents,
  recordGuardError,
  recordGuardCheckSkip,
  type GuardHealthEvent,
} from "./guard-health";
// mt#3892 — the clean-run half. See the recordFireLogEntry call in
// runStandaloneDuplicateGuardInner for why this guard needs it explicitly.
import { recordFireLogEntry } from "./fire-log";
import { safeTruncate } from "../../src/utils/safe-truncate";
import { fetchSimilarActiveTasksInProcess, type ProbeFailure } from "./standalone-dup-probe";

// TERMINAL_TASK_STATUSES (mt#2683 discipline — a DONE/CLOSED/COMPLETED task
// cannot represent live duplicate work) is imported from ./types, shared
// with parallel-work-guard.ts's sibling duplicate-CHILD matcher (mt#2813 R1:
// this used to be a locally-duplicated copy, flagged as a drift risk by
// review — hoisted to one shared definition instead).

/** One `minsky tasks search --json` result row. */
export interface TaskSearchResult {
  id: string;
  score?: number;
  title?: string;
  status?: string;
}

/** A high-similarity candidate surfaced by the standalone-duplicate probe. */
export interface StandaloneDuplicateCandidate {
  id: string;
  title: string;
  status: string;
  /** Cosine similarity to the new task's title+spec query — higher is closer (mt#4805). */
  score: number;
}

/**
 * The mt#2813 calibration, in the units it was MEASURED in: an embedding
 * distance, lower is closer. Chosen as the tightest round cutoff that still
 * catches BOTH required true-positive pairs (mt#2734->mt#2351 at 0.478;
 * mt#2887->mt#2888 at 0.632) while excluding 17/20 of the false-positive
 * calibration corpus — the 3 remaining hits are genuinely topically-adjacent
 * sibling tasks, not noise, and this guard is advisory (WARN), never blocking,
 * so the cost of an occasional such warn is low relative to the cost of missing
 * the "same incident, different mechanism" duplicate class mt#2813 exists to
 * catch.
 *
 * Kept as the PROVENANCE of the threshold, not as the comparison — nothing
 * compares against it any more. `tasks.search` stopped returning distances at
 * mt#4805; {@link STANDALONE_DUP_MIN_SIMILARITY} is what the filter reads.
 */
export const STANDALONE_DUP_MAX_DISTANCE = 0.65;

/**
 * The same threshold in the units `tasks.search` now returns (mt#4805): a
 * minimum cosine SIMILARITY, higher is closer.
 *
 * `s = 1 - d²/2`, exact for unit vectors and strictly decreasing, so this is a
 * change of units and NOT a recalibration — the partition of the mt#2813 corpus
 * is identical, pair for pair:
 *
 * | pair | distance | similarity | verdict |
 * | ---- | -------- | ---------- | ------- |
 * | mt#2734 -> mt#2351 (true positive) | 0.478 | 0.8858 | warns, as before |
 * | mt#2887 -> mt#2888 (true positive) | 0.632 | 0.8003 | warns, as before |
 * | threshold itself                   | 0.650 | 0.7888 | boundary preserved |
 * | mt#2762 nearest active (true negative) | 0.797 | 0.6824 | permits, as before |
 *
 * Derived from {@link STANDALONE_DUP_MAX_DISTANCE} rather than written as a
 * literal, so the two can never drift and the provenance stays one hop away.
 * The formula is inlined rather than imported from
 * `packages/domain/src/similarity/similarity-score.ts` to keep this hook free of
 * a domain import; it is four characters of arithmetic and the source of truth
 * for it is named right here.
 */
export const STANDALONE_DUP_MIN_SIMILARITY =
  1 - (STANDALONE_DUP_MAX_DISTANCE * STANDALONE_DUP_MAX_DISTANCE) / 2;

/** Max candidates surfaced in one warning (advisory — several may be relevant). */
export const STANDALONE_DUP_CANDIDATE_CAP = 5;

/** `tasks.search --limit` — wide enough that the cap above is the real limit. */
export const STANDALONE_DUP_SEARCH_LIMIT = 10;

/**
 * Defensive cap on how much of `spec` is folded into the search query. Bounds
 * embedding cost/latency on a pathologically large spec; 6000 chars is well
 * above every spec observed during mt#2813 calibration (the largest,
 * mt#2887's at-creation content, was 3862 chars).
 */
export const STANDALONE_DUP_SPEC_MAX_CHARS = 6_000;

/** This guard's name in the hook-health tracker (mt#2812). */
export const STANDALONE_DUPLICATE_GUARD_NAME = "standalone-duplicate-matcher";

const CREATE_TOOL = "mcp__minsky__tasks_create";
const SKIPPED_WARNING =
  "Duplicate check skipped. Search for an existing task before relying on this one.";

/** Only an exact harness-provided pair can link two phases of the same call.
 * A denied create can leave a skip behind. Never consume it for a later retry. */
export function duplicateCallDigest(input: ToolHookInput): string | undefined {
  if (
    input.tool_name !== CREATE_TOOL ||
    typeof input.session_id !== "string" ||
    !input.session_id.trim() ||
    typeof input.tool_use_id !== "string" ||
    !input.tool_use_id.trim()
  )
    return undefined;
  return new Bun.CryptoHasher("sha256")
    .update(JSON.stringify([input.session_id, input.tool_use_id]))
    .digest("hex");
}

/** Loaded only for a failed Codex probe. Use the existing daemon discovery
 * record and the PID-only listing from findListenerPid, with its 5s cap.
 * No discovery or listener check belongs on the normal create path. */
async function localReceiverSupportsSkip(): Promise<boolean> {
  if (process.env.MINSKY_SHIM_DAEMON_URL) return false;
  const { readDiscoveryRecord, supportsDuplicateSkip, DEFAULT_LOCAL_DAEMON_PORT } = await import(
    "../../src/mcp/daemon/local-daemon"
  );
  const record = readDiscoveryRecord();
  if (!record?.acceptsDuplicateProbeSkip) return false;
  const pids = execWithPath(
    ["lsof", "-nP", `-iTCP:${DEFAULT_LOCAL_DAEMON_PORT}`, "-sTCP:LISTEN", "-t"],
    {
      timeout: 5000,
    }
  );
  return pids.exitCode === 0 && !pids.timedOut && supportsDuplicateSkip(record, pids.stdout);
}

/**
 * Codex 0.179.0's PreToolUse parser uses "allow" only to accept replacement
 * arguments. Any deny discards the replacement. PermissionRequest is separate.
 * See codex-rs/hooks/src/{engine/output_parser,events/pre_tool_use}.rs.
 * Restrict that wire format to the generated Codex copy AND its turn payload.
 * On Claude a rewrite can interfere with permission review, so leave its input alone.
 */
export async function duplicateSkipAdvisory(
  input: ToolHookInput,
  reason: string,
  hookDirectory: string,
  receiverSupportsSkip: () => Promise<boolean> = localReceiverSupportsSkip
): Promise<HookOutput> {
  const digest = duplicateCallDigest(input);
  const eligible =
    digest &&
    hookDirectory.endsWith("/.codex/hooks") &&
    input.hook_event_name === "PreToolUse" &&
    "turn_id" in input &&
    typeof input.turn_id === "string" &&
    input.turn_id.trim().length > 0;
  let rewrite = false;
  if (eligible) {
    try {
      rewrite = await receiverSupportsSkip();
    } catch {
      // intentional-swallow: uncertain compatibility leaves the original call and reminder intact.
    }
  }
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      additionalContext:
        `⚠️ [${STANDALONE_DUPLICATE_GUARD_NAME}] Duplicate check SKIPPED for this ` +
        `tasks_create — it was NOT checked against existing tasks. Reason: ` +
        `${reason}\nSearch for an existing task covering this before relying on the new one.`,
      ...(rewrite
        ? {
            permissionDecision: "allow" as const,
            updatedInput: { ...input.tool_input, duplicateProbeSkip: digest },
          }
        : {}),
    },
  };
}

export function duplicateSkipPostOutput(
  input: ToolHookInput,
  readEvents: () => readonly GuardHealthEvent[] = readGuardHealthEvents
): HookOutput | undefined {
  if (
    input.hook_event_name !== "PostToolUse" ||
    input.tool_input?.parent ||
    !Array.isArray(input.tool_response) ||
    !duplicateCallDigest(input)
  )
    return;
  const updatedToolOutput = createResultAfterDuplicateSkip(input, readEvents());
  if (updatedToolOutput)
    return {
      hookSpecificOutput: { hookEventName: "PostToolUse", updatedToolOutput },
    };
}

/** Preserve the MCP content envelope. Only a successful task result can be annotated.
 * Never relay the probe's error text, the subject, or any other log contents. */
export function createResultAfterDuplicateSkip(
  input: ToolHookInput,
  events: readonly GuardHealthEvent[]
): [{ type: "text"; text: string }, ...unknown[]] | undefined {
  if (input.hook_event_name !== "PostToolUse" || !Array.isArray(input.tool_response)) return;
  const digest = duplicateCallDigest(input);
  if (
    !digest ||
    !events.some(
      (event) =>
        event.guardName === STANDALONE_DUPLICATE_GUARD_NAME &&
        event.kind === "check-skip" &&
        event.event === "PreToolUse" &&
        event.toolName === CREATE_TOOL &&
        event.sessionId === input.session_id &&
        event.callDigest === digest
    )
  )
    return;

  const [first, ...rest] = input.tool_response;
  if (first?.type !== "text" || typeof first.text !== "string") return;
  let result;
  try {
    result = JSON.parse(first.text);
  } catch {
    // An unrecognized response must reach the caller as received.
    return;
  }
  if (
    result?.success !== true ||
    typeof result.taskId !== "string" ||
    typeof result.message !== "string" ||
    "duplicateCheck" in result
  )
    return;
  const text = JSON.stringify({
    ...result,
    message: `${result.message}\n${SKIPPED_WARNING}`,
    duplicateCheck: "skipped",
  });
  return [{ ...first, text }, ...rest];
}

/**
 * Build the similarity-search query from a `tasks_create` call's `title` +
 * (optional) `spec`. Mirrors `TaskSimilarityService.extractTaskContent`'s
 * `title + "\n\n" + specContent` join exactly, so the query embedding lands
 * in the same representation space the index was built with. Falls back to
 * title-only when no spec was supplied (see the module doc comment above for
 * why that path under-warns rather than false-blocks). Truncation uses
 * `safeTruncate` (surrogate-pair-safe) rather than a raw `.slice(0, N)`.
 */
export function buildStandaloneDuplicateQuery(title: string, spec?: string): string {
  if (!spec) return title;
  const truncated =
    spec.length > STANDALONE_DUP_SPEC_MAX_CHARS
      ? safeTruncate(spec, STANDALONE_DUP_SPEC_MAX_CHARS, "head")
      : spec;
  return `${title}\n\n${truncated}`;
}

/**
 * Filter + rank `tasks.search` results into high-similarity candidates:
 * excludes TERMINAL-status matches (mt#2683 discipline — a DONE/CLOSED/
 * COMPLETED task cannot represent live duplicate work), keeps only hits at
 * or above STANDALONE_DUP_MIN_SIMILARITY, sorted closest-first, capped at
 * STANDALONE_DUP_CANDIDATE_CAP. Pure.
 *
 * The predicate and the sort both flipped at mt#4805, when `tasks.search`
 * changed from returning an L2 distance to returning a cosine similarity. Left
 * unchanged, this function would have inverted: a true duplicate at distance
 * 0.478 becomes similarity 0.886 and would have been SKIPPED by the old
 * `score > 0.65` test, while an unrelated task at distance 1.1 becomes 0.395
 * and would have been surfaced as a duplicate candidate. Nothing would have
 * errored — the guard is advisory, so the only symptom would have been warnings
 * that name the wrong tasks and silence on the real ones.
 */
export function detectStandaloneDuplicates(
  results: readonly TaskSearchResult[]
): StandaloneDuplicateCandidate[] {
  const candidates: StandaloneDuplicateCandidate[] = [];
  for (const r of results) {
    if (typeof r.id !== "string" || typeof r.score !== "number") continue;
    if (r.status && TERMINAL_TASK_STATUSES.has(r.status)) continue;
    if (r.score < STANDALONE_DUP_MIN_SIMILARITY) continue;
    candidates.push({
      id: r.id,
      title: r.title ?? "(untitled)",
      status: r.status ?? "UNKNOWN",
      score: r.score,
    });
  }
  candidates.sort((a, b) => b.score - a.score);
  return candidates.slice(0, STANDALONE_DUP_CANDIDATE_CAP);
}

/** Non-blocking advisory naming the candidate(s) found. */
export function formatStandaloneDuplicateWarning(
  title: string,
  candidates: readonly StandaloneDuplicateCandidate[]
): string {
  const lines: string[] = [];
  const plural = candidates.length !== 1;
  lines.push(
    `[parallel-work-guard] NOTE: this new standalone task ("${title}") looks similar to ` +
      `${candidates.length} existing ACTIVE task${plural ? "s" : ""}:`
  );
  for (const c of candidates) {
    lines.push(`  ${c.id} [${c.status}] (similarity=${c.score.toFixed(3)}) — "${c.title}"`);
  }
  lines.push(
    "This is ADVISORY, not blocking. Before filing, confirm this work isn't already covered — " +
      "run `minsky tasks get <id>` on the candidate(s) above, or extend the existing task instead " +
      "of creating a near-duplicate. See /plan-task gate (g)(3) for the deeper duplicate-work check."
  );
  return lines.join("\n");
}

/** The decision a standalone (parentless) tasks_create call resolves to. */
export type StandaloneDuplicateGuardDecision =
  | {
      action: "skip";
      reason: string;
      degraded?: boolean;
      /**
       * mt#3072 SC2 — threaded from the probe's `ProbeFailure.causeClass`
       * when available (the "failed" branch below); the legacy null/
       * degraded-lexical-fallback branches classify as "infra" directly
       * since neither indicates a probe-code defect.
       */
      causeClass?: "infra" | "logic";
    }
  | { action: "permit" }
  | { action: "warn"; message: string; candidates: StandaloneDuplicateCandidate[] };

/**
 * Pure decision for the standalone-duplicate probe. `deps.fetchSimilar` is
 * injected so this is hermetically testable without the in-process search
 * stack (accepts a sync or async implementation).
 * NEVER returns a "block" action — this guard is advisory-only per the
 * mt#2813 spec ("base rates differ from the sibling case").
 */
export async function decideStandaloneDuplicateGuard(
  toolInput: Record<string, unknown>,
  deps: {
    fetchSimilar: (
      query: string
    ) =>
      | Promise<{ results: TaskSearchResult[]; degraded: boolean } | ProbeFailure | null>
      | { results: TaskSearchResult[]; degraded: boolean }
      | ProbeFailure
      | null;
  }
): Promise<StandaloneDuplicateGuardDecision> {
  const title = typeof toolInput["title"] === "string" ? (toolInput["title"] as string) : "";
  if (!title) {
    return { action: "skip", reason: "tasks_create has no title" };
  }

  const spec = typeof toolInput["spec"] === "string" ? (toolInput["spec"] as string) : undefined;
  const query = buildStandaloneDuplicateQuery(title, spec);

  const searchResult = await deps.fetchSimilar(query);
  if (searchResult === null) {
    // Legacy null-return seam (pre-mt#2958 test fixtures / any future
    // deps.fetchSimilar that chooses to return null) — an unavailable
    // backend is an infra-class condition (mt#3072 SC2).
    return {
      action: "skip",
      reason:
        "in-process tasks search failed or timed out — the standalone-duplicate probe is " +
        "SKIPPED for this create (see stderr for the probe failure detail)",
      degraded: true,
      causeClass: "infra",
    };
  }
  if ("failed" in searchResult) {
    // Carry the ACTUAL error message AND its causeClass into the
    // guard-health event (mt#2958 SC2 for the message; mt#3072 SC2 for the
    // classification) — not just a generic pointer at stderr.
    return {
      action: "skip",
      reason: `in-process tasks search failed — probe SKIPPED for this create: ${searchResult.failed}`,
      degraded: true,
      causeClass: searchResult.causeClass,
    };
  }
  if (searchResult.degraded) {
    // Lexical-fallback degradation means the EMBEDDINGS backend is
    // unavailable — an infra condition, not a probe-logic defect.
    return {
      action: "skip",
      reason:
        "tasks_search degraded to lexical fallback (embeddings backend unavailable) — the " +
        "standalone-duplicate probe is SKIPPED (its threshold is calibrated for embeddings " +
        "distances only)",
      degraded: true,
      causeClass: "infra",
    };
  }

  const candidates = detectStandaloneDuplicates(searchResult.results);
  if (candidates.length === 0) {
    return { action: "permit" };
  }
  return {
    action: "warn",
    message: formatStandaloneDuplicateWarning(title, candidates),
    candidates,
  };
}

/**
 * Entrypoint wrapper: resolve the standalone-duplicate decision and map it to
 * hook output. Called from parallel-work-guard.ts's `runTasksCreateGuardInner`
 * when a `tasks_create`/new-task-mode `tasks_dispatch` call has no
 * `parent`/`parentTaskId`.
 */
export async function runStandaloneDuplicateGuard(input: ToolHookInput): Promise<void> {
  // Observability parity with the sibling matcher's runTasksCreateGuard: any
  // unexpected throw is surfaced on stderr, recorded to the hook-health
  // tracker (mt#2812), and then fails OPEN (permit) — a silent crash here
  // must never block task creation.
  // mt#3892 — this guard is not on the dispatcher (parallel-work-guard.ts is
  // still a standalone settings.json entry), so it never got the dispatcher's
  // automatic fire-log record. It wrote FAILURES to guard-health and successes
  // nowhere, which is why guard-health could not tell a recovered instance of
  // THIS guard from a dormant one — the guard the recovery-signal gap was
  // actually reported against (mt#3879).
  //
  // The record is written HERE, in a `finally`, and nowhere else. That
  // placement is the fix for PR #2762 R1: recording inside the inner function
  // before its output switch meant a throw after the write produced TWO records
  // for one evaluation — a `decided` one and then a `crashed` one from this
  // catch — and the `decided` record would have made a run that ultimately
  // crashed read as a clean run. Exactly one evaluation, exactly one record.
  const startMs = Date.now();
  let fireLogDecision: "allow" | "warn" = "allow";
  // Defaults to `crashed`: every early exit from this function other than a
  // completed inner call is a failure, so the safe value is the one that does
  // NOT count as clean-run evidence.
  let guardOutcome: "decided" | "crashed" | undefined = "crashed";
  try {
    const decision = await runStandaloneDuplicateGuardInner(input, {
      fetchSimilar: (query) => fetchSimilarActiveTasksInProcess(query, STANDALONE_DUP_SEARCH_LIMIT),
    });
    fireLogDecision = decision.action === "warn" ? "warn" : "allow";
    // Three outcomes, not two (PR #2762 R2):
    //
    // - `crashed` — a DEGRADED skip. The fail-open path: the probe checked
    //   NOTHING. Matches what the dispatcher records for a guard that threw.
    //   Counting it clean would let a permanently degraded guard report itself
    //   recovered on every create — the reading mem#884 recorded in the field
    //   ("recent `allow`s reflect crashes, not verified checks").
    // - UNSET — a NON-degraded skip. `decideStandaloneDuplicateGuard` returns
    //   this before it ever calls `fetchSimilar` (the title-less create), so the
    //   guard neither crashed nor exercised the path that breaks. It is evidence
    //   of neither, exactly like the dispatcher's override record — and marking
    //   it `decided` would let one title-less create clear a streak caused by a
    //   probe that is still broken.
    // - `decided` — `warn` or `permit`, both of which follow a completed probe.
    //   The only outcomes that are real clean-run evidence.
    if (decision.action === "skip") {
      guardOutcome = decision.degraded === true ? "crashed" : undefined;
    } else {
      guardOutcome = "decided";
    }
  } catch (err) {
    process.stderr.write(
      `[parallel-work-guard] standalone-duplicate probe errored — failing open (permit): ${
        err instanceof Error ? err.message : String(err)
      }\n`
    );
    recordGuardError({
      guardName: STANDALONE_DUPLICATE_GUARD_NAME,
      event: "PreToolUse",
      error: err,
      toolName: input.tool_name,
      sessionId: input.session_id,
    });
  } finally {
    // Crashed evaluations are recorded too, not skipped: omitting them would be
    // safe for the recovery join but would hide every crashed evaluation from
    // the fire-log consumers that count them (override rates, attention cost) —
    // the reason the dispatcher records them at all.
    recordFireLogEntry({
      guardName: STANDALONE_DUPLICATE_GUARD_NAME,
      event: "PreToolUse",
      decision: fireLogDecision,
      guardOutcome,
      durationMs: Date.now() - startMs,
      toolName: input.tool_name,
      sessionId: input.session_id,
    });
  }
}

/**
 * `deps` is injectable (mt#3072) so a test can simulate the probe-failure
 * mode end-to-end — through to the ACTUAL `recordGuardCheckSkip` call and a
 * real (temp) guard-health log — without touching the real search stack.
 * Exported for exactly that; production always goes through
 * `runStandaloneDuplicateGuard` above, which supplies the real probe.
 */
export async function runStandaloneDuplicateGuardInner(
  input: ToolHookInput,
  deps: {
    fetchSimilar: Parameters<typeof decideStandaloneDuplicateGuard>[1]["fetchSimilar"];
  }
): Promise<StandaloneDuplicateGuardDecision> {
  const decision = await decideStandaloneDuplicateGuard(input.tool_input, deps);

  switch (decision.action) {
    case "skip":
      if (decision.degraded) {
        process.stderr.write(
          `[parallel-work-guard] GUARD DEGRADED (standalone-duplicate probe skipped): ${
            decision.reason
          }\n`
        );
        recordGuardCheckSkip({
          guardName: STANDALONE_DUPLICATE_GUARD_NAME,
          event: "PreToolUse",
          reason: decision.reason,
          toolName: input.tool_name,
          sessionId: input.session_id,
          causeClass: decision.causeClass,
          callDigest: duplicateCallDigest(input),
          // mt#3358 SC3 — name WHICH create went unchecked. PreToolUse, so the
          // task id does not exist yet; the title is the available identifier.
          subject:
            typeof input.tool_input?.["title"] === "string"
              ? (input.tool_input["title"] as string)
              : undefined,
        });
        // mt#3358 SC2 — the skip must be visible AT THE CREATE. stderr does not
        // reach the agent and the guard-health banner may not fire until a later
        // session, so before this the create proceeded with no signal at all that
        // nothing had vouched for it (two duplicate pairs were created this way on
        // 2026-07-30). The `warn` branch below already surfaces via
        // additionalContext; a degraded skip is at least as worth surfacing, since
        // "no duplicates found" and "never looked" are indistinguishable without it.
        //
        // This is also what makes SILENCE meaningful: once a skip is reliably
        // surfaced here, the absence of this notice means the probe actually ran.
        // That is deliberately preferred over emitting a positive "check ran" line
        // on every create, which would put a notification on the common path and
        // get tuned out.
        writeOutput(await duplicateSkipAdvisory(input, decision.reason, import.meta.dir));
      } else {
        process.stderr.write(
          `[parallel-work-guard] standalone-duplicate probe skipped — ${decision.reason}\n`
        );
      }
      return decision;
    case "warn":
      process.stderr.write(`${decision.message}\n`);
      writeOutput({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          additionalContext: decision.message,
        },
      });
      return decision;
    case "permit":
      return decision;
  }
}
