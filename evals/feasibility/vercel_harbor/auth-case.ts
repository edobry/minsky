#!/usr/bin/env bun
/**
 * One authentication case (mt#5496), run as its own process by `auth.ts`: `sandbox-exec` denies the operator's
 * credential stores (~/.claude, ~/.claude.json, ~/.codex, ~/Library/Keychains) and execution of
 * /usr/bin/security, HOME is a disposable directory, `keychain-stub.ts` is preloaded, and every credential is
 * synthetic. The CLI runs inside a disposable task container with no network; its one peer is the scripted
 * host upstream through the stdio relay. Prints one JSON line.
 *
 * What this separates (and the summary keeps separate):
 * - MEASURED: which host the adapter routes each mode to, what it puts in the container (placeholder vs
 *   credential), which proxy rules it registers on the sandbox, whether a login refresh runs on the host and
 *   writes the host store, and that a vendor host is refused rather than falling back to a key or a gateway.
 * - SIMULATED: the provider's egress proxy that swaps the placeholder for the credential. Here it is the
 *   scripted upstream applying the recorded rules (base URL overridden to the upstream). No real provider
 *   traffic is intercepted: the real vendor hosts are only ever CONNECT-refused.
 *
 * Usage: bun --preload ./keychain-stub.ts auth-case.ts <claude-code|codex> <case> <variant>
 */
import { HarnessAgent } from "@ai-sdk/harness/agent";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DockerTaskSandbox } from "./docker-sandbox.ts";
import { loadTask } from "./harbor-task.ts";
import { PROVIDERS, syntheticJwt, type ProviderId } from "./providers.ts";
import { variantDir, type Variant } from "./stage.ts";
import { INCONTAINER, leaseFromEnv } from "./trial.ts";
import { Upstream } from "./upstream.ts";

const [providerId, name, variant] = process.argv.slice(2) as [ProviderId, string, Variant];
const p = PROVIDERS[providerId];
const FAKE_HOME = process.env.HOME!;
const now = Math.floor(Date.now() / 1000);
const SYN = {
  apiKey: "sk-synthetic-direct-mt5496",
  gateway: "vck-synthetic-gateway-mt5496",
  access: syntheticJwt("access-mt5496", now + 3600),
  expiring: syntheticJwt("expiring-mt5496", now - 60),
  refresh: "rt-synthetic-mt5496",
  rotated: syntheticJwt("rotated-mt5496", now + 7200),
};
const scrub = (s: string) => Object.entries(SYN).reduce((acc, [k, v]) => acc.split(v).join(`<synthetic:${k}>`), s);

// Token refresh runs in THIS (host) process with the global fetch; the adapters expose no seam for it, so the
// three token hosts are answered here and nothing else leaves (sandbox-exec allows loopback only).
const tokenCalls: { url: string; grant?: string }[] = [];
const TOKEN_HOSTS = ["platform.claude.com", "auth.openai.com", "console.anthropic.com"];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
  if (!TOKEN_HOSTS.includes(url.hostname)) return realFetch(input as RequestInfo, init);
  const grant = (() => {
    try {
      return JSON.parse(String(init?.body)).grant_type;
    } catch {
      return new URLSearchParams(String(init?.body ?? "")).get("grant_type") ?? undefined;
    }
  })();
  tokenCalls.push({ url: `${url.origin}${url.pathname}`, grant });
  return name === "login-refresh-revoked"
    ? Response.json({ error: "invalid_grant" }, { status: 400 })
    : Response.json({ access_token: SYN.rotated, refresh_token: `${SYN.refresh}-rotated`, expires_in: 7200, id_token: SYN.rotated });
}) as typeof fetch;

function writeHostStore(): string {
  if (p.id === "claude-code") {
    const dir = join(FAKE_HOME, ".claude");
    mkdirSync(dir, { recursive: true });
    const f = join(dir, ".credentials.json");
    writeFileSync(f, JSON.stringify({ claudeAiOauth: { accessToken: SYN.expiring, refreshToken: SYN.refresh, expiresAt: Date.now() - 60_000 } }), { mode: 0o600 });
    return f;
  }
  const dir = join(FAKE_HOME, ".codex");
  mkdirSync(dir, { recursive: true });
  const f = join(dir, "auth.json");
  writeFileSync(f, JSON.stringify({ auth_mode: "chatgpt", tokens: { access_token: SYN.expiring, refresh_token: SYN.refresh, account_id: "acct-synthetic-mt5496" } }), { mode: 0o600 });
  return f;
}
const storeEnv = () => (p.id === "claude-code" ? { CLAUDE_CONFIG_DIR: join(FAKE_HOME, ".claude") } : { CODEX_HOME: join(FAKE_HOME, ".codex") });
const sha = (f: string) => (existsSync(f) ? createHash("sha256").update(readFileSync(f)).digest("hex").slice(0, 12) : null);

const task = loadTask(process.env.MT5496_TASK_DIR!);
const lease = leaseFromEnv();
const up = new Upstream();
up.script = ({ provider }) => ({ text: `${provider} scripted reply` });
const sb = await DockerTaskSandbox.create({
  image: task.image, workdir: task.workdir, upstreamPort: up.port, stage: { [p.id]: variantDir(variant) },
  inContainerDir: INCONTAINER, memoryMb: lease.memoryMb, reservation: lease.reservation, reservationLabel: lease.reservationLabel,
});
up.getTransformations = () => sb.transformations;

const viaUpstream = p.directEnv(up.url, ""); // base URL only: the SIMULATED provider proxy
let auth: any;
let storeFile: string | undefined;
let refreshCallbacks = 0;
let getSandbox: () => Promise<any> = async () => sb;
switch (name) {
  case "direct-no-gateway": // API-key mode, no gateway key anywhere: routed to the upstream, placeholder only
    auth = { mode: "direct", env: p.directEnv(up.url, SYN.apiKey) };
    break;
  case "login-env-base-url-override": // subscription token AND a base URL pointing at the upstream: is it honoured?
    auth = { mode: "login", env: { ...p.loginEnv({ accessToken: SYN.access }), ...viaUpstream } };
    break;
  case "login-env-vendor-host": // subscription token, real vendor host: refused at CONNECT, nothing falls back
    auth = { mode: "login", env: p.loginEnv({ accessToken: SYN.access }) };
    break;
  case "login-host-store-refresh": // expired token in a synthetic host store: refreshed on the HOST
  case "login-refresh-revoked": // the same, refresh refused: must fail closed
    storeFile = writeHostStore();
    auth = { mode: "login", readHostUserCredentials: true, env: { ...storeEnv(), ...viaUpstream }, onCredentialsRefresh: () => void refreshCallbacks++ };
    break;
  case "login-no-request-transformations": {
    // A sandbox that cannot register proxy rules: the adapter must refuse rather than hand the token over.
    const { addRequestTransformations: _a, setRequestTransformations: _s, ...rest } = Object.assign({}, sb, { description: sb.description });
    getSandbox = async () => rest;
    auth = { mode: "login", env: { ...p.loginEnv({ accessToken: SYN.access }), ...viaUpstream } };
    break;
  }
  default:
    throw new Error(`unknown case ${name}`);
}
const storeBefore = storeFile ? sha(storeFile) : null;
const out: Record<string, any> = { provider: p.id, case: name, variant };
const t0 = performance.now();
try {
  const agent = new HarnessAgent({ harness: p.harness(), getSandboxSession: getSandbox, model: p.model, sandboxConfig: { workDir: "." }, auth } as any);
  const session = await agent.createSession({ sandboxId: sb.id });
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(new Error("probe timeout")), 150_000);
  const watch = setInterval(() => {
    if (up.connects.length) setTimeout(() => abort.abort(new Error("egress refused; aborting")), 3000);
  }, 250);
  const errors: string[] = [];
  try {
    const r = await agent.stream({ session, prompt: "Probe turn.", abortSignal: abort.signal });
    for await (const part of r.fullStream as AsyncIterable<any>) if (part.type === "error" || part.type === "tool-error") errors.push(String(part.error).slice(0, 300));
  } catch (e) {
    errors.push(`${(e as Error).name}: ${(e as Error).message}`.slice(0, 300));
  } finally {
    clearTimeout(timer);
    clearInterval(watch);
  }
  out.outcome = errors.length ? "error" : "completed";
  out.errors = errors.map(scrub);
} catch (e) {
  out.outcome = "refused";
  out.errors = [scrub(`${(e as Error).name}: ${(e as Error).message}`.slice(0, 400))];
}
out.elapsed_ms = Math.round(performance.now() - t0);
out.proxy_rules = (sb.transformations as any[]).map((t) => ({
  host: t.match.host,
  path: t.match.path ?? null,
  placeholder_header: (t.match.headers ?? []).map((h: any) => h.key.exact).join(",") || null,
  injects: Object.keys(t.transform.headers),
  injects_synthetic: Object.entries(SYN).filter(([, v]) => JSON.stringify(t.transform.headers).includes(v)).map(([k]) => k),
}));
// SIMULATED swap: the CLI's real request to the vendor host is TLS and is only ever CONNECT-refused, so the
// recorded rules are replayed offline against synthetic requests: with the placeholder (must swap), without it
// and to another host (must not).
out.offline_rule_replay = (sb.transformations as any[]).map((t) => {
  const path = t.match.path?.exact ?? t.match.path?.startsWith ?? p.apiPath;
  const headers = Object.fromEntries((t.match.headers ?? []).map((h: any) => [h.key.exact, h.value?.exact ?? ""]));
  const at = (host: string, hs: Record<string, string>) => {
    const url = new URL(`https://${host}${path}`);
    const r = up.apply(new Request(url, { method: "POST", headers: hs }), url);
    return { swapped: r.transformed, injects_synthetic: Object.entries(SYN).filter(([, v]) => JSON.stringify(r.after).includes(v)).map(([k]) => k) };
  };
  return { host: t.match.host, with_placeholder: at(t.match.host, headers), without_placeholder: at(t.match.host, {}), other_host: at("example.com", headers) };
});
out.requests_reaching_upstream = up.seen.map((s) => `${s.kind}${s.transformed ? "+swapped" : ""}`);
out.egress_refused = [...new Set(up.connects)];
out.gateway_contacted = up.connects.some((h) => /gateway|vercel/.test(h)) || up.seen.some((s) => JSON.stringify(s.before).includes(SYN.gateway));
out.sandbox_env_keys_with_credential_names = [...new Set(sb.spawns.flatMap((s) => s.envKeys).filter((k) => /KEY|TOKEN|OAUTH|AUTH/.test(k)))];
out.synthetic_values_in_sandbox_env = Object.entries(SYN).filter(([, v]) => sb.spawns.some((s) => JSON.stringify(s.env).includes(v))).map(([k]) => k);
const files = await sb.run({ command: `for v in ${Object.values(SYN).map((v) => `'${v}'`).join(" ")}; do grep -rIl -- "$v" /tmp/mt5496-home ${task.workdir} 2>/dev/null | head -1; done` });
out.synthetic_values_in_sandbox_files = files.stdout.trim() ? files.stdout.trim().split("\n").length : 0;
out.stubbed_credential_backend_calls = (globalThis as any).__stubbedCredentialExec;
out.token_endpoint_calls = tokenCalls;
out.on_credentials_refresh_calls = refreshCallbacks;
if (storeFile) {
  const after = readFileSync(storeFile, "utf8");
  out.host_store = { changed: storeBefore !== sha(storeFile), now_holds_rotated_token: after.includes(SYN.rotated) };
}
await sb.destroy();
out.container_removed = !sb.exists();
up.stop();
console.log(JSON.stringify(out));
process.exit(0);
