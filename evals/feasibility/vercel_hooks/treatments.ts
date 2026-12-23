/**
 * The provider-side extension treatment (mt#5495): no adapter change. A sandbox provider owns
 * `spawn`, `run` and the file calls, so it can put the hooks where each CLI reads them. Pure string
 * rewriting plus a wrapper, so the unit tests run without the adapters installed.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { LocalNetworkSandbox } from "../vercel/sandbox.ts";
import { claudeHooks, codexHooks, codexTrustToml, type CodexListedHook, type HookKit } from "./hooks.ts";

export type ProviderId = "claude-code" | "codex";

export type SandboxLike = LocalNetworkSandbox | ReturnType<typeof extendSandbox>;

const unq = (s: string) => s.replaceAll(`'\\''`, "'");
const qq = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

/**
 * Merges `hooks` into the inline settings the Agent SDK passes on the `claude` command line. Returns
 * the command unchanged when no settings argument is found (the caller records that as a failure).
 */
export function injectClaudeSettingsHooks(command: string, hooks: unknown): { command: string; injected: boolean } {
  const m = command.match(/'--settings'\s+'((?:[^']|'\\'')*)'/) ?? command.match(/'--settings=((?:[^']|'\\'')*)'/);
  if (!m) return { command, injected: false };
  const settings = JSON.parse(unq(m[1]!));
  settings.hooks = { ...(settings.hooks ?? {}), PreToolUse: [...(settings.hooks?.PreToolUse ?? []), ...((hooks as any).PreToolUse ?? [])] };
  const replacement = m[0].startsWith("'--settings='") ? qq(`--settings=${JSON.stringify(settings)}`) : `'--settings' ${qq(JSON.stringify(settings))}`;
  return { command: command.replace(m[0], () => replacement), injected: true };
}

/** Turns Codex's `hooks` feature back on in the app-server command line. */
export function enableCodexHooksFeature(command: string): { command: string; injected: boolean } {
  const off = qq("features.hooks=false");
  if (!command.includes(off)) return { command, injected: false };
  return { command: command.replace(off, qq("features.hooks=true")), injected: true };
}

/**
 * Provider-side extension: no adapter change. The sandbox provider owns `spawn`/`run`, so it can
 * add the hooks where each CLI reads them. Claude: into the `--settings` argument. Codex: turn the
 * feature on in the app-server command and rewrite `$CODEX_HOME/hooks.json` after the adapter's
 * own resets delete it.
 */
export function extendSandbox(sb: LocalNetworkSandbox, p: ProviderId, kit: HookKit, record: { injections: number; failures: string[] }, codexTrust: CodexListedHook[] = []) {
  const writeCodexHooks = (codexHome: string) => writeFileSync(join(sb.resolvePath(codexHome), "hooks.json"), JSON.stringify(codexHooks(kit)));
  const spawn = (async (o: Parameters<LocalNetworkSandbox["spawn"]>[0]) => {
    let command = o.command;
    if (p === "claude-code" && /(^|\/)claude'/.test(command.split(" ")[0] ?? "")) {
      const r = injectClaudeSettingsHooks(command, claudeHooks(kit));
      if (r.injected) record.injections++;
      else record.failures.push("no --settings argument on the claude command line");
      command = r.command;
    }
    if (p === "codex" && command.includes("app-server")) {
      const r = enableCodexHooksFeature(command);
      if (r.injected) record.injections++;
      else record.failures.push("features.hooks=false not found on the app-server command line");
      command = r.command;
      if (o.env?.CODEX_HOME) writeCodexHooks(o.env.CODEX_HOME);
    }
    return sb.spawn({ ...o, command });
  }) as LocalNetworkSandbox["spawn"];
  const run = (async (o: Parameters<LocalNetworkSandbox["run"]>[0]) => {
    const r = await sb.run(o);
    // The adapter wipes CODEX_HOME's settings files before Codex starts and before each turn.
    const m = p === "codex" ? o.command.match(/cd -- '([^']+)' && rm -rf -- .*'hooks\.json'/) ?? o.command.match(/mkdir -p -- '([^']+)' && cd -- '[^']+' && rm -rf -- .*'hooks\.json'/) : null;
    if (m && r.exitCode === 0) {
      writeCodexHooks(m[1]!);
      record.injections++;
    }
    return r;
  }) as LocalNetworkSandbox["run"];
  // The adapter rewrites $CODEX_HOME/config.toml before each turn and then reloads it; the trust
  // entries for the hooks ride along with that write.
  const writeTextFile = (async (o: Parameters<LocalNetworkSandbox["writeTextFile"]>[0]) => {
    if (p === "codex" && o.path.endsWith("/config.toml") && o.path.includes("codex-home")) {
      record.injections++;
      return sb.writeTextFile({ ...o, content: `${o.content}${codexTrustToml(o.path.slice(0, -"/config.toml".length), codexTrust)}` });
    }
    return sb.writeTextFile(o);
  }) as LocalNetworkSandbox["writeTextFile"];
  return Object.assign(Object.create(sb) as LocalNetworkSandbox, { spawn, run, writeTextFile });
}
