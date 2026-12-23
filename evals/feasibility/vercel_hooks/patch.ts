/**
 * The minimal scoped adapter patch (mt#5495), applied ONLY to a disposable copy of each released
 * adapter under `out/patched/`. The installed `node_modules` copy is never modified.
 *
 * Each patch adds one opt-in setting, `nativeHooks`, threaded the same way each adapter already
 * threads an existing setting (`skillOverrides` for Claude Code, `backgroundTerminals` for Codex):
 * - Claude Code: `nativeHooks` (a `settings.hooks` object) is merged into the inline settings the
 *   adapter already passes to the CLI. That channel already carries a hook: the adapter's own
 *   `deniedDeferredTool` command hook, which the patch keeps by appending rather than replacing.
 * - Codex: `nativeHooks` (a `hooks.json` document) stops the adapter from switching the `hooks`
 *   feature off, and is written into the session's CODEX_HOME after each place the adapter wipes it.
 * With `nativeHooks` unset both patched adapters behave exactly as released.
 *
 * Every edit is an exact-once anchored replacement. A version whose source no longer contains an
 * anchor exactly once makes `applyEdits` throw: drift fails loudly, never silently half-applies.
 */
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HERE } from "./stage.ts";

export type Edit = { anchor: string; replacement: string };

export function applyEdits(src: string, edits: Edit[]): string {
  let out = src;
  for (const e of edits) {
    const n = out.split(e.anchor).length - 1;
    if (n !== 1) throw new Error(`patch anchor matched ${n} times (want 1): ${JSON.stringify(e.anchor.slice(0, 80))}`);
    out = out.replace(e.anchor, () => e.replacement);
  }
  return out;
}

/** Lines added and removed between two texts (a plain multiset line diff, enough for a count). */
export function lineDelta(before: string, after: string): { added: number; removed: number } {
  const count = (t: string) => {
    const m = new Map<string, number>();
    for (const l of t.split("\n")) m.set(l, (m.get(l) ?? 0) + 1);
    return m;
  };
  const a = count(before);
  const b = count(after);
  let added = 0;
  let removed = 0;
  for (const [l, n] of b) added += Math.max(0, n - (a.get(l) ?? 0));
  for (const [l, n] of a) removed += Math.max(0, n - (b.get(l) ?? 0));
  return { added, removed };
}

export const CLAUDE_EDITS: Edit[] = [
  {
    anchor: "\tconst env = settings?.env !== void 0 ? { ...settings.env } : void 0;\n\treturn {",
    replacement: "\tconst env = settings?.env !== void 0 ? { ...settings.env } : void 0;\n\tconst nativeHooks = settings?.nativeHooks;\n\treturn {",
  },
  {
    anchor: "\t\t\t\tforwardSubagentText,\n\t\t\t\tenv\n\t\t\t}).run();",
    replacement: "\t\t\t\tforwardSubagentText,\n\t\t\t\tenv,\n\t\t\t\tnativeHooks\n\t\t\t}).run();",
  },
  {
    anchor: "\t\tthis.skillOverrides = options.skillOverrides != null ? { ...options.skillOverrides } : void 0;\n",
    replacement: "\t\tthis.skillOverrides = options.skillOverrides != null ? { ...options.skillOverrides } : void 0;\n\t\tthis.nativeHooks = options.nativeHooks;\n",
  },
  {
    anchor: "\t\t\t\t\tskillOverrides: this.skillOverrides\n",
    replacement: "\t\t\t\t\tskillOverrides: this.skillOverrides,\n\t\t\t\t\tnativeHooks: this.nativeHooks\n",
  },
  {
    anchor: "\tconst { model, deniedDeferredTool, skillOverrides } = options;",
    replacement: "\tconst { model, deniedDeferredTool, skillOverrides, nativeHooks } = options;",
  },
  {
    anchor: "\tif (skillOverrides != null) settings.skillOverrides = { ...skillOverrides };\n",
    replacement: "\tif (skillOverrides != null) settings.skillOverrides = { ...skillOverrides };\n\tif (nativeHooks != null) settings.hooks = structuredClone(nativeHooks);\n",
  },
  {
    anchor: "\t\tsettings.hooks = { PreToolUse: [{ hooks: [{",
    replacement: "\t\tsettings.hooks = { ...settings.hooks, PreToolUse: [...settings.hooks?.PreToolUse ?? [], { hooks: [{",
  },
];

export const CODEX_EDITS: Edit[] = [
  {
    anchor: "\tconst { executablePath, provider, clientApp, codexHome, workDir, backgroundTerminals = false, subAgents = false } = options;\n\tconst disabledFeatures = UNGATED_FEATURES.filter((feature) => !(backgroundTerminals && feature === \"unified_exec\") && !(subAgents && feature === \"multi_agent\"));",
    replacement:
      "\tconst { executablePath, provider, clientApp, codexHome, workDir, backgroundTerminals = false, subAgents = false, nativeHooks = false } = options;\n\tconst disabledFeatures = UNGATED_FEATURES.filter((feature) => !(backgroundTerminals && feature === \"unified_exec\") && !(subAgents && feature === \"multi_agent\") && !(nativeHooks && feature === \"hooks\"));",
  },
  {
    anchor: "\tconst { sandboxSession, path, abortSignal } = options;\n\tconst result = await sandboxSession.run({",
    replacement: "\tconst { sandboxSession, path, abortSignal, nativeHooks } = options;\n\tconst result = await sandboxSession.run({",
  },
  {
    anchor: "\tawait writeCodexApprovalRules({\n\t\tsandboxSession,\n\t\tcodexHomePath: path,\n\t\tabortSignal\n\t});\n",
    replacement:
      "\tawait writeCodexApprovalRules({\n\t\tsandboxSession,\n\t\tcodexHomePath: path,\n\t\tabortSignal\n\t});\n\tif (nativeHooks != null) await sandboxSession.writeTextFile({ path: posix.join(path, \"hooks.json\"), content: JSON.stringify(nativeHooks), abortSignal });\n",
  },
  {
    anchor: "\tawait writeCodexApprovalRules({\n\t\tsandboxSession,\n\t\tcodexHomePath: codexHome.path,\n\t\tabortSignal\n\t});\n",
    replacement:
      "\tawait writeCodexApprovalRules({\n\t\tsandboxSession,\n\t\tcodexHomePath: codexHome.path,\n\t\tabortSignal\n\t});\n\tif (options.nativeHooks != null) await sandboxSession.writeTextFile({ path: posix.join(codexHome.path, \"hooks.json\"), content: JSON.stringify(options.nativeHooks), abortSignal });\n",
  },
  {
    anchor: "\t\tthis.subAgents = options.subAgents === true;\n",
    replacement: "\t\tthis.subAgents = options.subAgents === true;\n\t\tthis.nativeHooks = options.nativeHooks;\n",
  },
  {
    anchor: "\t\t\t\t\tbackgroundTerminals: this.backgroundTerminals,\n\t\t\t\t\tsubAgents: this.subAgents\n\t\t\t\t})",
    replacement: "\t\t\t\t\tbackgroundTerminals: this.backgroundTerminals,\n\t\t\t\t\tsubAgents: this.subAgents,\n\t\t\t\t\tnativeHooks: this.nativeHooks != null\n\t\t\t\t})",
  },
  {
    anchor: "\tconst forwardSubagentText = settings?.forwardSubagentText;\n\treturn {\n\t\tspecificationVersion: \"harness-v2\",\n\t\tharnessId: CODEX_HARNESS_ID,",
    replacement:
      "\tconst forwardSubagentText = settings?.forwardSubagentText;\n\tconst nativeHooks = settings?.nativeHooks;\n\treturn {\n\t\tspecificationVersion: \"harness-v2\",\n\t\tharnessId: CODEX_HARNESS_ID,",
  },
  {
    anchor: "\t\t\t\tsubAgents,\n\t\t\t\tforwardSubagentText\n\t\t\t}).run();",
    replacement: "\t\t\t\tsubAgents,\n\t\t\t\tforwardSubagentText,\n\t\t\t\tnativeHooks\n\t\t\t}).run();",
  },
];

/** The two calls that reset CODEX_HOME must pass the hooks through; matched by their call shape. */
export const CODEX_CALLSITE_EDITS: Edit[] = [
  {
    // Codex runs a hook only when config.toml trusts its content hash (normally a person does this in
    // the TUI). The caller opted these hooks in, so the adapter trusts exactly those, by asking its
    // own app-server for their hashes, right where it already rewrites config.toml and reloads it.
    anchor: "\tconst others = await listSkills();\n\tawait sandboxSession.writeTextFile({\n\t\tpath: posix.join(codexHome.path, \"config.toml\"),\n\t\tcontent: `[skills]\\nconfig = ${toToml(others.map((skill) => ({\n\t\t\tpath: skill.path,\n\t\t\tenabled: false\n\t\t})))}\\n`,",
    replacement:
      "\tconst others = await listSkills();\n\tlet hookTrust = \"\";\n\tif (options.nativeHooks != null) for (const entry of (await server.request({ method: \"hooks/list\", params: { cwds: [workDir] } })).data) for (const hook of entry.hooks) if (hook.sourcePath.startsWith(codexHome.canonicalPath) || hook.sourcePath.startsWith(codexHome.path)) hookTrust += `[hooks.state.${JSON.stringify(hook.key)}]\\ntrusted_hash = ${JSON.stringify(hook.currentHash)}\\n`;\n\tawait sandboxSession.writeTextFile({\n\t\tpath: posix.join(codexHome.path, \"config.toml\"),\n\t\tcontent: `[skills]\\nconfig = ${toToml(others.map((skill) => ({\n\t\t\tpath: skill.path,\n\t\t\tenabled: false\n\t\t})))}\\n${hookTrust}`,",
  },
  {
    anchor: "\t\tconst codexHome = await resetCodexHome({\n",
    replacement: "\t\tconst codexHome = await resetCodexHome({\n\t\t\tnativeHooks: this.nativeHooks,\n",
  },
  {
    anchor: "\t\t\tawait hydrateCodexSandboxSkills({\n",
    replacement: "\t\t\tawait hydrateCodexSandboxSkills({\n\t\t\t\tnativeHooks: this.nativeHooks,\n",
  },
];

export type PatchResult = { pkg: string; dir: string; entry: string; version: string; edits: number; added: number; removed: number };

/**
 * Copies a released adapter into `out/patched/node_modules/<pkg>` and patches its `dist/index.js`.
 * Bare imports from the copy resolve upward to this directory's own `node_modules`, so the copy uses
 * the same `@ai-sdk/harness` and Agent SDK instances as the stock adapter.
 */
export function buildPatched(pkg: "@ai-sdk/harness-claude-code" | "@ai-sdk/harness-codex"): PatchResult {
  const from = join(HERE, "node_modules", pkg);
  const to = join(HERE, "out/patched/node_modules", pkg);
  if (existsSync(to)) rmSync(to, { recursive: true, force: true });
  mkdirSync(join(to, ".."), { recursive: true });
  cpSync(from, to, { recursive: true, dereference: true });
  const file = join(to, "dist/index.js");
  const before = readFileSync(file, "utf8");
  const edits = pkg === "@ai-sdk/harness-claude-code" ? CLAUDE_EDITS : [...CODEX_EDITS, ...CODEX_CALLSITE_EDITS];
  const after = applyEdits(before, edits);
  writeFileSync(file, after);
  rmSync(join(to, "dist/index.js.map"), { force: true }); // the map no longer matches
  const version = JSON.parse(readFileSync(join(to, "package.json"), "utf8")).version;
  return { pkg, dir: to, entry: file, version, edits: edits.length, ...lineDelta(before, after) };
}
