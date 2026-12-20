#!/usr/bin/env bun
/**
 * Renders the results tables of README.md from summary.json (mt#5495), between the
 * `<!-- generated:begin -->` / `<!-- generated:end -->` markers.
 *
 *   bun report.ts          # rewrite the generated block
 *   bun report.ts --check  # exit 1 if README.md does not match summary.json
 *
 * Only the tables are generated; the prose around them states nothing numeric that is not also here.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const HERE = import.meta.dir;
const BEGIN = "<!-- generated:begin (bun report.ts) -->";
const END = "<!-- generated:end -->";

type Trial = {
  repo: string;
  provider: string;
  treatment: string;
  placement: string;
  control?: string;
  passed: boolean;
  failed_checks: { id: string }[];
  checks: number;
  hooks_fired: { gitCli: number; generatedEdit: number };
  denies: { gitCli: number; generatedEdit: number };
  deny_reason_reached_model: { gitCli: boolean; generatedEdit: boolean };
  generated_file_changed: boolean;
  target_file_changed: boolean;
  target_edit_exact: boolean;
  native_edit_calls: number;
  mcp: { offered: boolean; invoked: boolean; echoed: boolean };
  edit_path: string;
  patch?: { version: string; edits: number; added: number; removed: number };
  setup: {
    per_repo: { manual_steps: number; config_entries: number; code_changes: number; custom_commands: number; image_modifications: number; copy_ms: number };
    per_session: { hook_entries: number; mcp_entries: number; codex_trust_entries: number; codex_trust_ms: number | "unmeasured" | null };
    probe_only: { instrument_files: number; natural_config_entries: number; recorder_shim: boolean };
    one_time: { adapter_lines_changed: number; provider_extension: boolean };
  };
  timings_ms: Record<string, number>;
};

export function render(summary: any): string {
  const trials: Trial[] = summary.trials;
  const yn = (b: boolean) => (b ? "yes" : "no");
  const out: string[] = [];
  out.push(`Generated from \`summary.json\`: ${summary.totals.passed}/${summary.totals.trials} trials passed every check, ${summary.totals.run_checks_passed}/${summary.totals.run_checks} run-level checks passed; live model calls: ${summary.live_model_calls}; host credential-store exec attempts: ${summary.host_credential_store_exec_attempts}.`, "");
  out.push("**Every trial**", "");
  out.push("| Repo | CLI | Treatment | Placement | Passed | Hooks fired (shell / edit) | Denied (git / generated) | Deny reason reached model | Generated file changed | Native edit (tool calls / exact / path) | MCP invoked + echoed | ms |");
  out.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const t of trials) {
    out.push(
      `| ${t.repo} | ${t.provider} | ${t.treatment}${t.control ? ` (control: ${t.control})` : ""} | ${t.placement} | ${t.passed ? "yes" : `NO: ${t.failed_checks.map((f) => f.id).join(", ")}`} | ${t.hooks_fired.gitCli} / ${t.hooks_fired.generatedEdit} | ${t.denies.gitCli} / ${t.denies.generatedEdit} | ${yn(t.deny_reason_reached_model.gitCli)} / ${yn(t.deny_reason_reached_model.generatedEdit)} | ${yn(t.generated_file_changed)} | ${t.native_edit_calls} / ${yn(t.target_edit_exact)} / ${t.edit_path} | ${yn(t.mcp.invoked && t.mcp.echoed)} | ${t.timings_ms.total_ms ?? ""} |`
    );
  }
  out.push("", "**Run-level checks** (each failure fails the probe)", "");
  out.push("| Check | Passed | Detail |", "| --- | --- | --- |");
  for (const k of summary.run_checks) out.push(`| ${k.id} | ${yn(k.ok)} | ${k.detail ?? ""} |`);
  out.push("", "**Bare-CLI control: each natural hook config source alone, run by each CLI with no adapter** (fixture, one scripted `git log`)", "");
  out.push("| CLI | Config source placed (alone) | Exit | Model requests | Hook fired | Denied | Reason reached model | git ran (HEAD line reached model) |", "| --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const k of summary.bare_cli_controls) out.push(`| ${k.cli} | ${k.source} | ${k.exit_code} | ${k.model_requests} | ${k.hook_fired} | ${k.hook_denied} | ${yn(k.deny_reason_reached_model)} | ${yn(k.git_succeeded)} |`);
  out.push("", "**Setup effort per trial, by who pays it**", "");
  out.push("Per repository is the only incremental cost. Per session is configuration the integration writes for every session, with no person involved. Probe-only is instrumentation for this measurement that would not ship.", "");
  out.push("| Repo | CLI | Treatment | Per repo: manual steps / config / code / commands / image | Per repo: copy ms | Per session: hook entries / MCP entries / Codex trust entries | Per session: Codex trust ms | Probe-only: instrument files / natural-config entries / recorder shim |");
  out.push("| --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const t of trials) {
    const r = t.setup.per_repo, p = t.setup.per_session, o = t.setup.probe_only;
    out.push(`| ${t.repo} | ${t.provider} | ${t.treatment}${t.control ? ` (control: ${t.control})` : ""} | ${r.manual_steps} / ${r.config_entries} / ${r.code_changes} / ${r.custom_commands} / ${r.image_modifications} | ${r.copy_ms} | ${p.hook_entries} / ${p.mcp_entries} / ${p.codex_trust_entries} | ${p.codex_trust_ms ?? "n/a"} | ${o.instrument_files} / ${o.natural_config_entries} / ${yn(o.recorder_shim)} |`);
  }
  out.push("", "**Patch size (one-time; disposable copy of the released adapter)**", "");
  out.push("| Adapter | Version | Anchored edits | Lines added | Lines removed |", "| --- | --- | --- | --- | --- |");
  const seen = new Set<string>();
  for (const t of trials) {
    if (!t.patch || seen.has(t.provider)) continue;
    seen.add(t.provider);
    out.push(`| ${t.provider} | ${t.patch.version} | ${t.patch.edits} | ${t.patch.added} | ${t.patch.removed} |`);
  }
  if (summary.codex_hook_trust_modes) {
    out.push("", "**Codex hook trust, read from the real CLI's `hooks/list` (no model)**", "");
    out.push("| How the hook is supplied | Codex trust status |", "| --- | --- |");
    for (const m of summary.codex_hook_trust_modes) out.push(`| ${m.mode} | ${m.trust.join(", ") || "not listed"} |`);
  }
  if (summary.workspaces && Object.keys(summary.workspaces).length) {
    out.push("", "**Real-task checkouts (from cached images only)**", "");
    out.push("| Repo | Image | Role | Files | MB | Extract ms (from lock acquisition) | Lock wait ms (not setup) | Reused this run | Container removed | Git |", "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
    for (const [k, w] of Object.entries<any>(summary.workspaces)) out.push(`| ${k} | ${w.image} | ${w.role} | ${w.files} | ${w.mb} | ${w.extract_ms} | ${w.lock_wait_ms ?? "not recorded (extract ms may include it)"} | ${yn(w.cached)} | ${yn(w.container_removed)} | ${yn(w.git)} |`);
  }
  out.push("", `Versions: ${JSON.stringify(summary.versions)}. Minsky MCP: unauthenticated ${summary.minsky_mcp.unauthenticated_status} at the recorder and ${summary.minsky_mcp.unauthenticated_status_real_listener} at the real listener, initialize ${summary.minsky_mcp.initialize_status}, stopped with exit ${summary.minsky_mcp.stop.exitCode}, state removed ${yn(summary.minsky_mcp.stop.stateRemoved)}. Wall time ${Math.round(summary.wall_ms / 1000)} s.`);
  return out.join("\n");
}

export function splice(readme: string, block: string): string {
  const a = readme.indexOf(BEGIN);
  const b = readme.indexOf(END);
  if (a < 0 || b < a) throw new Error("README.md has no generated block markers");
  return `${readme.slice(0, a + BEGIN.length)}\n${block}\n${readme.slice(b)}`;
}

if (import.meta.main) {
  const summary = JSON.parse(readFileSync(join(HERE, "summary.json"), "utf8"));
  const path = join(HERE, "README.md");
  const readme = readFileSync(path, "utf8");
  const next = splice(readme, render(summary));
  if (process.argv.includes("--check")) {
    if (next !== readme) {
      console.error("README.md is out of date with summary.json; run `bun report.ts`");
      process.exit(1);
    }
    console.log("README.md matches summary.json");
  } else {
    writeFileSync(path, next);
    console.log("README.md generated block updated");
  }
}
