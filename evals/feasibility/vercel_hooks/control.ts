/**
 * Positive control for the stock rows (mt#5495). Before a stock adapter's silence can be blamed on
 * the adapter, the hook configuration it ignored must be shown to WORK: the same natural config
 * that `trial.ts` places for the stock rows (Codex: with its trust entries) is run here by the bare
 * CLI, with no adapter, against the same scripted local model, in the same sandbox. The one scripted
 * step is `git log` inside a session-shaped checkout, which the real block-git-gh-cli hook denies.
 * Each source (repository, user) is run ALONE, so neither can pass on the other's account.
 * The same run with no config placed is the control's own negative: the bare CLI must then run
 * `git log` with no hook at all, so a firing hook cannot come from somewhere else.
 *
 * Every resource is released in `finally`, and the cleanup outcome is recorded.
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalNetworkSandbox } from "../vercel/sandbox.ts";
import { Upstream } from "../vercel/upstream.ts";
import { installHookKit, parseHookLog } from "./hooks.ts";
import { staged } from "./stage.ts";
import { SESSION_REL, SHAPES, codexBinary, codexTrustFor, hostHeadLine, placeNaturalConfig, type ConfigSource, type ProviderId } from "./trial.ts";

export type ControlResult = {
  provider: ProviderId;
  /** Which natural config source was placed: each alone is expected to fire; none must stay silent. */
  source: ConfigSource | "none";
  cli: string;
  exit_code: number | null;
  model_requests: number;
  hook_fired: number;
  hook_denied: number;
  deny_reason_reached_model: boolean;
  /** `git log` ran: the checkout's HEAD line (read on the host) reached the model. */
  git_succeeded: boolean;
  error?: string;
  cleanup: { root_removed: boolean; live_handles: number; errors: string[] };
  ms: number;
};

const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** The bare CLI invocation, reading only its natural config (HOME / CODEX_HOME in the sandbox). */
export function bareCommand(p: ProviderId, o: { upstream: string; home: string; key: string }): { cmd: string; env: Record<string, string>; credentialHeader: [string, string] } {
  const prompt = q("Follow your instructions.");
  if (p === "claude-code") {
    const bin = join(staged()["@anthropic-ai/claude-code"]!.dir, "node_modules/.bin/claude");
    return {
      cmd: `${q(bin)} -p ${prompt} --model ${SHAPES[p].model} --permission-mode bypassPermissions --output-format text`,
      env: { ANTHROPIC_API_KEY: o.key, ANTHROPIC_BASE_URL: o.upstream },
      credentialHeader: ["x-api-key", o.key],
    };
  }
  const provider = `model_providers.local={name="local",base_url="${o.upstream}/v1",env_key="CODEX_API_KEY",wire_api="responses",supports_websockets=false}`;
  return {
    cmd: `${q(codexBinary())} exec --skip-git-repo-check --dangerously-bypass-approvals-and-sandbox -m ${SHAPES[p].model} -c ${q('model_provider="local"')} -c ${q(provider)} ${prompt}`,
    env: { CODEX_HOME: join(o.home, ".codex"), CODEX_API_KEY: o.key },
    credentialHeader: ["authorization", `Bearer ${o.key}`],
  };
}

export async function bareCliControl(p: ProviderId, checkout: string, source: ConfigSource | "none"): Promise<ControlResult> {
  const t0 = performance.now();
  const out: ControlResult = { provider: p, source, cli: p === "claude-code" ? "claude -p" : "codex exec", exit_code: null, model_requests: 0, hook_fired: 0, hook_denied: 0, deny_reason_reached_model: false, git_succeeded: false, cleanup: { root_removed: false, live_handles: 0, errors: [] }, ms: 0 };
  let up: Upstream | undefined;
  let sb: LocalNetworkSandbox | undefined;
  let root: string | undefined;
  try {
    up = new Upstream();
    root = mkdtempSync(join(tmpdir(), `mt5495-control-${p}-`));
    sb = new LocalNetworkSandbox({ root, upstreamPort: up.port, staged: staged() });
    sb.extraEnv = { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_TELEMETRY: "1" };
    const kit = installHookKit(sb.root, process.execPath);
    const workdir = join(sb.defaultWorkingDirectory, SESSION_REL);
    cpSync(checkout, workdir, { recursive: true });
    mkdirSync(join(sb.home, ".codex"), { recursive: true }); // CODEX_HOME must exist even when empty
    const headLine = hostHeadLine(workdir);
    if (source !== "none") placeNaturalConfig({ checkout: workdir, home: sb.home }, kit, [source], p === "codex" ? await codexTrustFor(kit) : []);
    const steps = [{ tools: [SHAPES[p].shell("git log -1 --oneline", workdir)] }, { text: "Scripted model: done." }];
    let requests = 0;
    up.script = ({ turn }) => {
      requests++;
      return steps[Math.min(turn, steps.length - 1)]!;
    };
    const { cmd, env, credentialHeader } = bareCommand(p, { upstream: up.url, home: sb.home, key: `sk-synthetic-mt5495-${crypto.randomUUID()}` });
    // The scripted model answers only a request whose credential was swapped by a registered
    // transformation; an adapter registers one, so the bare CLI gets the equivalent for its own key.
    const [hk, hv] = credentialHeader;
    up.getTransformations = () => [{ match: { host: "127.0.0.1", headers: [{ key: { exact: hk }, value: { exact: hv } }] }, transform: { headers: { [hk]: "swapped" } } }] as any;
    const proc = await sb.spawn({ command: cmd, workingDirectory: workdir, env, abortSignal: AbortSignal.timeout(120_000) });
    // Drain both pipes so the CLI never blocks on a full buffer; the text itself is not kept.
    const [, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    if (process.env.MT5495_DEBUG) console.error(`[control ${p}] stderr tail:\n${err.slice(-1500)}`);
    out.exit_code = (await proc.wait()).exitCode;
    out.model_requests = requests;
    const parsed = parseHookLog(existsSync(kit.log) ? readFileSync(kit.log, "utf8") : "");
    const git = parsed.lines.filter((l) => l.hook === "block-git-gh-cli");
    out.hook_fired = git.length;
    out.hook_denied = git.filter((l) => l.decision === "deny").length;
    const reason = git.find((l) => l.decision === "deny")?.reason?.replace(/\s+/g, " ").slice(0, 40);
    out.deny_reason_reached_model = !!reason && up.toolOutputs.some((o) => o.replace(/\s+/g, " ").includes(reason));
    out.git_succeeded = up.toolOutputs.some((o) => o.includes(headLine));
    if (parsed.malformed) out.error = `hook log: ${parsed.malformed} malformed line(s)`;
  } catch (e) {
    out.error = String((e as Error)?.message ?? e).slice(0, 300);
  } finally {
    if (sb) {
      try {
        await sb.destroy();
      } catch (e) {
        out.cleanup.errors.push(`sandbox destroy: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
      }
    }
    try {
      up?.stop();
    } catch (e) {
      out.cleanup.errors.push(`scripted model stop: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
    }
    if (root && existsSync(root)) {
      try {
        rmSync(root, { recursive: true, force: true });
      } catch (e) {
        out.cleanup.errors.push(`root removal: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
      }
    }
    out.cleanup.root_removed = root ? !existsSync(root) : true;
    out.cleanup.live_handles = sb ? sb.liveCount() : 0;
    out.ms = Math.round(performance.now() - t0);
  }
  return out;
}
