#!/usr/bin/env bun
/**
 * Derives the README's capability matrix and setup counts from summary.json (mt#5496), so the report cannot
 * drift from the measurement: `unit.test.ts` fails if any derived line is missing from README.md.
 *
 * Cell grammar: `M` measured, `S` simulated, `B` blocked, `U` untested, followed by the tasks it held on.
 * Run `bun report.ts` to print the lines to paste.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

type Summary = Record<string, any>;
const short = (task: string) => (/NodeBB/.test(task) ? "NodeBB" : /element/i.test(task) ? "Element" : /ansible/i.test(task) ? "Ansible" : task.slice(0, 20));
const PROVIDERS = ["claude-code", "codex"] as const;

function cell(status: string, tasks: string[], note?: string): string {
  return `${status}${tasks.length ? ` (${tasks.join(", ")})` : ""}${note ? ` ${note}` : ""}`;
}

/** Capability rows, one cell per provider. */
export function matrix(s: Summary): string[] {
  const trials: any[] = s.trials ?? [];
  const tasks: string[] = (s.tasks ?? []).map((t: any) => t.name);
  const rows: [string, (p: string) => string][] = [];
  const completedOn = (p: string, pred: (t: any) => boolean) => tasks.filter((t) => trials.some((x) => x.provider === p && x.task === t && x.outcome === "completed" && pred(x))).map(short);
  const portableOn = (p: string) => completedOn(p, (x) => x.portable_variant && x.variant !== "codex-nonode");
  rows.push(["Adapter bootstrap from its own recipe, unmodified build", (p) => (portableOn(p).length ? cell("M", portableOn(p)) : cell("B", [], "(see failures)"))]);
  rows.push(["Native command + native edit in the task repo", (p) => cell("M", completedOn(p, (x) => x.patch_is_scripted_edit && x.tool_calls.length >= 2))]);
  rows.push(["Patch extraction (git diff of the task worktree)", (p) => cell("M", completedOn(p, (x) => x.patch_files?.length > 0 && x.bootstrap_outside_workdir))]);
  // Grading counts only where the task's own gold patch grades 1 here; a task whose runner crashes under
  // emulation is reported blocked without setup, and measured only through its separate onboarding workaround.
  const evaluable = (t: string) => (s.grading_controls ?? []).some((g: any) => g.task === t && g.evaluable_here);
  rows.push(["Grading by the task's verifier in a fresh container", (p) => {
    const ok = completedOn(p, (x) => x.grade?.reward === 0 && x.grade?.applied && evaluable(x.task));
    const blocked = tasks.filter((t) => !evaluable(t)).map((t) => {
      const w = (s.onboarding_workarounds ?? []).find((o: any) => o.task === t);
      const fixed = w?.gold?.reward === 1 && w?.empty?.reward === 0 && (w?.trials ?? []).some((x: any) => x.provider === p && x.grade?.reward === 0);
      return `${short(t)} B without setup${fixed ? ", M with onboarding workaround" : ""}`;
    });
    return [cell("M", ok), ...blocked].join("; ");
  }]);
  rows.push(["Cleanup: container removed, placeholder revoked", (p) => cell("M", completedOn(p, (x) => x.cleanup?.container_removed && x.credential?.placeholder_after_destroy_status === 401))]);
  rows.push(["No egress but the scripted model (no network, CONNECT refused)", (p) => cell("M", completedOn(p, (x) => /unreachable/i.test(x.containment?.external_direct_ip?.err ?? "") && /403/.test(x.containment?.external_via_proxy?.err ?? "")))]);
  const auth = (p: string, c: string) => (s.auth ?? []).find((a: any) => a.provider === p && a.case === c);
  rows.push(["API-key mode, no gateway: placeholder in container, swap at proxy", (p) => {
    const a = auth(p, "direct-no-gateway");
    return a ? (a.requests_reaching_upstream?.some((r: string) => r.includes("+swapped")) ? "S (proxy simulated; routing measured)" : "B") : "U";
  }]);
  rows.push(["Subscription (login) token via proxy rules", (p) => {
    const a = auth(p, "login-env-base-url-override");
    if (!a) return "U";
    const rp = a.offline_rule_replay ?? [];
    const sound = rp.length > 0 && rp.every((x: any) => x.with_placeholder.swapped && !x.without_placeholder.swapped && !x.other_host.swapped);
    const pinned = (a.requests_reaching_upstream ?? []).length === 0;
    return sound ? `S (rules replayed offline${pinned ? "; CLI ignores base URL, pins vendor host" : ""})` : `B (${a.outcome})`;
  }]);
  rows.push(["Subscription token to the real vendor host", (p) => {
    const a = auth(p, "login-env-vendor-host");
    return a ? (a.egress_refused?.length && !a.requests_reaching_upstream?.length ? "B (CONNECT refused by design; no fallback)" : "M?") : "U";
  }]);
  rows.push(["Host-store refresh on the host, rotated token stays host-side", (p) => {
    const a = auth(p, "login-host-store-refresh");
    return a ? (a.token_endpoint_calls?.length ? `S (synthetic store; refresh ${a.host_store?.now_holds_rotated_token ? "written back" : "not written back"})` : "B (no refresh attempted)") : "U";
  }]);
  rows.push(["Harbor `exec`-only environment as the sandbox", (p) => {
    const h = (s.harbor_exec_only ?? []).find((x: any) => x.provider === p);
    return h ? (h.refused_spawns > 0 ? "B (needs stdin streaming)" : "M?") : "U";
  }]);
  rows.push(["Real subscription inference (matched trial)", () => "U (out of scope: no live inference)"]);
  return [
    `| Capability | Claude Code | Codex |`,
    `| --- | --- | --- |`,
    ...rows.map(([name, f]) => `| ${name} | ${f(PROVIDERS[0])} | ${f(PROVIDERS[1])} |`),
  ];
}

/** Per-task, per-provider setup that went beyond the generic code: which variant had to be chosen and why. */
export function setup(s: Summary): string[] {
  const out = [`| Task | Provider | Variant used | Extra setup beyond generic code | Grading setup | Turn incl. bootstrap ms | Total trial ms | Grade ms |`, `| --- | --- | --- | --- | --- | --- | --- | --- |`];
  for (const t of s.tasks ?? []) {
    for (const p of PROVIDERS) {
      const tries = (s.trials ?? []).filter((x: any) => x.provider === p && x.task === t.name);
      const ok = tries.find((x: any) => x.outcome === "completed");
      const extra = !ok
        ? "blocked"
        : ok.variant === "codex-nonode"
          ? "1 config entry (select no-node launcher variant)"
          : ok.variant === "claude-code-arm64"
            ? "host-only: arm64 build + musl loader (not needed on amd64 hosts)"
            : "none";
      const g = (s.grading_controls ?? []).find((x: any) => x.task === t.name);
      const w = (s.onboarding_workarounds ?? []).find((x: any) => x.task === t.name);
      const gradingSetup = g?.evaluable_here
        ? "none"
        : w
          ? `${w.cost.read_only_mounts.length} read-only mount + ${w.cost.env_entries.length} env entry (${g?.blocker ?? "blocked"})`
          : `blocked (${g?.blocker ?? "unknown"})`;
      out.push(`| ${short(t.name)} | ${p} | ${ok?.variant ?? "-"} | ${extra} | ${gradingSetup} | ${ok?.timings_ms?.turn_incl_bootstrap_ms ?? "-"} | ${ok?.timings_ms?.total_ms ?? "-"} | ${ok?.timings_ms?.grade_ms ?? "-"} |`);
    }
  }
  return out;
}

export function reportMatches(readme: string, lines: string[]): { ok: boolean; missing: string[] } {
  const missing = lines.filter((l) => !readme.includes(l));
  return { ok: missing.length === 0, missing };
}

if (import.meta.main) {
  const s = JSON.parse(readFileSync(join(import.meta.dir, "summary.json"), "utf8"));
  console.log([...matrix(s), "", ...setup(s)].join("\n"));
}
