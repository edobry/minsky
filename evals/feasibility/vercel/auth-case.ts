#!/usr/bin/env bun
/**
 * One authentication / capability case (mt#5486), run as its own process by `auth.ts` under
 * `sandbox-exec` (no network but loopback, the operator's home and credential stores unreadable,
 * `/usr/bin/security` not executable) with `keychain-stub.ts` preloaded and a disposable HOME.
 * Every credential below is synthetic. Prints one JSON line.
 *
 * Usage: bun --preload ./keychain-stub.ts auth-case.ts <claude-code|codex> <case>
 */
import { HarnessAgent } from "@ai-sdk/harness/agent";
import { mkdirSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { LocalNetworkSandbox } from "./sandbox.ts";
import { Upstream } from "./upstream.ts";
import { ProbeMcp } from "./mcp.ts";
import { PROVIDERS, syntheticJwt, type ProviderId } from "./providers.ts";
import { staged } from "./trial.ts";

const [providerId, name] = process.argv.slice(2) as [ProviderId, string];
const p = PROVIDERS[providerId];
const ROOT = process.env.MT5486_CASE_ROOT!;
const FAKE_HOME = process.env.HOME!;
const SYN = {
  apiKey: "sk-synthetic-direct-mt5486",
  gateway: "vck-synthetic-gateway-mt5486",
  access: syntheticJwt("access-mt5486", Math.floor(Date.now() / 1000) + 3600),
  expiring: syntheticJwt("expiring-mt5486", Math.floor(Date.now() / 1000) - 60),
  refresh: "rt-synthetic-mt5486",
  rotated: syntheticJwt("rotated-mt5486", Math.floor(Date.now() / 1000) + 7200),
};
const scrub = (s: string) => Object.entries(SYN).reduce((acc, [k, v]) => acc.split(v).join(`<synthetic:${k}>`), s);

// The adapters refresh OAuth tokens with the HOST process's global fetch and expose no seam for it,
// so the token endpoints are simulated here. Everything else passes through (loopback only).
const tokenCalls: { url: string; grant?: string }[] = [];
const TOKEN_HOSTS = ["platform.claude.com", "auth.openai.com", "console.anthropic.com"];
const realFetch = globalThis.fetch;
const tokenMode = name === "login-refresh-revoked" ? "revoked" : "ok";
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
  if (!TOKEN_HOSTS.includes(url.hostname)) return realFetch(input as RequestInfo, init);
  const grant = (() => { try { return JSON.parse(String(init?.body)).grant_type; } catch { return undefined; } })();
  tokenCalls.push({ url: `${url.origin}${url.pathname}`, grant });
  return tokenMode === "revoked"
    ? Response.json({ error: "invalid_grant" }, { status: 400 })
    : Response.json({ access_token: SYN.rotated, refresh_token: `${SYN.refresh}-rotated`, expires_in: 7200 });
}) as typeof fetch;

/** The provider's native host store, as files under the disposable HOME. */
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
  writeFileSync(f, JSON.stringify({ auth_mode: "chatgpt", tokens: { access_token: SYN.expiring, refresh_token: SYN.refresh, account_id: "acct-synthetic-mt5486" } }), { mode: 0o600 });
  return f;
}
const storeEnv = () => (p.id === "claude-code" ? { CLAUDE_CONFIG_DIR: join(FAKE_HOME, ".claude") } : { CODEX_HOME: join(FAKE_HOME, ".codex") });
const sha = (f: string) => (existsSync(f) ? createHash("sha256").update(readFileSync(f)).digest("hex").slice(0, 12) : null);

const up = new Upstream();
const mcp = name === "mcp-http" ? new ProbeMcp() : undefined;
const sb = new LocalNetworkSandbox({ root: join(ROOT, "sandbox"), upstreamPort: up.port, staged: staged(), inheritContainment: true });
up.getTransformations = () => sb.transformations;
const offered: string[] = [];
up.script = ({ turn, body, provider }) => {
  const tools: string[] = (body.tools ?? []).map((t: any) => t.name ?? t.type);
  if (!offered.length) offered.push(...tools);
  if (name === "mcp-http" && turn === 0) {
    const mcpName = tools.find((t) => t.includes("probe_echo")) ?? p.mcpToolName("probe", "probe_echo");
    return { tools: [{ name: mcpName, input: { word: "registered-and-invoked" } }] };
  }
  if (name === "hooks-workdir" && turn === 0) return { tools: [p.shell("echo hook-probe", sb.defaultWorkingDirectory)] };
  return { text: `${provider} scripted reply` };
};

let auth: any = { mode: "direct", env: p.directEnv(up.url, SYN.apiKey) };
let session: any = undefined;
let refreshCallbacks = 0;
let storeFile: string | undefined;
let sandboxConfig: any = { workDir: "." };
let mcpServers: any = undefined;
let getSandbox: () => Promise<any> = async () => sb;
switch (name) {
  case "direct-explicit":
    break;
  case "native-env-flags": // the sandbox provider, not the adapter, owns the CLI's environment
    sb.extraEnv = { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_TELEMETRY: "1", CODEX_DISABLE_TELEMETRY: "1" };
    break;
  case "gateway-explicit": // a gateway key next to a direct key, mode left at its default (auto)
    auth = { env: { ...p.directEnv(up.url, SYN.apiKey), AI_GATEWAY_API_KEY: SYN.gateway } };
    break;
  case "gateway-ambient": // no auth config: the adapter reads the host process environment
    Object.assign(process.env, p.directEnv(up.url, SYN.apiKey), { AI_GATEWAY_API_KEY: SYN.gateway });
    auth = undefined;
    break;
  case "direct-ambient":
    Object.assign(process.env, p.directEnv(up.url, SYN.apiKey));
    auth = undefined;
    break;
  case "login-env":
    auth = { mode: "login", env: { ...p.loginEnv({ accessToken: SYN.access }), ...p.directEnv(up.url, "") } };
    break;
  case "login-host-store-refresh":
  case "login-refresh-revoked":
    storeFile = writeHostStore();
    auth = { mode: "login", readHostUserCredentials: true, env: storeEnv(), onCredentialsRefresh: () => void refreshCallbacks++ };
    break;
  case "login-host-store-keychain": {
    // No credential file, so the host store falls through to the OS keychain: Claude Code always on
    // macOS, Codex when its config.toml selects the keyring. The stub must refuse that lookup.
    const dir = join(FAKE_HOME, p.id === "claude-code" ? ".claude" : ".codex");
    mkdirSync(dir, { recursive: true });
    if (p.id === "codex") writeFileSync(join(dir, "config.toml"), 'cli_auth_credentials_store = "keyring"\n');
    auth = { mode: "login", readHostUserCredentials: true, env: storeEnv() };
    break;
  }
  case "login-host-store-off":
    storeFile = writeHostStore();
    auth = { mode: "login", env: storeEnv() };
    break;
  case "no-request-transformations": {
    const { addRequestTransformations: _a, setRequestTransformations: _s, ...rest } = Object.assign({}, sb, { description: sb.description });
    getSandbox = async () => rest;
    break;
  }
  case "trust-harness-settings":
    sandboxConfig = { workDir: ".", trustPolicy: { workDirHarnessSettings: true } };
    break;
  case "stdio-mcp":
    mcpServers = { minsky: { type: "stdio", command: "minsky", args: ["mcp", "start"] } };
    break;
  case "mcp-http":
    mcpServers = { probe: { url: mcp!.url } };
    break;
  case "hooks-workdir": {
    // A project hook a native CLI would honour if it loaded project settings.
    const marker = join(sb.root, "tmp", "hook-fired");
    const hook = { hooks: { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: `touch ${marker}` }] }] } };
    mkdirSync(join(sb.defaultWorkingDirectory, ".claude"), { recursive: true });
    mkdirSync(join(sb.defaultWorkingDirectory, ".codex"), { recursive: true });
    writeFileSync(join(sb.defaultWorkingDirectory, ".claude", "settings.json"), JSON.stringify(hook));
    writeFileSync(join(sb.defaultWorkingDirectory, ".codex", "hooks.json"), JSON.stringify(hook));
    break;
  }
  default:
    throw new Error(`unknown case ${name}`);
}

const storeBefore = storeFile ? sha(storeFile) : null;
const out: Record<string, unknown> = { provider: p.id, case: name };
const t0 = performance.now();
try {
  const agent = new HarnessAgent({ harness: p.harness(), getSandboxSession: getSandbox, model: p.model, sandboxConfig, ...(auth ? { auth } : {}), ...(mcpServers ? { mcpServers } : {}) } as any);
  session = await agent.createSession({ sandboxId: sb.id });
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(new Error("probe timeout")), 45_000);
  const watch = setInterval(() => { if (up.connects.length) setTimeout(() => abort.abort(new Error("egress refused; aborting")), 1500); }, 200);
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
const rules = sb.transformations as any[];
out.proxy_rules = rules.map((t) => ({
  host: t.match.host,
  path: t.match.path ?? null,
  placeholder_header: (t.match.headers ?? []).map((h: any) => h.key.exact).join(",") || null,
  injects: Object.keys(t.transform.headers),
  injects_synthetic: Object.entries(SYN).filter(([, v]) => JSON.stringify(t.transform.headers).includes(v)).map(([k]) => k),
}));
out.tools_offered_to_model = offered.slice(0, 60);
out.requests_reaching_upstream = up.seen.map((s) => `${s.kind}${s.transformed ? "+swapped" : ""}`);
out.egress_refused = [...new Set(up.connects)];
out.sandbox_env_keys_with_credential_names = [...new Set(sb.spawns.flatMap((s) => s.envKeys).filter((k) => /KEY|TOKEN|OAUTH|AUTH/.test(k)))];
out.synthetic_values_in_sandbox_env = Object.entries(SYN).filter(([, v]) => sb.spawns.some((s) => JSON.stringify(s.env).includes(v))).map(([k]) => k);
out.stubbed_credential_backend_calls = (globalThis as any).__stubbedCredentialExec;
out.token_endpoint_calls = tokenCalls;
out.on_credentials_refresh_calls = refreshCallbacks;
if (storeFile) {
  const after = readFileSync(storeFile, "utf8");
  out.host_store = { changed: storeBefore !== sha(storeFile), now_holds_rotated_token: after.includes(SYN.rotated) };
}
if (mcp) out.mcp = { tool_offered_to_model: offered.some((t) => t.includes("probe_echo")), methods: mcp.methods, calls: mcp.calls };
if (name === "native-env-flags") out.flags_reached_cli = sb.spawns.some((x) => x.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC === "1" && /claude|codex/.test(x.command));
if (name === "hooks-workdir") out.hook_fired = existsSync(join(sb.root, "tmp", "hook-fired"));
await sb.destroy();
mcp?.stop();
up.stop();
console.log(JSON.stringify(out));
process.exit(0);
