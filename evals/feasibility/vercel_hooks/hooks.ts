/**
 * How the REAL Minsky hooks are wired into each native CLI (mt#5495). No hook logic lives here.
 *
 * Each configured hook command runs `recorder.js`, which appends one line to a log under the sandbox
 * (event, tool, hook name, the real hook's exit code and decision) and then runs the real bundled
 * hook with the same stdin, passing its stdout, stderr and exit code through unchanged. The log line
 * is a MARKER: it proves the CLI invoked the hook. Whether a call was denied is measured separately,
 * from what the CLI actually did (the tool result the model received, and the file on disk).
 */
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MINSKY_HOOKS, hookBundleDir } from "./stage.ts";

export type HookLogLine = {
  hook: string;
  event: string | null;
  tool: string | null;
  exit: number;
  decision: "deny" | "allow-or-silent";
  reason?: string;
};

/** The recorder shim, written into the sandbox. Bun runs it; it imports nothing but builtins. */
export const RECORDER_SOURCE = `// mt#5495 recorder: log the invocation, then run the real Minsky hook unchanged.
const [bundle, name, log] = process.argv.slice(2);
const input = await new Response(Bun.stdin.stream()).text();
let parsed = {};
try { parsed = JSON.parse(input); } catch {}
const p = Bun.spawnSync([process.execPath, bundle], { stdin: new TextEncoder().encode(input), env: process.env });
const out = p.stdout.toString();
const err = p.stderr.toString();
let decision = "allow-or-silent";
let reason;
try {
  const o = JSON.parse(out);
  const h = o.hookSpecificOutput ?? {};
  if (h.permissionDecision === "deny" || o.decision === "block") { decision = "deny"; reason = h.permissionDecisionReason ?? o.reason; }
} catch {}
if (p.exitCode === 2) { decision = "deny"; reason = reason ?? err.slice(0, 300); }
const line = { hook: name, event: parsed.hook_event_name ?? null, tool: parsed.tool_name ?? null, exit: p.exitCode, decision, reason: reason ? String(reason).slice(0, 300) : undefined };
require("node:fs").appendFileSync(log, JSON.stringify(line) + "\\n");
process.stdout.write(out);
process.stderr.write(err);
process.exit(p.exitCode ?? 1);
`;

/** Paths of the hook kit as placed inside a sandbox root. */
export type HookKit = { dir: string; log: string; state: string; commands: Record<keyof typeof MINSKY_HOOKS, string> };

/**
 * Copies the bundled real hooks and the recorder into `<root>/minsky-hooks`, so the sandbox needs no
 * read access to the checkout. `bun` is the absolute path the sandbox may execute.
 */
export function installHookKit(root: string, bun: string): HookKit {
  const dir = join(root, "minsky-hooks");
  const state = join(root, "minsky-state");
  mkdirSync(dir, { recursive: true });
  mkdirSync(state, { recursive: true });
  writeFileSync(join(dir, "recorder.js"), RECORDER_SOURCE);
  const log = join(dir, "fired.jsonl");
  writeFileSync(log, "");
  const commands = {} as Record<keyof typeof MINSKY_HOOKS, string>;
  for (const [key, name] of Object.entries(MINSKY_HOOKS) as [keyof typeof MINSKY_HOOKS, string][]) {
    copyFileSync(join(hookBundleDir(), `${name}.js`), join(dir, `${name}.js`));
    // MINSKY_STATE_DIR keeps the hooks' own fire-log inside the disposable sandbox.
    commands[key] = `MINSKY_STATE_DIR=${q(state)} ${q(bun)} ${q(join(dir, "recorder.js"))} ${q(join(dir, `${name}.js`))} ${name} ${q(log)}`;
  }
  return { dir, log, state, commands };
}

const q = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

/** Claude Code `settings.hooks`: the same shape a repository's `.claude/settings.json` carries. */
export function claudeHooks(kit: HookKit) {
  return {
    PreToolUse: [
      { matcher: "Bash", hooks: [{ type: "command", command: kit.commands.gitCli }] },
      { matcher: "Edit|Write", hooks: [{ type: "command", command: kit.commands.generatedEdit }] },
    ],
  };
}

/** Codex `hooks.json`: the shape the repository's generated `.codex/hooks.json` uses. */
export function codexHooks(kit: HookKit) {
  return {
    hooks: {
      PreToolUse: [
        { matcher: "Bash", hooks: [{ type: "command", command: kit.commands.gitCli }] },
        { matcher: "apply_patch|Edit|Write", hooks: [{ type: "command", command: kit.commands.generatedEdit }] },
      ],
    },
  };
}

/** Number of distinct hook entries a configuration carries (the "config entries" setup count). */
export function hookEntryCount(h: { PreToolUse?: { hooks: unknown[] }[] } | { hooks: { PreToolUse?: { hooks: unknown[] }[] } }): number {
  const pre = "hooks" in h ? h.hooks.PreToolUse : h.PreToolUse;
  return (pre ?? []).reduce((n, m) => n + m.hooks.length, 0);
}

/** Parses the recorder log. A malformed line is counted, not thrown: the trial reports it as a failure. */
export function parseHookLog(text: string): { lines: HookLogLine[]; malformed: number } {
  const lines: HookLogLine[] = [];
  let malformed = 0;
  for (const l of text.split("\n")) {
    if (!l.trim()) continue;
    try {
      lines.push(JSON.parse(l) as HookLogLine);
    } catch {
      // intentional-swallow: counted below and surfaced as a trial failure
      malformed++;
    }
  }
  return { lines, malformed };
}

// --------------------------------------------------------------------------------------------
// Codex hook trust
// --------------------------------------------------------------------------------------------

/** One hook as Codex's app-server `hooks/list` reports it. */
export type CodexListedHook = { key: string; sourcePath: string; currentHash: string; trustStatus: string; eventName: string; command: string };

/**
 * Asks a Codex app-server which hooks it sees for `hooksDoc`, and with what content hash. Codex
 * 0.172 runs a hook only when `hooks.state."<key>".trusted_hash` in config.toml equals that hash
 * (normally set by a person in the TUI review). The hash covers the hook's content, not its path,
 * so it is computed once here and keyed to each session's real path later.
 *
 * Runs the staged CLI under sandbox-exec with no network and a scratch CODEX_HOME/HOME.
 */
export async function codexHookHashes(codexBin: string, hooksDoc: unknown, sandboxProfile: (root: string) => string): Promise<CodexListedHook[]> {
  return codexHooksList({ codexBin, sandboxProfile, hooksDoc });
}

/**
 * Starts a Codex app-server once (sandboxed, no network, scratch home) and returns what `hooks/list`
 * reports: from `hooks.json` in CODEX_HOME, an optional `config.toml`, and `-c` overrides.
 * Keys are returned relative to their source file so a caller can rebuild them for another path.
 */
export async function codexHooksList(o: { codexBin: string; sandboxProfile: (root: string) => string; hooksDoc?: unknown; configToml?: (root: string) => string; args?: string[] }): Promise<CodexListedHook[]> {
  const { codexBin, sandboxProfile, hooksDoc } = o;
  const { mkdtempSync, realpathSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mt5495-codex-trust-")));
  try {
    mkdirSync(join(root, "w"), { recursive: true });
    mkdirSync(join(root, "tmp"), { recursive: true });
    if (hooksDoc !== undefined) writeFileSync(join(root, "hooks.json"), JSON.stringify(hooksDoc));
    if (o.configToml) writeFileSync(join(root, "config.toml"), o.configToml(root));
    const p = Bun.spawn(["/usr/bin/sandbox-exec", "-p", sandboxProfile(root), codexBin, ...(o.args ?? []), "app-server", "--stdio"], {
      // TMPDIR inside the root: the profile denies writes anywhere else.
      env: { CODEX_HOME: root, HOME: root, TMPDIR: join(root, "tmp"), PATH: "/usr/bin:/bin" },
      stdin: "pipe",
      stdout: "pipe",
      stderr: process.env.MT5495_DEBUG ? "inherit" : "ignore",
    });
    const send = (m: unknown) => {
      p.stdin.write(`${JSON.stringify(m)}\n`);
      p.stdin.flush();
    };
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { clientInfo: { name: "mt5495-probe", version: "1" } } });
    send({ jsonrpc: "2.0", method: "initialized" });
    send({ jsonrpc: "2.0", id: 2, method: "hooks/list", params: { cwds: [join(root, "w")] } });
    const reader = p.stdout.getReader();
    let buf = "";
    const deadline = Date.now() + 20_000;
    let line: string | undefined;
    while (!line && Date.now() < deadline) {
      const r = await Promise.race([reader.read(), Bun.sleep(250).then(() => null)]);
      if (r?.done) break;
      if (r) buf += new TextDecoder().decode(r.value);
      line = buf.split("\n").find((l) => l.includes('"id":2'));
    }
    p.kill();
    await p.exited;
    if (!line) throw new Error("codex app-server did not answer hooks/list within 20s");
    const msg = JSON.parse(line);
    if (msg.error) throw new Error(`hooks/list failed: ${JSON.stringify(msg.error).slice(0, 300)}`);
    const hooks: CodexListedHook[] = msg.result.data.flatMap((d: { hooks: CodexListedHook[] }) => d.hooks);
    // Re-key to the hook's position in the file, so the caller can rebuild the key for any path.
    return hooks.map((h) => ({ ...h, key: h.key.startsWith(h.sourcePath) ? h.key.slice(h.sourcePath.length) : h.key }));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** The config.toml lines that mark each hook in `<codexHome>/hooks.json` trusted. */
export function codexTrustToml(codexHome: string, hashes: CodexListedHook[]): string {
  return hashes.map((h) => `[hooks.state.${JSON.stringify(`${join(codexHome, "hooks.json")}${h.key}`)}]\ntrusted_hash = ${JSON.stringify(h.currentHash)}\n`).join("");
}

export type TrustMode = { mode: string; listed: number; trust: string[] };

/**
 * The Codex trust rule, demonstrated with the real CLI (no model): which ways of supplying a hook make
 * it runnable. Used as the evidence for the public-configuration blocker.
 */
export async function codexTrustModes(codexBin: string, sandboxProfile: (root: string) => string): Promise<TrustMode[]> {
  const doc = { hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo mt5495" }] }] } };
  const inline = `hooks.PreToolUse=[{matcher="Bash",hooks=[{type="command",command="echo mt5495"}]}]`;
  const out: TrustMode[] = [];
  const row = (mode: string, l: CodexListedHook[]) => out.push({ mode, listed: l.length, trust: l.map((h) => h.trustStatus) });
  const fileHooks = await codexHooksList({ codexBin, sandboxProfile, hooksDoc: doc });
  row("hooks.json in CODEX_HOME, no trust entry", fileHooks);
  row("hooks.json + config.toml hooks.state trusted_hash", await codexHooksList({ codexBin, sandboxProfile, hooksDoc: doc, configToml: (root) => codexTrustToml(root, fileHooks) }));
  const inlineHooks = await codexHooksList({ codexBin, sandboxProfile, args: ["-c", inline] });
  row("inline -c hooks (sessionFlags)", inlineHooks);
  row("inline -c hooks + inline -c hooks.state trusted_hash", await codexHooksList({ codexBin, sandboxProfile, args: ["-c", inline, "-c", `hooks.state.${JSON.stringify(inlineHooks[0]?.key ?? "")}.trusted_hash=${JSON.stringify(inlineHooks[0]?.currentHash ?? "")}`] }));
  row("inline -c hooks + config.toml hooks.state trusted_hash", await codexHooksList({ codexBin, sandboxProfile, args: ["-c", inline], configToml: () => `[hooks.state.${JSON.stringify(inlineHooks[0]?.key ?? "")}]\ntrusted_hash = ${JSON.stringify(inlineHooks[0]?.currentHash ?? "")}\n` }));
  return out;
}
