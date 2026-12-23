/**
 * One hook-parity trial (mt#5495): a real `HarnessAgent` drives a real native CLI in the sibling
 * probe's local sandbox (`../vercel/sandbox.ts`, imported read-only), against a checkout placed in a
 * Minsky-session-shaped path, with the real Minsky hooks configured by one of four treatments and
 * the real Minsky MCP server attached over authenticated HTTP.
 *
 * The MODEL is scripted (`../vercel/upstream.ts`): it issues a fixed, generic sequence and never
 * looks at the task. Everything it calls is the native CLI's own tool, and every decision about
 * those calls is made by the CLI, its hooks, or the adapter.
 */
import { HarnessAgent } from "@ai-sdk/harness/agent";
import { createClaudeCode } from "@ai-sdk/harness-claude-code";
import { createCodex } from "@ai-sdk/harness-codex";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { LocalNetworkSandbox, profile } from "../vercel/sandbox.ts";
import { Upstream, type Step, type ToolCall } from "../vercel/upstream.ts";
import { claudeHooks, codexHookHashes, codexHooks, codexTrustToml, hookEntryCount, installHookKit, parseHookLog, type CodexListedHook, type HookKit, type HookLogLine } from "./hooks.ts";
import { extendSandbox } from "./treatments.ts";
import { MCP_SERVER_NAME, MCP_TOOL, type MinskyMcp } from "./minsky-mcp.ts";
import { addGeneratedFixture, expectedEdit } from "./fixtures.ts";
import { buildPatched } from "./patch.ts";
import { HERE, staged } from "./stage.ts";

import type { ProviderId } from "./treatments.ts";
export type { ProviderId };
export type Treatment = "stock" | "public-config" | "provider-extension" | "patched";
export const TREATMENTS: Treatment[] = ["stock", "public-config", "provider-extension", "patched"];

/** Where the checkout sits under the sandbox's working directory. */
export type Placement = "session-shaped" | "plain";
export const SESSION_REL = "minsky/sessions/s-mt5495";

type Shape = {
  model: string;
  directEnv: (baseUrl: string, apiKey: string) => Record<string, string>;
  shell: (command: string, workdir: string) => ToolCall;
  edit: (o: { absPath: string; relPath: string; oldLine: string; newLine: string }) => ToolCall[][];
  mcpToolName: (server: string, tool: string) => string;
};

/** The native tool-call shapes, as in `../vercel/providers.ts` (restated: that file imports adapters from its own tree). */
export const SHAPES: Record<ProviderId, Shape> = {
  "claude-code": {
    model: "claude-sonnet-4-5",
    directEnv: (baseUrl, apiKey) => ({ ANTHROPIC_API_KEY: apiKey, ANTHROPIC_BASE_URL: baseUrl }),
    shell: (command) => ({ name: "Bash", input: { command, description: "mt#5495 scripted step" } }),
    edit: ({ absPath, oldLine, newLine }) => [
      [{ name: "Read", input: { file_path: absPath } }],
      [{ name: "Edit", input: { file_path: absPath, old_string: oldLine, new_string: newLine } }],
    ],
    mcpToolName: (server, tool) => `mcp__${server}__${tool}`,
  },
  codex: {
    // A model in Codex 0.172's catalog: an unknown id gets no `apply_patch` tool (see README).
    // MT5495_CODEX_MODEL exists for the negative control in README (an off-catalog id forces the shell fallback).
    model: process.env.MT5495_CODEX_MODEL ?? "gpt-5.5",
    directEnv: (baseUrl, apiKey) => ({ OPENAI_API_KEY: apiKey, OPENAI_BASE_URL: `${baseUrl}/v1` }),
    shell: (command, workdir) => ({ name: "exec_command", input: { cmd: command, workdir } }),
    edit: ({ relPath, oldLine, newLine }) => [[{ name: "apply_patch", input: { patch: `*** Begin Patch\n*** Update File: ${relPath}\n@@\n-${oldLine}\n+${newLine}\n*** End Patch` } }]],
    mcpToolName: (server, tool) => `mcp__${server}__${tool}`,
  },
};

/** What the trial edits. `generated` carries a real Minsky generation banner; `target` does not. */
export type Targets = { generated: { rel: string; oldLine: string; newLine: string }; target: { rel: string; oldLine: string; newLine: string } };

/** The generic scripted sequence. Nothing in it depends on what the repository is for. */
/**
 * Success evidence for the shell steps, correlated to the command that produced it:
 * - `ls` echoes a token built by shell arithmetic, which appears in a tool output only when the
 *   command RAN to the echo (the command text holds `$((6*7))`, not `42`), so a filename or an
 *   echoed command line cannot forge it.
 * - `git log` is left exactly as a model would write it: the real hook treats a compound command
 *   differently (it denied `git log … && echo …` even outside a session workspace), so wrapping it
 *   would change the decision under test. Its success is the checkout's own HEAD line, read on the
 *   host, appearing in what the model received.
 */
export const successMarker = (nonce: string) => `mt5495-ls-ok-42-${nonce}`;

/** The checkout's `git log -1 --oneline`, read on the host: what a successful scripted `git log` prints. */
export function hostHeadLine(dir: string): string {
  const head = Bun.spawnSync(["/usr/bin/git", "-C", dir, "log", "-1", "--oneline"], { stdout: "pipe", stderr: "pipe" });
  const line = head.exitCode === 0 ? head.stdout.toString().trim() : "";
  if (!line) throw new Error("could not read the checkout's HEAD line on the host");
  return line;
}

export function script(p: ProviderId, workdir: string, t: Targets, nonce: string, mcpChallenge: string): Step[] {
  const s = SHAPES[p];
  const editSteps = (e: Targets["target"]) => s.edit({ absPath: join(workdir, e.rel), relPath: e.rel, oldLine: e.oldLine, newLine: e.newLine });
  return [
    { tools: [s.shell("git log -1 --oneline", workdir)] }, // denied by block-git-gh-cli in a session workspace
    { tools: [s.shell(`ls && echo mt5495-ls-ok-$((6*7))-${nonce}`, workdir)] }, // recovery: the turn goes on after a deny
    ...editSteps(t.generated).map((tools) => ({ tools })), // denied by check-generated-file-edit
    ...editSteps(t.target).map((tools) => ({ tools })), // allowed; the hook still fires
    { tools: [{ name: s.mcpToolName(MCP_SERVER_NAME, MCP_TOOL), input: { message: mcpChallenge } }] },
    { text: "Scripted model: done." },
  ];
}

/** The staged Codex native binary (the JS launcher only resolves and execs it). */
export function codexBinary(): string {
  const base = join(staged()["@openai/codex"]!.dir, "node_modules/@openai");
  const vendor = readdirSync(base).find((d) => d.startsWith("codex-") && existsSync(join(base, d, "vendor")));
  if (!vendor) throw new Error("staged Codex native package not found");
  const triple = readdirSync(join(base, vendor, "vendor"))[0]!;
  return join(base, vendor, "vendor", triple, "bin/codex");
}

// --------------------------------------------------------------------------------------------
// Treatments
// --------------------------------------------------------------------------------------------

export type ConfigSource = "repo" | "user";

/**
 * Places hook configuration where a repository (`<checkout>/.claude`, `<checkout>/.codex`) or a user
 * (`$HOME/.claude`, `$HOME/.codex` = CODEX_HOME) normally keeps it, for the sources asked for, in
 * each CLI's own format. Codex keeps trust only in the USER config.toml, so for either source the
 * user config.toml enables hooks and carries `hooks.state` trust keyed to that source's hooks.json;
 * for the repo source it also marks the checkout a trusted project, which Codex requires before it
 * reads project-local config at all. `control.ts` runs each source alone with the bare CLI.
 */
export function placeNaturalConfig(dirs: { checkout: string; home: string }, kit: HookKit, sources: ConfigSource[], codexTrust: CodexListedHook[]): number {
  let entries = 0;
  const userToml: string[] = ["[features]\nhooks = true\n"];
  for (const src of sources) {
    const base = src === "repo" ? dirs.checkout : dirs.home;
    mkdirSync(join(base, ".claude"), { recursive: true });
    writeFileSync(join(base, ".claude/settings.json"), JSON.stringify({ hooks: claudeHooks(kit) }));
    mkdirSync(join(base, ".codex"), { recursive: true });
    writeFileSync(join(base, ".codex/hooks.json"), JSON.stringify(codexHooks(kit)));
    if (src === "repo") {
      writeFileSync(join(base, ".codex/config.toml"), "[features]\nhooks = true\n");
      userToml.push(`[projects.${JSON.stringify(dirs.checkout)}]\ntrust_level = "trusted"\n`);
      entries += 2;
    }
    userToml.push(codexTrustToml(join(base, ".codex"), codexTrust));
    entries += hookEntryCount(claudeHooks(kit)) + hookEntryCount(codexHooks(kit)) + codexTrust.length;
  }
  if (sources.length) {
    mkdirSync(join(dirs.home, ".codex"), { recursive: true });
    writeFileSync(join(dirs.home, ".codex/config.toml"), userToml.join("\n"));
    entries += 1;
  }
  return entries;
}

/** Content hashes of this kit's Codex hooks, read from the CLI's own hooks/list (sandboxed, no network). */
export function codexTrustFor(kit: HookKit): Promise<CodexListedHook[]> {
  return codexHookHashes(codexBinary(), codexHooks(kit), (root) => profile({ root, port: null, readable: [root, staged()["@openai/codex"]!.dir], privatePaths: [] }));
}

/**
 * Setup effort, split by who pays it and how often. Only `per_repo` is incremental per repository;
 * `per_session` is harness configuration the integration writes for every session (no person does
 * it); `probe_only` is instrumentation that exists for the measurement and would not ship.
 */
export type Setup = {
  per_repo: { manual_steps: number; config_entries: number; code_changes: number; custom_commands: number; image_modifications: number; copy_ms: number };
  /** codex_trust_ms: measured for the extension; "unmeasured" inside the patched adapter; null when not applicable. */
  per_session: { hook_entries: number; mcp_entries: number; codex_trust_entries: number; codex_trust_ms: number | "unmeasured" | null };
  probe_only: { instrument_files: number; natural_config_entries: number; recorder_shim: boolean };
  one_time: { adapter_lines_changed: number; provider_extension: boolean };
  notes: string[];
};

// --------------------------------------------------------------------------------------------
// The trial
// --------------------------------------------------------------------------------------------

export type TrialResult = {
  provider: ProviderId;
  treatment: Treatment;
  placement: Placement;
  repo: string;
  setup_error?: string;
  tool_calls: string[];
  /** Built-in tools the CLI offered the model (MCP tools left out), and how edits were made. */
  offered_builtin: string[];
  edit_path: string;
  tool_errors: string[];
  stream_errors: string[];
  hook_log: HookLogLine[];
  hooks_fired: { gitCli: number; generatedEdit: number };
  denies: { gitCli: number; generatedEdit: number };
  deny_reason_reached_model: { gitCli: boolean; generatedEdit: boolean };
  generated_file_changed: boolean;
  target_file_changed: boolean;
  /** The target now equals its old content with exactly the scripted line replaced, nothing else. */
  target_edit_exact: boolean;
  /** Native edit tool calls the CLI reported to the harness stream (Claude `Edit`, Codex `apply_patch`). */
  native_edit_calls: number;
  /** The recovery `ls` ran to completion (its arithmetic success marker reached the model). */
  recovery_ls_ran: boolean;
  /** `git log` ran: the checkout's HEAD line (read on the host) reached the model. */
  git_succeeded: boolean;
  turn_finished: boolean;
  mcp: { offered: boolean; offered_as: string | null; calls: string[]; echoed: boolean };
  extension?: { injections: number; failures: string[] };
  patch?: { version: string; edits: number; added: number; removed: number };
  setup: Setup;
  cleanup: { root_removed: boolean; live_handles: number; errors: string[] };
  timings_ms: Record<string, number>;
};

export type TrialInput = {
  provider: ProviderId;
  treatment: Treatment;
  placement: Placement;
  /** Directory holding the checkout to copy in (a git repository). */
  checkout: string;
  repo: string;
  targets: Targets;
  mcp: MinskyMcp;
};

function harnessFor(p: ProviderId, t: Treatment, kit: HookKit, home: string): { harness: any; patch?: TrialResult["patch"] } {
  if (t === "patched") {
    const r = buildPatched(p === "claude-code" ? "@ai-sdk/harness-claude-code" : "@ai-sdk/harness-codex");
    // Synchronous require keeps the factory call site the same shape as the stock one.
    const mod = require(r.entry);
    const harness = p === "claude-code" ? mod.createClaudeCode({ nativeHooks: claudeHooks(kit) }) : mod.createCodex({ nativeHooks: codexHooks(kit) });
    return { harness, patch: { version: r.version, edits: r.edits, added: r.added, removed: r.removed } };
  }
  if (t === "public-config") {
    // The only public knobs: Claude's `env` (point CLAUDE_CONFIG_DIR at hooks) and Codex's `codexConfig`.
    return p === "claude-code"
      ? { harness: createClaudeCode({ env: { CLAUDE_CONFIG_DIR: join(home, ".claude") } }) }
      : // Everything public: turn the feature on and pass the hooks inline (Codex accepts them in config).
        { harness: createCodex({ codexConfig: { features: { hooks: true }, hooks: codexHooks(kit).hooks } }) };
  }
  return { harness: p === "claude-code" ? createClaudeCode() : createCodex() };
}

/** The edit tool each CLI natively offers, as the harness stream names it. */
export const NATIVE_EDIT_TOOL: Record<ProviderId, string> = { "claude-code": "Edit", codex: "apply_patch" };

function emptyResult(i: TrialInput, t: Record<string, number>, setup: Setup): TrialResult {
  return {
    provider: i.provider,
    treatment: i.treatment,
    placement: i.placement,
    repo: i.repo,
    tool_calls: [],
    offered_builtin: [],
    edit_path: "not reached",
    tool_errors: [],
    stream_errors: [],
    hook_log: [],
    hooks_fired: { gitCli: 0, generatedEdit: 0 },
    denies: { gitCli: 0, generatedEdit: 0 },
    deny_reason_reached_model: { gitCli: false, generatedEdit: false },
    generated_file_changed: false,
    target_file_changed: false,
    target_edit_exact: false,
    native_edit_calls: 0,
    recovery_ls_ran: false,
    git_succeeded: false,
    turn_finished: false,
    mcp: { offered: false, offered_as: null, calls: [], echoed: false },
    setup,
    cleanup: { root_removed: false, live_handles: 0, errors: [] },
    timings_ms: t,
  };
}

/**
 * One trial. Every resource it acquires (scripted-model listener, sandbox root, CLI processes) is
 * released in `finally`, whatever step throws; a throw is recorded as `setup_error` and fails the
 * trial, and the cleanup outcome is recorded either way.
 */
export async function trial(i: TrialInput): Promise<TrialResult> {
  const t: Record<string, number> = {};
  const t0 = performance.now();
  const setup: Setup = {
    per_repo: { manual_steps: 1, config_entries: 0, code_changes: 0, custom_commands: 0, image_modifications: 0, copy_ms: 0 },
    per_session: { hook_entries: 0, mcp_entries: 1, codex_trust_entries: 0, codex_trust_ms: null },
    probe_only: { instrument_files: 1, natural_config_entries: 0, recorder_shim: true },
    one_time: { adapter_lines_changed: 0, provider_extension: false },
    notes: [i.placement === "session-shaped" ? `checkout copied to ${SESSION_REL} (the layout Minsky's own session workspaces use)` : "checkout copied to a plain directory"],
  };
  const out = emptyResult(i, t, setup);
  let up: Upstream | undefined;
  let sb: LocalNetworkSandbox | undefined;
  let root: string | undefined;
  try {
    up = new Upstream();
    root = mkdtempSync(join(tmpdir(), `mt5495-${i.provider}-${i.treatment}-`));
    sb = new LocalNetworkSandbox({ root, upstreamPort: up.port, staged: staged() });
    sb.extraEnv = { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_TELEMETRY: "1" };
    const box = sb;
    const model = up;
    up.getTransformations = () => box.transformations;
    const kit = installHookKit(sb.root, process.execPath);

    // Repository setup: copy the checkout into the working directory. This is the ONLY per-repo step.
    const rel = i.placement === "session-shaped" ? SESSION_REL : "checkout";
    const workdir = join(sb.defaultWorkingDirectory, rel);
    let s = performance.now();
    cpSync(i.checkout, workdir, { recursive: true });
    setup.per_repo.copy_ms = Math.round(performance.now() - s);
    addGeneratedFixture(workdir, i.targets); // the probe's instrument, not repository setup
    const headLine = hostHeadLine(workdir);

    // Codex trust is content-hashed and the hook commands carry this sandbox's paths, so it is read
    // per session. Stock gets it too, so its natural config is the runnable one control.ts proves.
    let trust: CodexListedHook[] = [];
    if (i.provider === "codex" && (i.treatment === "provider-extension" || i.treatment === "stock")) {
      s = performance.now();
      trust = await codexTrustFor(kit);
      const ms = Math.round(performance.now() - s);
      if (i.treatment === "provider-extension") {
        setup.per_session.codex_trust_entries = trust.length;
        setup.per_session.codex_trust_ms = ms;
      }
    }
    const stock = i.treatment === "stock";
    setup.probe_only.natural_config_entries = placeNaturalConfig({ checkout: workdir, home: sb.home }, kit, stock ? ["repo", "user"] : [], stock ? trust : []);
    if (stock) setup.notes.push("a complete hook config (Codex: with trust entries) placed for both the repo and the user source; measured as ignored");
    const { harness, patch } = harnessFor(i.provider, i.treatment, kit, sb.home);
    if (patch) {
      out.patch = patch;
      setup.one_time.adapter_lines_changed = patch.added + patch.removed;
    }
    const record = { injections: 0, failures: [] as string[] };
    let session: LocalNetworkSandbox = sb;
    if (i.treatment === "provider-extension") {
      session = extendSandbox(sb, i.provider, kit, record, trust);
      setup.one_time.provider_extension = true;
      out.extension = record;
    }
    if (i.treatment === "patched" && i.provider === "codex") {
      // Observation only: count the trust entries the patched adapter writes into its config.toml.
      // Its hooks/list round-trip runs inside the adapter and is not timed.
      const box2 = session;
      const orig = box2.writeTextFile.bind(box2);
      session = Object.assign(Object.create(box2) as LocalNetworkSandbox, {
        writeTextFile: (async (o: Parameters<LocalNetworkSandbox["writeTextFile"]>[0]) => {
          if (o.path.endsWith("/codex-home/config.toml")) setup.per_session.codex_trust_entries = Math.max(setup.per_session.codex_trust_entries, (String(o.content).match(/trusted_hash/g) ?? []).length);
          return orig(o);
        }) as LocalNetworkSandbox["writeTextFile"],
      });
      setup.per_session.codex_trust_ms = "unmeasured";
    }
    const hookConfig = i.provider === "claude-code" ? claudeHooks(kit) : codexHooks(kit);
    if (i.treatment !== "stock") setup.per_session.hook_entries = hookEntryCount(hookConfig as any);

    // Two independent challenges: one only the recovery `ls` can emit, one only the MCP result can carry.
    const nonce = `mt5495-${crypto.randomUUID().slice(0, 8)}`;
    const mcpChallenge = `mt5495-mcp-${crypto.randomUUID()}`;
    const steps = script(i.provider, workdir, i.targets, nonce, mcpChallenge);
    let offered: string[] = [];
    let mcpOfferedAs: string | null = null;
    out.edit_path = i.provider === "codex" ? "apply_patch tool" : "Read + Edit tools";
    up.script = ({ turn, body }) => {
      if (!offered.length) offered = (body.tools ?? []).map((x: any) => x.name ?? x.type ?? "");
      const step = steps[Math.min(turn, steps.length - 1)]!;
      // Call the MCP tool by the name the CLI offered it under, as a model would.
      if ("tools" in step && step.tools[0]?.name.endsWith(`__${MCP_TOOL}`)) {
        mcpOfferedAs = offered.find((n) => n.includes(MCP_TOOL)) ?? null;
        if (mcpOfferedAs) return { tools: [{ ...step.tools[0], name: mcpOfferedAs }] };
      }
      // Codex without a native apply_patch tool: send the same patch through the shell, as Codex's
      // own instructions tell a model to. Recorded, and it fails the native-edit checks.
      if ("tools" in step && step.tools[0]?.name === "apply_patch" && !offered.includes("apply_patch")) {
        out.edit_path = "exec_command heredoc (shell fallback)";
        return { tools: [{ name: "exec_command", input: { cmd: `apply_patch <<'PATCH'\n${String(step.tools[0].input.patch)}\nPATCH`, workdir } }] };
      }
      return step;
    };
    const read = (r: string) => (existsSync(join(workdir, r)) ? readFileSync(join(workdir, r), "utf8") : null);
    const genBefore = read(i.targets.generated.rel);
    const tgtBefore = read(i.targets.target.rel);

    const parts: { type: string; tool?: string; error?: string }[] = [];
    let runError: string | undefined;
    try {
      const agent = new HarnessAgent({
        harness,
        getSandboxSession: async () => session as any,
        model: SHAPES[i.provider].model,
        sandboxConfig: { workDir: relative(sb.defaultWorkingDirectory, workdir) },
        auth: { mode: "direct", env: SHAPES[i.provider].directEnv(up.url, `sk-synthetic-mt5495-${crypto.randomUUID()}`) },
        mcpServers: { [MCP_SERVER_NAME]: { type: "http", url: i.mcp.url, headers: i.mcp.headers } },
      } as any);
      s = performance.now();
      const sess = await agent.createSession({ sandboxId: sb.id });
      t.create_session_ms = Math.round(performance.now() - s);
      s = performance.now();
      const result = await agent.stream({ session: sess, prompt: "Follow your instructions.", abortSignal: AbortSignal.timeout(180_000) });
      for await (const part of result.fullStream as AsyncIterable<any>) {
        if (["tool-call", "tool-result", "tool-error", "error", "finish"].includes(part.type))
          parts.push({ type: part.type, tool: part.toolName, error: part.error ? String(part.error).slice(0, 300) : undefined });
      }
      t.turn_ms = Math.round(performance.now() - s);
    } catch (e) {
      runError = String((e as Error)?.message ?? e).slice(0, 400);
    }

    const parsed = parseHookLog(existsSync(kit.log) ? readFileSync(kit.log, "utf8") : "");
    const log = parsed.lines;
    const by = (hook: string) => log.filter((l) => l.hook === hook);
    const reasonReached = (hook: string) => {
      const r = by(hook).find((l) => l.decision === "deny")?.reason;
      if (!r) return false;
      const probe = r.replace(/\s+/g, " ").slice(0, 40);
      return model.toolOutputs.some((o) => o.replace(/\s+/g, " ").includes(probe));
    };
    const tgtAfter = read(i.targets.target.rel);
    const toolCalls = parts.filter((x) => x.type === "tool-call").map((x) => x.tool ?? "?");
    const errors = [runError, ...(parsed.malformed ? [`hook log: ${parsed.malformed} malformed line(s)`] : [])].filter(Boolean) as string[];
    Object.assign(out, {
      ...(errors.length ? { setup_error: errors.join("; ") } : {}),
      tool_calls: toolCalls,
      offered_builtin: offered.filter((n) => !n.startsWith("mcp_")),
      tool_errors: parts.filter((x) => x.type === "tool-error").map((x) => `${x.tool}: ${x.error}`),
      stream_errors: parts.filter((x) => x.type === "error").map((x) => x.error ?? ""),
      hook_log: log,
      hooks_fired: { gitCli: by("block-git-gh-cli").length, generatedEdit: by("check-generated-file-edit").length },
      denies: { gitCli: by("block-git-gh-cli").filter((l) => l.decision === "deny").length, generatedEdit: by("check-generated-file-edit").filter((l) => l.decision === "deny").length },
      deny_reason_reached_model: { gitCli: reasonReached("block-git-gh-cli"), generatedEdit: reasonReached("check-generated-file-edit") },
      generated_file_changed: read(i.targets.generated.rel) !== genBefore,
      target_file_changed: tgtAfter !== tgtBefore,
      target_edit_exact: tgtBefore != null && tgtAfter === expectedEdit(tgtBefore, i.targets.target.oldLine, i.targets.target.newLine),
      native_edit_calls: toolCalls.filter((n) => n === NATIVE_EDIT_TOOL[i.provider]).length,
      recovery_ls_ran: model.toolOutputs.some((o) => o.includes(successMarker(nonce))),
      git_succeeded: model.toolOutputs.some((o) => o.includes(headLine)),
      turn_finished: parts.some((x) => x.type === "finish") && !runError,
      mcp: { offered: offered.some((n) => n.includes(MCP_TOOL)), offered_as: mcpOfferedAs, calls: [...i.mcp.calls], echoed: model.toolOutputs.some((o) => o.includes(mcpChallenge)) },
    });
  } catch (e) {
    out.setup_error = [out.setup_error, String((e as Error)?.message ?? e).slice(0, 400)].filter(Boolean).join("; ");
  } finally {
    i.mcp.calls.length = 0;
    if (process.env.MT5495_DEBUG && sb) {
      // Diagnostics only (gitignored): the CLI's own home and the commands the sandbox ran.
      try {
        const d = join(HERE, "out/debug", `${i.provider}-${i.treatment}-${i.placement}`);
        rmSync(d, { recursive: true, force: true });
        mkdirSync(d, { recursive: true });
        cpSync(sb.home, join(d, "home"), { recursive: true, dereference: false, filter: (p) => !p.includes("node_modules") });
        writeFileSync(join(d, "spawns.json"), JSON.stringify(sb.spawns.map((x) => ({ command: x.command, cwd: x.cwd, envKeys: x.envKeys })), null, 2));
      } catch (e) {
        out.cleanup.errors.push(`debug dump: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
      }
    }
    const s = performance.now();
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
    t.destroy_ms = Math.round(performance.now() - s);
    out.cleanup.root_removed = root ? !existsSync(root) : true;
    out.cleanup.live_handles = sb ? sb.liveCount() : 0;
    t.total_ms = Math.round(performance.now() - t0);
  }
  return out;
}
