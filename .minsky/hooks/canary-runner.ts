// Canary runner core — mt#2889 (evaluation-loop Phase 1 completion).
//
// The RFC's load-bearing broken-vs-dormant disambiguator: a guard that has
// never fired in the real fire-log is indistinguishable from "nobody has
// tripped this guard's real-world trigger condition yet" UNLESS there is a
// separate, synthetic-input check proving the guard's DECISION LOGIC still
// works. This module runs each GUARD_REGISTRY entry's declared `canary`
// (registry.ts's `GuardRegistration.canary` field) through the REAL guard
// module's exported `run()` — the exact function the dispatcher invokes in
// production — and reports whether the outcome matches the declared
// `expects` kind.
//
// Two historical incidents this closes: mt#2057 (retrospective-trigger-
// scanner's calibration log went silent for 9 days before an operator
// noticed by hand) and mt#2835 (auto-session-title's ungated module-level
// main() killed the whole UserPromptSubmit dispatcher process for 7 days,
// invisible because exit code stayed 0). Both would have been caught within
// a single run of this canary suite.
//
// Dependency-free (per `.minsky/hooks/SPEC.md`'s invariant): only imports
// from sibling files in this tree. The CLI wrapper (`scripts/run-guard-
// canaries.ts`) imports from here — `scripts/` already has precedent for
// importing directly from `.minsky/hooks/` (see `grant-guard-override.ts`,
// `grant-subagent-merge.ts`).
//
// @see mt#2889 — this task
// @see .minsky/hooks/registry.ts — GUARD_REGISTRY, GuardRegistration.canary
// @see docs/architecture/evaluation-loop-fire-log.md
// @see scripts/run-guard-canaries.ts — CLI entrypoint consuming this module

import { GUARD_REGISTRY } from "./registry";
import type {
  GuardRegistration,
  GuardRunResult,
  DispatchContext,
  GuardModule,
  GuardEffectDeclaration,
} from "./registry";
import { deriveBudgets, DEFAULT_HOST_CAP_SEC } from "./types";
import type { ToolHookInput } from "./types";
import type { TranscriptLine } from "./transcript";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// ---------------------------------------------------------------------------
// Canary evaluation (pure — no I/O)
// ---------------------------------------------------------------------------

export type CanaryExpectation = NonNullable<GuardRegistration["canary"]>["expects"];

/**
 * Which of a registration's two canaries to run (mt#3705).
 *
 * `"canary"` is the liveness sample every guard declares — the broken-vs-dormant
 * disambiguator this module was built for. `"worstCase"` is the optional second
 * sample declared only by GROWTH-SHAPED guards, posed at the largest input the
 * guard can actually face, so `guard-feedback-shape.test.ts` can enforce
 * `attentionCost.denialMessageSizeChars` as a real ceiling instead of a ratchet
 * against drift.
 *
 * Deliberately a parameter on the existing runner rather than a second runner:
 * the whole value of a canary is that it goes through the guard's REAL exported
 * `run()` via the SAME `reg.module()` loader the dispatcher uses, and a parallel
 * implementation would be one more thing that can drift away from that.
 */
export type CanaryKind = "canary" | "worstCase";

/**
 * True iff `outcome` satisfies `expects`. Pure function — the sole seam
 * exercised directly by the sabotage-detection unit tests (see
 * `canary-runner.test.ts`), independent of any guard module or fs access.
 *
 * `outcome` is typed `GuardRunResult` (mt#2889 PR #2012 CI fix — the local
 * typecheck gap named in `buildCanaryContext`'s doc comment applies here
 * too: `.minsky/hooks/` is outside the root tsconfig, so only the SEPARATE
 * `tsconfig.hooks.json` CI check catches this class of hole). A guard's
 * `run()` returns `GuardOutcome | null | undefined | void` per registry.ts's
 * `GuardModule` contract — the real call site (`runGuardCanary` below) hands
 * this function that exact union, and `void` is not structurally the same
 * as `undefined` to a strict checker even though a `void`-returning function
 * always evaluates to `undefined` at runtime.
 */
export function evaluateCanaryOutcome(
  outcome: GuardRunResult,
  expects: CanaryExpectation
): boolean {
  if (!outcome) return false;
  switch (expects) {
    case "deny":
      return outcome.deny !== undefined;
    case "warn":
      return typeof outcome.additionalContext === "string" && outcome.additionalContext.length > 0;
    case "calibration":
      return outcome.calibration !== undefined;
    case "sessionTitle":
      return outcome.sessionTitle !== undefined;
    case "updatedInput":
      return outcome.updatedInput !== undefined;
    default: {
      // Exhaustiveness guard — if a new `expects` variant is ever added to
      // the registry's canary type without a matching case here, fail
      // loudly (as "not satisfied") rather than silently reporting a false
      // pass.
      const _exhaustive: never = expects;
      return false;
    }
  }
}

// ---------------------------------------------------------------------------
// Dispatcher-registry canary execution
// ---------------------------------------------------------------------------

export interface CanaryResult {
  guardName: string;
  /** "registry" (GUARD_REGISTRY entry, run via its exported run()) or "standalone" (a non-dispatcher guard's exported pure decision function). */
  source: "registry" | "standalone";
  /**
   * Absent when the guard has no declared canary (mt#3004 — the prior
   * hardcoded `expects: "deny"` placeholder rendered every MISSING line as
   * `expects=deny`, misreporting warn-shaped guards).
   */
  expects?: CanaryExpectation;
  /** Undefined when the guard has no declared canary yet (reported separately from pass/fail). */
  passed: boolean | undefined;
  /** Populated when the guard module threw, or when resolving/invoking it failed. */
  error?: string;
  /**
   * Set when the canary's `cleanup` threw, so something may be left behind. It says nothing about
   * whether the guard fired: that is `passed` (mt#5859).
   */
  cleanupError?: string;
  /**
   * The outcome the guard's `run()` actually produced, so a caller can inspect
   * the RENDERED feedback text — not just whether it matched `expects` (mt#3479).
   * `guard-feedback-shape.test.ts` reads `additionalContext` / `deny.reason` off
   * this to enforce the size ceiling and the authoring standard against the real
   * output, rather than against a hand-copied sample that can drift from it.
   *
   * OPTIONAL by necessity, not convenience: `runAllStandaloneCanaries` builds a
   * `CanaryResult` from a standalone guard's pure boolean `check()`, which has no
   * `GuardOutcome` to expose at all, and the no-canary / threw paths have none
   * either. A required field would break all three plus every result literal in
   * `canary-runner.test.ts`.
   */
  outcome?: GuardRunResult;
}

/**
 * Build a minimal synthetic DispatchContext for a canary invocation.
 *
 * `transcriptLines` is explicitly `TranscriptLine[] | undefined` (mt#2889 PR
 * #2012 R1 BLOCKING #1) — every real caller passes `canary.transcriptLines`,
 * an OPTIONAL field on the registry's canary declaration (most guards have no
 * transcript fixture at all). `DispatchContext["transcriptLines"]` itself is
 * non-optional (`TranscriptLine[]`, per registry.ts — the dispatcher always
 * resolves a concrete array, empty or not, before invoking any guard), so
 * typing this parameter as that non-optional field type — while every call
 * site actually passes a possibly-`undefined` value — was a type hole the
 * ROOT tsconfig's typecheck can't catch (`.minsky/hooks/` is outside its
 * `include` set); only a runtime crash on an unguarded `.length`/`.map` access
 * downstream would have surfaced it.
 *
 * Two corrections, mt#4373: this attributed the exclusion to SPEC.md's
 * "dependency-free-tree invariant", which is retired and was never the reason
 * for a tsconfig `include` set anyway. And the implication no longer holds —
 * `tsconfig.hooks.json` covers `.minsky/hooks/**` (mt#2900), and a default
 * `validate_typecheck` runs it, so this tree IS typechecked today. Only the
 * root project skips it. The `?? []` fallback below was already runtime-safe; the fix
 * is making the signature honest about what it actually accepts.
 */
function buildCanaryContext(
  event: GuardRegistration["event"],
  transcriptLines: TranscriptLine[] | undefined
): DispatchContext {
  return {
    event,
    hostCapSec: DEFAULT_HOST_CAP_SEC,
    budgets: deriveBudgets(DEFAULT_HOST_CAP_SEC),
    transcriptCandidates: [],
    transcriptLines: transcriptLines ?? [],
  };
}

/**
 * The `session_id` every canary invocation carries.
 *
 * Load-bearing beyond identification: a canary drives the guard's REAL `run()`,
 * so a guard that writes a per-turn record writes one for the canary too. This
 * literal is what lets a reader subtract those synthetic rows from a
 * denominator — see {@link isCanaryRecord}. Exported rather than inlined so a
 * consumer filters on the same constant the producer stamps, instead of
 * re-typing the string (mt#4127).
 */
export const CANARY_SESSION_ID = "mt2889-canary-session";

/**
 * True when `record` was produced by a canary invocation rather than a real
 * turn.
 *
 * For any rate computed over a guard's evaluation stream — ADR-024 §(b)'s
 * false-negative bar is the live consumer — canary rows belong in neither the
 * numerator nor the denominator: they are synthetic inputs chosen to make the
 * guard fire, so counting them measures the canary, not the traffic.
 *
 * Keyed on `session_id` and NOT on a substring search for "canary": measured
 * 2026-08-13, `grep -c canary` over `operator-deferral-evaluations.jsonl`
 * returned 31 where the true count was 25, because six real turns discussed
 * canaries in their captured text. The field is the authority; a rendering of
 * the whole line is not.
 */
export function isCanaryRecord(record: { session_id?: unknown }): boolean {
  return record.session_id === CANARY_SESSION_ID;
}

/** Minimal base ClaudeHookInput every canary's declared `input` fragment is merged onto. */
function baseCanaryInput(event: GuardRegistration["event"], cwd: string): ToolHookInput {
  return {
    session_id: CANARY_SESSION_ID,
    cwd,
    hook_event_name: event,
    tool_name: "",
    tool_input: {},
  };
}

/**
 * A throwaway repo root for ONE canary invocation, so a guard that writes a log
 * writes it here instead of into the developer's checkout.
 *
 * **Why this lives in the runner rather than in each caller.** A canary drives
 * the guard's real `run()`, and several guards append a per-turn evaluation
 * record as a side effect. `scripts/run-guard-canaries.ts` has isolated itself
 * since 2026-07-17 by pointing `CLAUDE_PROJECT_DIR` at a temp dir (`:93-95`) —
 * but that is a CALLER-side convention, and `canary-runner.test.ts` invokes
 * `runGuardCanary` directly without it. Reproduced 2026-08-14: running that one
 * test file appended a row bearing {@link CANARY_SESSION_ID} to the real
 * `.minsky/negative-existence-claim-evaluations.jsonl`. Isolating HERE covers
 * every caller, including ones not written yet.
 *
 * Both knobs are set because the two writer conventions read different ones. A
 * writer routed through `evaluationLogPath` resolves `CLAUDE_PROJECT_DIR` first;
 * a hand-rolled writer roots on `input.cwd`. Setting only one leaves the other
 * class writing to the checkout — which is exactly the asymmetry that made
 * `operator-deferral` (shared helper) and `negative-existence-claim`
 * (hand-rolled) contaminate under different conditions.
 *
 * The `.git` marker is not decoration: every one of these paths calls
 * `findRepoRoot`, which walks upward for it. Without a marker the walk escapes
 * the temp dir and resolves somewhere unintended.
 *
 * The sandbox also holds the canary's temp and state folders, so one removal
 * takes everything (mt#5853). A `setup` that makes a repository or a home used
 * to leave it in the real temp folder, and a guard's per-project log used to
 * leave a `projects/<hash>` folder in the real state dir, one per run because
 * the sandbox path is new every time. `tmp` sits BESIDE `repo`, not in it:
 * inside, the `.git` marker above would make `findRepoRoot` answer with the
 * sandbox for a setup folder that has none.
 *
 * `setup` gets `tmp` as an argument, not through TMPDIR: once any test in the
 * process has replaced the `process.env` object, `os.tmpdir()` no longer sees
 * a change made to it.
 */
function createCanarySandbox(): { root: string; repo: string; tmp: string; state: string } {
  const root = mkdtempSync(join(tmpdir(), "mt4127-canary-sandbox-"));
  const sandbox = {
    root,
    repo: join(root, "repo"),
    tmp: join(root, "tmp"),
    state: join(root, "state"),
  };
  mkdirSync(join(sandbox.repo, ".git"), { recursive: true });
  mkdirSync(sandbox.tmp);
  // A canary's setup writes into this one without making it first.
  mkdirSync(join(sandbox.state, "minsky"), { recursive: true });
  return sandbox;
}

/**
 * Tail of the chain of in-flight canary invocations, so overlapping calls run
 * one at a time.
 *
 * `runGuardCanary` communicates the sandbox to guards through `process.env`,
 * which is process-global: two concurrent invocations would each set
 * `CLAUDE_PROJECT_DIR`, and the first to finish would restore the pre-canary
 * value out from under the second, un-sandboxing it mid-run.
 *
 * The env channel is not a choice — `evaluationLogPath` reads the variable from
 * the environment, so there is no parameter to thread instead. Serializing is
 * what makes a global-by-contract channel safe.
 *
 * **This hazard predates the sandbox** (PR #2995 R1). The function has always
 * snapshotted and restored env around a canary's `setup`, which is free to
 * mutate it (the mt#3004 fixture-path and tracker-home seams do exactly that);
 * concurrent callers would have trampled those too. The sandbox made the
 * exposure load-bearing rather than introducing it, so the fix is scoped to the
 * whole function rather than to the two lines that prompted the finding.
 *
 * Sequential callers pay one already-resolved `await` and are otherwise
 * unaffected — `runAllRegistryCanaries` awaits each canary in turn today.
 */
let canaryInvocationChain: Promise<void> = Promise.resolve();

/**
 * Wait for any in-flight canary to finish, then claim the slot. The returned
 * function releases it and MUST be called in a `finally`, or every later canary
 * waits forever.
 */
async function acquireCanarySlot(): Promise<() => void> {
  const priorInFlight = canaryInvocationChain;
  let release!: () => void;
  canaryInvocationChain = new Promise<void>((resolve) => {
    release = resolve;
  });
  await priorInFlight;
  return release;
}

/**
 * Restore `process.env` to an exact prior snapshot: keys added since the
 * snapshot are deleted; keys changed or removed are set back. Used by
 * `runGuardCanary` so a canary `setup` that mutates env (fixture-path /
 * tracker-home seams, mt#3004) cannot leak into sibling canaries
 * (PR #2145 R1 non-blocking).
 */
function restoreEnvSnapshot(snapshot: Record<string, string | undefined>): void {
  for (const key of Object.keys(process.env)) {
    if (!(key in snapshot)) delete process.env[key];
  }
  for (const [key, value] of Object.entries(snapshot)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

/**
 * Run ONE `GUARD_REGISTRY` entry's declared canary through the REAL guard
 * module's exported `run()` — dynamically imported via the SAME `reg.module()`
 * loader the dispatcher itself uses, so a canary failure reflects the exact
 * production entry point, not a hand-copied stand-in.
 *
 * `moduleLoader` is injectable (defaults to `reg.module`) so tests can
 * substitute a SABOTAGED module (a synthetic "test copy" whose `run()`
 * always returns null/allow) without touching any real guard file on disk —
 * this is the seam `canary-runner.test.ts`'s sabotage-detection test uses.
 */
export async function runGuardCanary(
  reg: GuardRegistration,
  moduleLoader?: () => Promise<GuardModule>,
  which: CanaryKind = "canary"
): Promise<CanaryResult> {
  const canary = which === "worstCase" ? reg.worstCaseCanary : reg.canary;
  if (!canary) {
    return { guardName: reg.name, source: "registry", passed: undefined };
  }
  // Claimed before the env snapshot: the snapshot must capture the environment
  // with no other canary's mutations in it.
  const releaseSlot = await acquireCanarySlot();
  // This outer try exists ONLY to make the release unconditional (PR #2995 R2).
  // Everything between the claim and the inner `try` can throw —
  // `createCanarySandbox()` does real filesystem work and fails on a full or
  // unwritable tmpdir — and such a throw would escape past `releaseSlot()`,
  // leaving `canaryInvocationChain` pending forever. Every later canary then
  // awaits a promise nothing resolves, so the suite HANGS rather than failing:
  // strictly worse than the contamination this sandbox exists to prevent, and
  // silent in a way a failure would not be.
  try {
    const envSnapshot: Record<string, string | undefined> = { ...process.env };
    const sandbox = createCanarySandbox();
    let input: ToolHookInput | undefined;
    let result: CanaryResult | undefined;
    let cleanupError: string | undefined;
    try {
      // Set BEFORE the module loads: a guard may resolve its log path at import
      // time, in which case setting this after the import would be too late.
      process.env["CLAUDE_PROJECT_DIR"] = sandbox.repo;
      // `getMinskyStateDir()` reads the first and never the second. The hook state stores read the
      // second before the first, so a caller's value would take them out of the sandbox.
      process.env["XDG_STATE_HOME"] = sandbox.state;
      process.env["MINSKY_STATE_DIR"] = join(sandbox.state, "minsky");
      const mod = await (moduleLoader ?? reg.module)();
      const ctx = buildCanaryContext(reg.event, canary.transcriptLines);
      let inputPatch: Record<string, unknown> = {};
      if (canary.setup) {
        inputPatch = (await canary.setup(mod, ctx, sandbox.tmp)) ?? {};
      }
      // Declaration order is deliberate: a canary that needs a REAL path (e.g.
      // `check-guessed-session-path`, whose whole decision is about a path on
      // disk) still overrides `cwd`, and `CLAUDE_PROJECT_DIR` keeps the
      // shared-helper writers sandboxed even then.
      input = {
        ...baseCanaryInput(reg.event, sandbox.repo),
        ...canary.input,
        ...inputPatch,
      } as ToolHookInput;
      const outcome = await mod.run(input, ctx);
      result = {
        guardName: reg.name,
        source: "registry",
        expects: canary.expects,
        passed: evaluateCanaryOutcome(outcome, canary.expects),
        outcome,
      };
    } catch (err) {
      result = {
        guardName: reg.name,
        source: "registry",
        expects: canary.expects,
        passed: false,
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      try {
        if (input) await canary.cleanup?.(input);
      } catch (err) {
        cleanupError = err instanceof Error ? err.message : String(err);
      } finally {
        restoreEnvSnapshot(envSnapshot);
        // `force` so a canary that never wrote anything does not turn cleanup
        // into a failure, and `recursive` because a guard may have created
        // `.minsky/` beneath the sandbox — the whole point of it existing.
        rmSync(sandbox.root, { recursive: true, force: true });
      }
    }
    return cleanupError === undefined ? result : { ...result, cleanupError };
  } catch (err) {
    // Reached only when something OUTSIDE the inner try throws — in practice
    // `createCanarySandbox()` or the inner `finally`'s own removals.
    // Returned as a structured failure rather than rethrown (PR #2995 R3):
    // `runAllRegistryCanaries` awaits each canary in a bare loop, so an escaping
    // throw aborts the whole sweep and every LATER guard silently goes
    // unchecked — one unrunnable canary reported as a failure is strictly
    // better than N canaries reported as nothing.
    return {
      guardName: reg.name,
      source: "registry",
      expects: canary.expects,
      passed: false,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    // LAST, and outside everything: the next canary may start the moment this
    // resolves, and it must not observe this one's env or sandbox.
    releaseSlot();
  }
}

/** Run every `GUARD_REGISTRY` entry's declared canary. Entries with no `canary` report `passed: undefined`. */
export async function runAllRegistryCanaries(
  registrations: GuardRegistration[] = GUARD_REGISTRY
): Promise<CanaryResult[]> {
  const results: CanaryResult[] = [];
  for (const reg of registrations) {
    results.push(await runGuardCanary(reg));
  }
  return results;
}

// ---------------------------------------------------------------------------
// Standalone (non-GUARD_REGISTRY) guard canary declarations
// ---------------------------------------------------------------------------

/**
 * Canary declaration for a standalone (non-dispatcher) guard — the same
 * shape as `GuardRegistration.canary`, but paired with a `check` function
 * calling the guard's own exported pure decision function directly (no
 * `run(input, ctx)` contract exists for these; each standalone guard's
 * `if (import.meta.main)` block calls its own pure function differently).
 */
export interface StandaloneGuardCanary {
  guardName: string;
  expects: CanaryExpectation;
  /**
   * Logical calibration-log name this guard writes, mirroring
   * `GuardRegistration.calibrationLog` (mt#3502). Standalone guards are absent
   * from `GUARD_REGISTRY`, so without this there is no declared join between a
   * calibration log and the guard that writes it — and the coverage-receipt
   * check cannot find the guard's invocation evidence in the fire log. Omit for
   * guards that write no calibration records.
   *
   * A LIST when one guard writes more than one log (mt#3519) — see
   * `GuardRegistration.calibrationLog` for the case that motivated it, and for
   * why the list type is non-empty by construction.
   */
  calibrationLog?: string | [string, ...string[]];
  /**
   * Per-effect verdict-shape + failure-posture declarations, mirroring
   * `GuardRegistration.effects` (thin-hooks RFC rev. 2 phase 1, mt#3981).
   * Non-empty for the same reason: every guard produces at least one
   * distinguishable effect. See `GuardEffectDeclaration` (registry.ts) for
   * the shape and the phase-1 INERTNESS note — this field is descriptive
   * metadata only.
   */
  effects: [GuardEffectDeclaration, ...GuardEffectDeclaration[]];
  /** Invokes the guard's real exported decision logic and returns its outcome-equivalent. Injectable for the sabotage test. */
  check: () => boolean | Promise<boolean>;
}

/** Run every declared standalone-guard canary. */
export async function runAllStandaloneCanaries(
  canaries: StandaloneGuardCanary[]
): Promise<CanaryResult[]> {
  const results: CanaryResult[] = [];
  for (const c of canaries) {
    try {
      const passed = await c.check();
      results.push({ guardName: c.guardName, source: "standalone", expects: c.expects, passed });
    } catch (err) {
      results.push({
        guardName: c.guardName,
        source: "standalone",
        expects: c.expects,
        passed: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return results;
}

// ---------------------------------------------------------------------------
// Report formatting (pure — no I/O)
// ---------------------------------------------------------------------------

export interface CanaryReport {
  total: number;
  passed: number;
  failed: number;
  missing: number;
  /** Canaries whose `cleanup` threw, whether or not their guard fired. */
  cleanupFailed: number;
  allPassed: boolean;
  results: CanaryResult[];
}

/** Summarize a combined result list. `allPassed` is true only when every declared canary passed and cleaned up (missing canaries do NOT count as failures, but also don't count as passes). */
export function summarizeCanaryResults(results: CanaryResult[]): CanaryReport {
  let passed = 0;
  let failed = 0;
  let missing = 0;
  for (const r of results) {
    if (r.passed === undefined) missing++;
    else if (r.passed) passed++;
    else failed++;
  }
  const cleanupFailed = results.filter((r) => r.cleanupError !== undefined).length;
  const allPassed = failed === 0 && cleanupFailed === 0;
  return { total: results.length, passed, failed, missing, cleanupFailed, allPassed, results };
}

/** Render a human-readable report line for one result. */
export function formatCanaryResult(r: CanaryResult): string {
  const status = r.passed === undefined ? "MISSING" : r.passed ? "PASS" : "FAIL";
  const detail = r.expects === undefined ? "no canary declared" : `expects=${r.expects}`;
  const errSuffix = r.error ? ` (error: ${r.error})` : "";
  const cleanupSuffix = r.cleanupError ? ` (cleanup failed: ${r.cleanupError})` : "";
  return `[${status}] ${r.guardName} (${r.source}, ${detail})${errSuffix}${cleanupSuffix}`;
}
