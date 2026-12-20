#!/usr/bin/env bun
/**
 * Staging for mt#5495. Two things, both one-time adapter work rather than per-repository setup:
 *
 * 1. The CLIs the two adapters' bootstrap recipes pin, so the sandbox can satisfy `npm install`
 *    offline. Versions are read from THIS directory's installed adapters, never typed here. This is
 *    the only network step (public npm packages). Install scripts then run with Bun under the
 *    sibling probe's confined profile (`../vercel/stage.ts` `installProfile`, imported read-only).
 * 2. The REAL Minsky hooks, bundled from the repository's own `.claude/hooks/*.ts` with `bun build`
 *    into single files, so a sandbox that cannot read the checkout can still run them. The bundle is
 *    a mechanical transform of the shipped source; no hook logic is written here.
 *
 * Run: `bun stage.ts` from evals/feasibility/vercel_hooks. Idempotent.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { installProfile } from "../vercel/stage.ts";

export const HERE = import.meta.dir;
export const REPO = resolve(HERE, "../../..");
export const STAGE = join(HERE, ".stage");

export type Recipe = { harnessId: "claude-code" | "codex"; pkg: string; version: string };

function recipeVersion(adapterPkg: string, constant: string): string {
  const src = readFileSync(join(HERE, "node_modules", adapterPkg, "dist/index.js"), "utf8");
  const m = src.match(new RegExp(`const ${constant} = "([^"]+)"`));
  if (!m) throw new Error(`${adapterPkg}: ${constant} not found; adapter source changed`);
  return m[1]!;
}

export function recipes(): Recipe[] {
  return [
    { harnessId: "claude-code", pkg: "@anthropic-ai/claude-code", version: recipeVersion("@ai-sdk/harness-claude-code", "CLAUDE_CODE_BINARY_VERSION") },
    { harnessId: "codex", pkg: "@openai/codex", version: recipeVersion("@ai-sdk/harness-codex", "CODEX_BINARY_VERSION") },
  ];
}

export const stagedDir = (r: Recipe) => join(STAGE, r.harnessId);

export function staged(): Record<string, { version: string; dir: string }> {
  return Object.fromEntries(recipes().map((r) => [r.pkg, { version: r.version, dir: stagedDir(r) }]));
}

/** The real Minsky hooks this probe stages. Chosen because each decides without a database. */
export const MINSKY_HOOKS = {
  /** PreToolUse on Bash: denies raw `git`/`gh` CLI use that has an MCP equivalent. */
  gitCli: "block-git-gh-cli",
  /** PreToolUse on Edit/Write/apply_patch: denies edits to files carrying a generation banner. */
  generatedEdit: "check-generated-file-edit",
} as const;

export const hookBundleDir = () => join(STAGE, "hooks");

function run(argv: string[], cwd: string, env?: Record<string, string>): void {
  const p = Bun.spawnSync(argv, { cwd, env, stdout: "inherit", stderr: "inherit" });
  if (p.exitCode !== 0) throw new Error(`${argv.join(" ")} exited ${p.exitCode}`);
}

function stageCli(r: Recipe): void {
  const dir = stagedDir(r);
  if (existsSync(join(dir, `.staged-${r.version}`))) return;
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), `${JSON.stringify({ private: true, dependencies: { [r.pkg]: r.version } })}\n`);
  run(["bun", "install", "--ignore-scripts", "--no-save"], dir);
  const pkgDir = join(dir, "node_modules", r.pkg);
  const post: string | undefined = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")).scripts?.postinstall;
  if (post) {
    const m = /^node (\S+)$/.exec(post.trim());
    if (!m) throw new Error(`${r.pkg}: unexpected install script ${post}`);
    run(["/usr/bin/sandbox-exec", "-p", installProfile(dir), process.execPath, m[1]!], pkgDir, {
      PATH: "/usr/bin:/bin",
      HOME: join(dir, ".home"),
      TMPDIR: join(dir, ".tmp"),
    });
  }
  writeFileSync(join(dir, `.staged-${r.version}`), "");
}

/** Bundle each real hook from the checkout. Rebuilt every time so a hook edit is never stale. */
export function stageHooks(): Record<string, { bundle: string; source: string; bytes: number }> {
  const out = hookBundleDir();
  mkdirSync(out, { recursive: true });
  const result: Record<string, { bundle: string; source: string; bytes: number }> = {};
  for (const name of Object.values(MINSKY_HOOKS)) {
    const source = join(REPO, ".claude/hooks", `${name}.ts`);
    if (!existsSync(source)) throw new Error(`real hook missing: ${source}`);
    const bundle = join(out, `${name}.js`);
    run(["bun", "build", source, "--target=bun", `--outfile=${bundle}`], REPO);
    result[name] = { bundle, source: `.claude/hooks/${name}.ts`, bytes: readFileSync(bundle).length };
  }
  return result;
}

export function stage(): Recipe[] {
  const all = recipes();
  for (const r of all) stageCli(r);
  stageHooks();
  return all;
}

if (import.meta.main) {
  for (const r of stage()) console.log(`${r.harnessId}: ${r.pkg}@${r.version} staged in ${stagedDir(r)}`);
  console.log(`hooks bundled in ${hookBundleDir()}`);
}
