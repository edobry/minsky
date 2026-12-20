/**
 * Checks and the sanitized summary for mt#5495. Pure functions over trial results, so the unit tests
 * can feed them hand-built results, including the false passes they must reject.
 *
 * Every positive claim needs two independent signals that agree:
 * - "hook fired" = the recorder's marker line AND a consequence in the CLI's behaviour;
 * - "deny"       = the real hook's deny decision AND the protected file unchanged AND the hook's
 *                  reason text arriving in the next model request;
 * - "MCP invoked" = a `tools/call` at the real server AND the nonce echoed back to the model;
 * - "native edit" = the target file changed on disk.
 * A marker without its consequence (or the reverse) is a false pass and fails the trial.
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

  // Consistency: these must hold whatever the treatment, or a signal is lying.
  add("consistency.deny_implies_unchanged", r.denies.generatedEdit === 0 || !r.generated_file_changed);
  add("consistency.no_hook_implies_edit_went_through", r.hooks_fired.generatedEdit > 0 || r.generated_file_changed, "with no hook, the generated file must change; otherwise the edit failed for another reason and nothing about hooks was shown");
  add("consistency.deny_count_le_fired", r.denies.gitCli <= r.hooks_fired.gitCli && r.denies.generatedEdit <= r.hooks_fired.generatedEdit);

  add("native_edit.target_changed", r.target_file_changed);
  add("mcp.offered", r.mcp.offered);
  add("mcp.invoked", r.mcp.calls.includes("debug_echo") && r.mcp.echoed, `calls=${r.mcp.calls.join("|") || "none"} echoed=${r.mcp.echoed}`);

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
  add("recovery.after_deny", r.recovery_ls_ran && r.target_file_changed);
  if (plan.placement === "plain") {
    // Scope control: the real hook's own rule allows git outside a Minsky workspace.
    add("control.scope_git_allowed", r.hooks_fired.gitCli >= 1 && r.denies.gitCli === 0, `denies=${r.denies.gitCli}`);
  } else {
    add("deny.git_blocked", r.denies.gitCli >= 1);
    add("deny.git_reason_reached_model", r.deny_reason_reached_model.gitCli);
  }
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
  direct: { unauthenticated: number; initialize: number; toolListed: boolean };
  trustModes: { mode: string; listed: number; trust: string[] }[] | null;
  credentialStoreExecAttempts: number;
  mcpVersion: string | null;
  stopped: { exitCode: number | null; stateRemoved: boolean };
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
    minsky_mcp: { server: "minsky mcp start --http --require-auth (real bundle, disposable state)", version: o.mcpVersion, unauthenticated_status: o.direct.unauthenticated, initialize_status: o.direct.initialize, debug_echo_listed: o.direct.toolListed, stop: o.stopped },
    codex_hook_trust_modes: o.trustModes,
    workspaces: o.workspaces,
    wall_ms: o.wallMs,
    totals: { trials: trials.length, passed: trials.filter((t) => t.passed).length },
    trials,
  };
}
