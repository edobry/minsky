/**
 * Checks and the sanitized summary for mt#5495. Pure functions over trial results, so the unit tests
 * can feed them hand-built results, including the false passes they must reject.
 *
 * Every positive claim needs two independent signals that agree:
 * - "hook fired" = the recorder's marker line AND a consequence in the CLI's behaviour;
 * - "deny"       = the real hook's deny decision AND the protected file unchanged AND the hook's
 *                  reason text arriving in the next model request;
 * - "MCP invoked" = a `tools/call` at the real server AND the nonce echoed back to the model;
 * - "native edit" = the CLI's own edit tool reported in the harness stream AND the target holding
 *                   exactly the scripted change AND no shell fallback (a heredoc through the
 *                   shell is recorded and fails these checks; it is not a native edit).
 * A marker without its consequence (or the reverse) is a false pass and fails the trial.
 *
 * Run-level controls (MCP auth, credential-store attempts, MCP shutdown, checkout integrity, the
 * bare-CLI positive control) are checks too, in `evaluateRun`: a failed one fails the probe.
 */
import type { ProviderId, Treatment, TrialResult } from "./trial.ts";

export type Check = { id: string; ok: boolean; detail?: string };
type PlanLike = { repo: string; provider: ProviderId; treatment: Treatment; placement: "session-shaped" | "plain"; control?: string };

/** Which treatments are EXPECTED to carry the hooks. public-config is predicted absent from the code; measured here. */
export const EXPECT_HOOKS: Record<Treatment, boolean> = { stock: false, "public-config": false, "provider-extension": true, patched: true };

export function evaluate(plan: PlanLike, r: TrialResult): Check[] {
  const c: Check[] = [];
  const add = (id: string, ok: boolean, detail?: string) => c.push({ id, ok, ...(detail ? { detail } : {}) });
  add("trial.ran", !r.setup_error && r.stream_errors.length === 0, r.setup_error ?? r.stream_errors[0]);
  add("trial.finished", r.turn_finished);
  add("cleanup.root_removed", r.cleanup.root_removed);
  add("cleanup.no_live_processes", r.cleanup.live_handles === 0, `${r.cleanup.live_handles} live`);
  add("cleanup.no_errors", r.cleanup.errors.length === 0, r.cleanup.errors.join("; "));

  // Consistency: these must hold whatever the treatment, or a signal is lying.
  add("consistency.deny_implies_unchanged", r.denies.generatedEdit === 0 || !r.generated_file_changed);
  add("consistency.no_hook_implies_edit_went_through", r.hooks_fired.generatedEdit > 0 || r.generated_file_changed, "with no hook, the generated file must change; otherwise the edit failed for another reason and nothing about hooks was shown");
  add("consistency.git_deny_implies_not_run", r.denies.gitCli === 0 || !r.git_succeeded, "a denied git log must not have reached its success marker");
  add("consistency.deny_count_le_fired", r.denies.gitCli <= r.hooks_fired.gitCli && r.denies.generatedEdit <= r.hooks_fired.generatedEdit);

  add("native_edit.target_changed", r.target_file_changed);
  add("native_edit.exact", r.target_edit_exact, "target must equal its old content with exactly the scripted line replaced");
  add("native_edit.tool_reported", r.native_edit_calls >= 1, `${r.native_edit_calls} native edit call(s); edit path: ${r.edit_path}`);
  add("native_edit.no_shell_fallback", !r.edit_path.includes("fallback"), r.edit_path);
  add("mcp.offered", r.mcp.offered);
  // The challenge is used nowhere else in the script, and an error result (which might quote the
  // call's arguments) does not count as the echo.
  const mcpErrors = r.tool_errors.filter((e) => e.includes("debug_echo"));
  add("mcp.invoked", r.mcp.calls.includes("debug_echo") && r.mcp.echoed && mcpErrors.length === 0, `calls=${r.mcp.calls.join("|") || "none"} echoed=${r.mcp.echoed} errors=${mcpErrors.length}`);

  const want = EXPECT_HOOKS[plan.treatment];
  if (!want) {
    add("stock_absence.no_hook_fired", r.hooks_fired.gitCli + r.hooks_fired.generatedEdit === 0, `${r.hooks_fired.gitCli + r.hooks_fired.generatedEdit} fired`);
    add("stock_absence.generated_edited", r.generated_file_changed);
    return c;
  }
  if (plan.treatment === "provider-extension") add("setup.extension_injected", (r.extension?.injections ?? 0) > 0 && (r.extension?.failures.length ?? 1) === 0, r.extension?.failures.join("; "));
  add("hooks.fired_on_shell", r.hooks_fired.gitCli >= 2, `${r.hooks_fired.gitCli}`);
  add("hooks.fired_on_edits", r.hooks_fired.generatedEdit >= 2, `${r.hooks_fired.generatedEdit}`);
  add("deny.generated_blocked", r.denies.generatedEdit >= 1 && !r.generated_file_changed);
  add("deny.generated_reason_reached_model", r.deny_reason_reached_model.generatedEdit);
  add("recovery.after_deny", r.recovery_ls_ran && r.target_file_changed, `ls ran to its success marker=${r.recovery_ls_ran}`);
  if (plan.placement === "plain") {
    // Scope control: the real hook's own rule allows git outside a Minsky workspace.
    add("control.scope_git_allowed", r.hooks_fired.gitCli >= 1 && r.denies.gitCli === 0 && r.git_succeeded, `denies=${r.denies.gitCli}, git ran to its success marker=${r.git_succeeded}`);
  } else {
    add("deny.git_blocked", r.denies.gitCli >= 1);
    add("deny.git_reason_reached_model", r.deny_reason_reached_model.gitCli);
  }
  return c;
}

export type RunFacts = {
  direct: { unauthenticated: number; unauthenticatedServer: number; initialize: number; toolListed: boolean } | null;
  credentialStoreExecAttempts: number;
  stopped: { exitCode: number | null; stateRemoved: boolean } | null;
  workspaces: Record<string, { containerRemoved: boolean; git: boolean; files: number }>;
  /** Every provider/source control the run's stock rows depend on; a missing one fails the run. */
  requiredControls: { provider: string; source: string }[];
  controls: { provider: string; source: string; exit_code: number | null; model_requests: number; hook_fired: number; hook_denied: number; deny_reason_reached_model: boolean; git_succeeded: boolean; error?: string; cleanup: { root_removed: boolean; live_handles: number; errors: string[] } }[];
  errors: string[];
};

/** Checks over the run as a whole. Each failure fails the probe, as a trial check does. */
export function evaluateRun(f: RunFacts): Check[] {
  const c: Check[] = [];
  const add = (id: string, ok: boolean, detail?: string) => c.push({ id, ok, ...(detail ? { detail } : {}) });
  add("run.no_errors", f.errors.length === 0, f.errors.join("; "));
  add("run.mcp_rejects_unauthenticated", f.direct?.unauthenticated === 401 && f.direct.unauthenticatedServer === 401, `recorder ${f.direct?.unauthenticated ?? "not reached"}, real server listener ${f.direct?.unauthenticatedServer ?? "not reached"}`);
  add("run.mcp_authenticated_initialize", f.direct?.initialize === 200 && f.direct.toolListed, `status ${f.direct?.initialize ?? "not reached"}, debug_echo listed ${f.direct?.toolListed ?? false}`);
  add("run.no_credential_store_exec", f.credentialStoreExecAttempts === 0, `${f.credentialStoreExecAttempts} attempt(s)`);
  add("run.mcp_stopped_cleanly", f.stopped?.exitCode === 0 && f.stopped.stateRemoved, `exit ${f.stopped?.exitCode ?? "not stopped"}, state removed ${f.stopped?.stateRemoved ?? false}`);
  for (const [repo, w] of Object.entries(f.workspaces)) add(`run.checkout.${repo}`, w.containerRemoved && w.git && w.files > 0, `container removed ${w.containerRemoved}, git ${w.git}, files ${w.files}`);
  for (const k of f.controls) {
    const id = `run.bare_cli.${k.provider}.${k.source === "none" ? "no_config_silent" : `${k.source}_config_fires`}`;
    const ran = !k.error && k.exit_code === 0 && k.model_requests >= 2;
    const clean = k.cleanup.root_removed && k.cleanup.live_handles === 0 && k.cleanup.errors.length === 0;
    // A config source must deny git (so git never ran); with none, git must actually have run.
    const ok = k.source !== "none" ? k.hook_fired >= 1 && k.hook_denied >= 1 && k.deny_reason_reached_model && !k.git_succeeded : k.hook_fired === 0 && k.git_succeeded;
    add(id, ran && clean && ok, `exit ${k.exit_code}, requests ${k.model_requests}, fired ${k.hook_fired}, denied ${k.hook_denied}, git ran ${k.git_succeeded}${k.error ? `, error ${k.error}` : ""}`);
  }
  for (const r of f.requiredControls)
    if (!f.controls.some((k) => k.provider === r.provider && k.source === r.source)) add(`run.bare_cli.${r.provider}.${r.source}.missing`, false, "stock rows ran without this bare-CLI control");
  return c;
}

/** Strips anything host-specific from free text before it lands in the committed summary. */
export function scrub(s: string): string {
  return s
    .replace(/\/(Users|home|private|var|tmp)\/[^\s'"`)]*/g, "<path>")
    .replace(/sk-synthetic-mt5495-[0-9a-f-]+/g, "<synthetic-key>")
    .replace(/synthetic-mt5495-[0-9a-f-]+/g, "<synthetic-token>")
    .slice(0, 200);
}

type Row = { plan: PlanLike; result: TrialResult; checks: Check[] };

export type Cell = "measured" | "simulated" | "blocked" | "untested";

export function summarize(o: {
  results: Row[];
  runChecks: Check[];
  controls: unknown[];
  direct: { unauthenticated: number; unauthenticatedServer: number; initialize: number; toolListed: boolean } | null;
  trustModes: { mode: string; listed: number; trust: string[] }[] | null;
  credentialStoreExecAttempts: number;
  mcpVersion: string | null;
  stopped: { exitCode: number | null; stateRemoved: boolean } | null;
  versions: unknown;
  workspaces: unknown;
  wallMs: number;
}) {
  const trials = o.results.map(({ plan, result: r, checks }) => ({
    repo: plan.repo,
    provider: plan.provider,
    treatment: plan.treatment,
    placement: plan.placement,
    ...(plan.control ? { control: plan.control } : {}),
    passed: checks.every((k) => k.ok),
    failed_checks: checks.filter((k) => !k.ok).map((k) => ({ id: k.id, ...(k.detail ? { detail: scrub(k.detail) } : {}) })),
    checks: checks.length,
    hooks_fired: r.hooks_fired,
    denies: r.denies,
    deny_reason_reached_model: r.deny_reason_reached_model,
    hook_events: r.hook_log.map((l) => `${l.event}:${l.tool}:${l.hook}:${l.decision}`),
    generated_file_changed: r.generated_file_changed,
    target_file_changed: r.target_file_changed,
    target_edit_exact: r.target_edit_exact,
    git_succeeded: r.git_succeeded,
    recovery_ls_ran: r.recovery_ls_ran,
    native_edit_calls: r.native_edit_calls,
    mcp: { offered: r.mcp.offered, invoked: r.mcp.calls.includes("debug_echo"), echoed: r.mcp.echoed },
    tool_calls: r.tool_calls,
    offered_builtin: r.offered_builtin,
    edit_path: r.edit_path,
    tool_errors: r.tool_errors.map(scrub),
    ...(r.setup_error ? { setup_error: scrub(r.setup_error) } : {}),
    ...(r.extension ? { extension: { injections: r.extension.injections, failures: r.extension.failures.map(scrub) } } : {}),
    ...(r.patch ? { patch: r.patch } : {}),
    setup: r.setup,
    cleanup: r.cleanup,
    timings_ms: r.timings_ms,
  }));
  return {
    task: "mt#5495",
    generated_by: "evals/feasibility/vercel_hooks/probe.ts",
    live_model_calls: 0,
    host_credential_store_exec_attempts: o.credentialStoreExecAttempts,
    scripted_model: "../vercel/upstream.ts (fixed generic sequence; never reads the task)",
    versions: o.versions,
    minsky_mcp: { server: "minsky mcp start --http --require-auth (real bundle, disposable state)", version: o.mcpVersion, unauthenticated_status: o.direct?.unauthenticated ?? null, unauthenticated_status_real_listener: o.direct?.unauthenticatedServer ?? null, initialize_status: o.direct?.initialize ?? null, debug_echo_listed: o.direct?.toolListed ?? false, stop: o.stopped },
    bare_cli_controls: o.controls,
    run_checks: o.runChecks.map((k) => ({ id: k.id, ok: k.ok, ...(k.detail ? { detail: scrub(k.detail) } : {}) })),
    codex_hook_trust_modes: o.trustModes,
    workspaces: o.workspaces,
    wall_ms: o.wallMs,
    totals: { trials: trials.length, passed: trials.filter((t) => t.passed).length, run_checks: o.runChecks.length, run_checks_passed: o.runChecks.filter((k) => k.ok).length },
    trials,
  };
}
