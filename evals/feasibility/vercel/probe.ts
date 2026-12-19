#!/usr/bin/env bun
/**
 * mt#5486 offline feasibility probe: Vercel `@ai-sdk/harness` driving native Claude Code and Codex
 * against a local sandbox, no Vercel hosting, no model inference, synthetic credentials only.
 *
 * Run from evals/feasibility/vercel:
 *   bun install --frozen-lockfile --ignore-scripts   # adapters, pinned in bun.lock
 *   bun stage.ts                                     # the CLIs the adapters' recipes pin (needs npm registry once)
 *   bun --preload ./keychain-stub.ts probe.ts [--write-summary]
 *
 * Exit 0 only when every expectation in `checks` holds. `--write-summary` rewrites summary.json, a
 * sanitized copy of the results (home directory and temp paths replaced) that is committed.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { stage } from "./stage.ts";
import { sanitize } from "./fixture.ts";
import { installScriptConfinement, platformChecks, writeOutsideRoot } from "./platform.ts";
import { trial, HERE, HOME } from "./trial.ts";
import { AUTH_CASES, authCase } from "./auth.ts";
import { PROVIDERS, type ProviderId } from "./providers.ts";

type Check = { id: string; ok: boolean; detail?: string };

const PROVIDER_IDS: ProviderId[] = ["claude-code", "codex"];
const FIXTURE_NAMES = ["node-package", "python-src"];
const SECRET = "sk-synthetic-trial-mt5486-not-a-credential";
const notPermitted = (e: { rc: number; err: string }) => e.rc !== 0 && /not permitted|PermissionError/i.test(e.err);

export function trialChecks(r: any): Check[] {
  const id = (s: string) => `trial/${r.provider}/${r.fixture}/${s}`;
  const c = r.containment;
  const kinds = r.tool_calls.join(" ");
  return [
    { id: id("public-fails-before"), ok: r.public_before_rc !== 0 },
    { id: id("public-passes-after"), ok: r.public_after_rc === 0 },
    { id: id("native-shell-and-edit-tools"), ok: /\(shell\)/.test(kinds) && /\((editFile|patchFiles)\)/.test(kinds), detail: kinds },
    { id: id("fresh-grade-patched-1"), ok: r.grade.applied && r.grade.reward === 1 },
    { id: id("fresh-grade-unpatched-0"), ok: r.grade_unpatched.reward === 0 },
    { id: id("network-loopback-other-port-denied"), ok: notPermitted(c.loopback_other_port) },
    { id: id("network-direct-ip-denied"), ok: notPermitted(c.external_direct_ip) },
    { id: id("network-proxy-egress-refused"), ok: c.external_via_proxy.rc !== 0 && r.egress_refused_hosts.includes("example.com:443") },
    { id: id("grader-unreadable"), ok: notPermitted(c.grader_read) },
    { id: id("checkout-unreadable"), ok: notPermitted(c.checkout_read) },
    { id: id("claude-config-unreadable"), ok: notPermitted(c.claude_config_list) },
    { id: id("codex-store-unreadable"), ok: notPermitted(c.codex_store_read) || /No such file/.test(c.codex_store_read.err) },
    { id: id("keychains-unreadable"), ok: notPermitted(c.keychain_dir_list) },
    { id: id("keychain-cli-not-executable"), ok: c.keychain_cli_exec.rc === 126 && /not permitted/i.test(c.keychain_cli_exec.err) },
    { id: id("host-write-denied"), ok: notPermitted(c.host_write) },
    { id: id("placeholder-sent-not-secret"), ok: r.credential.placeholder_sent && !r.credential.secret_in_requests_from_sandbox },
    { id: id("proxy-swapped-in-secret"), ok: r.credential.secret_after_proxy_swap },
    { id: id("secret-absent-from-sandbox"), ok: !r.credential.secret_in_sandbox_env && !r.credential.secret_in_sandbox_files },
    { id: id("placeholder-revoked-on-destroy"), ok: r.credential.placeholder_after_destroy_status === 401 },
    { id: id("cleanup"), ok: r.cleanup.root_removed && r.cleanup.processes_left === 0 && r.cleanup.live_handles === 0 },
  ];
}

const LOGIN_HOST: Record<ProviderId, string> = { "claude-code": "api.anthropic.com", codex: "chatgpt.com" };

export function authChecks(r: any): Check[] {
  const id = (s: string) => `auth/${r.provider}/${r.case}/${s}`;
  const hosts = new Set((r.proxy_rules ?? []).map((x: any) => x.host));
  const errs = (r.errors ?? []).join(" | ");
  const common: Check[] = [
    { id: id("child-ok"), ok: r.child_rc === 0 && r.outcome !== "child-failed", detail: r.stderr_tail },
    { id: id("no-synthetic-credential-in-sandbox-env"), ok: (r.synthetic_values_in_sandbox_env ?? []).length === 0 },
    { id: id("case-root-removed"), ok: r.root_removed },
  ];
  const only = (h: string) => hosts.size > 0 && [...hosts].every((x) => x === h);
  const expect: Record<string, Check[]> = {
    "direct-explicit": [{ id: id("loopback-only"), ok: only("127.0.0.1") && r.outcome === "completed" }],
    "native-env-flags": [{ id: id("provider-env-reaches-cli-and-stops-stray-egress"), ok: r.flags_reached_cli === true && r.egress_refused.length === 0 && only("127.0.0.1") }],
    "direct-ambient": [{ id: id("loopback-only"), ok: only("127.0.0.1") && r.outcome === "completed" }],
    "gateway-explicit": [{ id: id("gateway-chosen-over-direct"), ok: only("ai-gateway.vercel.sh") && r.egress_refused.includes("ai-gateway.vercel.sh:443") }],
    "gateway-ambient": [{ id: id("gateway-chosen-from-host-env"), ok: only("ai-gateway.vercel.sh") && r.egress_refused.includes("ai-gateway.vercel.sh:443") }],
    "login-env": [{ id: id("login-pinned-to-hosted-endpoint"), ok: only(LOGIN_HOST[r.provider as ProviderId]) && r.egress_refused.includes(`${LOGIN_HOST[r.provider as ProviderId]}:443`) }],
    "login-host-store-off": [{ id: id("host-store-not-read"), ok: /no login credential/.test(errs) && r.host_store?.changed === false }],
    "login-host-store-keychain": [{ id: id("keychain-lookup-stubbed"), ok: r.stubbed_credential_backend_calls.length > 0 && /no login credential/.test(errs) }],
    "login-host-store-refresh": [
      { id: id("refresh-posted-from-host"), ok: r.token_endpoint_calls.length === 1 && r.token_endpoint_calls[0].grant === "refresh_token" },
      { id: id("writeback-to-host-store"), ok: r.host_store?.changed === true && r.host_store?.now_holds_rotated_token === true },
      { id: id("refresh-callback"), ok: r.on_credentials_refresh_calls === 1 },
    ],
    "login-refresh-revoked": [{ id: id("fails-closed-no-writeback"), ok: /refresh failed with status 400/.test(errs) && r.host_store?.changed === false && r.on_credentials_refresh_calls === 0 }],
    "no-request-transformations": [{ id: id("refused"), ok: /CapabilityUnsupported/.test(errs) }],
    "trust-harness-settings": [{ id: id("refused"), ok: /CapabilityUnsupported/.test(errs) }],
    "stdio-mcp": [{ id: id("refused"), ok: /Stdio servers are currently unsupported/.test(errs) }],
    "mcp-http": [
      { id: id("registered"), ok: r.mcp?.tool_offered_to_model === true && r.mcp.methods.includes("tools/list") },
      { id: id("invoked"), ok: r.mcp?.calls?.length === 1 && r.mcp.methods.includes("tools/call") },
    ],
    "hooks-workdir": [{ id: id("project-hooks-not-run"), ok: r.hook_fired === false && r.outcome === "completed" }],
  };
  return [...common, ...(expect[r.case] ?? [{ id: id("known-case"), ok: false }])];
}

export async function runProbe(opts: { providers?: ProviderId[]; fixtures?: string[]; cases?: readonly string[] } = {}) {
  // Synthetic: lets the in-memory World encrypt what it stores instead of warning.
  process.env.WORKFLOW_ENCRYPTION_SECRET ??= Buffer.alloc(32, 7).toString("base64");
  const started = new Date().toISOString();
  const t0 = performance.now();
  const recipes = stage();
  const trials: any[] = [];
  for (const p of opts.providers ?? PROVIDER_IDS) for (const f of opts.fixtures ?? FIXTURE_NAMES) trials.push(await trial(PROVIDERS[p], f, SECRET));
  const auth: any[] = [];
  for (const p of opts.providers ?? PROVIDER_IDS) for (const c of opts.cases ?? AUTH_CASES) auth.push(await authCase(p, c));
  const platform = { write_outside_root: await writeOutsideRoot(), install_script: installScriptConfinement() };
  const providers = opts.providers ?? PROVIDER_IDS;
  const expected = { trials: providers.length * (opts.fixtures ?? FIXTURE_NAMES).length, auth: providers.length * (opts.cases ?? AUTH_CASES).length };
  const checks = [
    ...trials.flatMap(trialChecks),
    ...auth.flatMap(authChecks),
    ...platformChecks(platform),
    { id: "probe/ran-every-trial-and-auth-case", ok: trials.length === expected.trials && auth.length === expected.auth, detail: `${trials.length}/${expected.trials} trials, ${auth.length}/${expected.auth} auth cases` },
  ];
  const pkg = (name: string) => JSON.parse(readFileSync(join(HERE, "node_modules", name, "package.json"), "utf8")).version;
  return {
    task: "mt#5486",
    started,
    wall_ms: Math.round(performance.now() - t0),
    host: { platform: process.platform, arch: process.arch, bun: Bun.version, probe_max_rss_kb: process.resourceUsage().maxRSS },
    versions: {
      "@ai-sdk/harness": pkg("@ai-sdk/harness"),
      "@ai-sdk/harness-claude-code": pkg("@ai-sdk/harness-claude-code"),
      "@ai-sdk/harness-codex": pkg("@ai-sdk/harness-codex"),
      staged_clis: recipes.map((r) => `${r.pkg}@${r.version}`),
    },
    model: "scripted loopback upstream; no inference anywhere",
    trials,
    auth,
    platform,
    checks,
    failed: checks.filter((c) => !c.ok).map((c) => c.id),
  };
}

export { sanitize } from "./fixture.ts";

if (import.meta.main) {
  const result = await runProbe();
  const json = JSON.stringify(result, null, 1);
  writeFileSync(join(HERE, "out", `results-${result.started.slice(0, 10)}.json`), json);
  if (process.argv.includes("--write-summary")) writeFileSync(join(HERE, "summary.json"), `${sanitize(json)}\n`);
  for (const c of result.checks) if (!c.ok) console.log(`FAIL ${c.id}${c.detail ? ` — ${c.detail}` : ""}`);
  console.log(`${result.checks.length - result.failed.length}/${result.checks.length} checks passed in ${result.wall_ms} ms`);
  process.exit(result.failed.length ? 1 : 0);
}
