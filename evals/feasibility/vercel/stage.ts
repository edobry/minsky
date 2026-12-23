#!/usr/bin/env bun
/**
 * Stages the CLI packages the two adapters' bootstrap recipes install, so the probe's sandbox can
 * satisfy `npm install` with no network (mt#5486).
 *
 * The versions are read from the installed adapters' own recipes, never typed here, so the staged
 * binaries are exactly what `@ai-sdk/harness-claude-code` and `@ai-sdk/harness-codex` would install.
 * This is the ONLY step that touches the network: it downloads public npm packages to `.stage/`.
 * Install scripts run afterwards, with Bun rather than node, under the probe's own `sandbox-exec`
 * profile: no network at all, a disposable HOME, writes confined to the package's staging
 * directory, the operator's home unreadable apart from that directory and Bun itself, and the
 * macOS credential CLI (`/usr/bin/security`) not executable.
 *
 * Run: `bun stage.ts` from evals/feasibility/vercel. Idempotent.
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { profile } from "./sandbox.ts";

const HERE = import.meta.dir;
export const STAGE = join(HERE, ".stage");

/** The recipe a harness adapter ships: its harness id and the npm package it installs. */
export type Recipe = { harnessId: string; pkg: string; version: string; bin: string };

function recipeVersion(adapterPkg: string, constant: string): string {
  const src = readFileSync(join(HERE, "node_modules", adapterPkg, "dist/index.js"), "utf8");
  const m = src.match(new RegExp(`const ${constant} = "([^"]+)"`));
  if (!m) throw new Error(`${adapterPkg}: ${constant} not found; adapter source changed`);
  return m[1];
}

export function recipes(): Recipe[] {
  return [
    {
      harnessId: "claude-code",
      pkg: "@anthropic-ai/claude-code",
      version: recipeVersion("@ai-sdk/harness-claude-code", "CLAUDE_CODE_BINARY_VERSION"),
      bin: "claude",
    },
    {
      harnessId: "codex",
      pkg: "@openai/codex",
      version: recipeVersion("@ai-sdk/harness-codex", "CODEX_BINARY_VERSION"),
      bin: "codex",
    },
  ];
}

export function stagedDir(r: Recipe): string {
  return join(STAGE, r.harnessId);
}

function run(argv: string[], cwd: string, env?: Record<string, string>): void {
  const p = Bun.spawnSync(argv, { cwd, env, stdout: "inherit", stderr: "inherit" });
  if (p.exitCode !== 0) throw new Error(`${argv.join(" ")} exited ${p.exitCode}`);
}

/** The sandbox profile a staged package's install script runs under (exported for the tests). */
export function installProfile(dir: string): string {
  for (const d of [".home", ".tmp"]) mkdirSync(join(dir, d), { recursive: true });
  const root = realpathSync(dir);
  const bunRoot = dirname(dirname(realpathSync(process.execPath)));
  return profile({ root, port: null, readable: [root, bunRoot], privatePaths: [] });
}

export function stage(): Recipe[] {
  const all = recipes();
  for (const r of all) {
    const dir = stagedDir(r);
    const marker = join(dir, `.staged-${r.version}`);
    if (existsSync(marker)) continue;
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "package.json"),
      `${JSON.stringify({ private: true, dependencies: { [r.pkg]: r.version } })}\n`
    );
    run(["bun", "install", "--ignore-scripts", "--no-save"], dir);
    // Claude Code's postinstall copies the platform binary over its placeholder. Run it offline.
    const pkgDir = join(dir, "node_modules", r.pkg);
    const pj = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));
    const post: string | undefined = pj.scripts?.postinstall;
    if (post) {
      // The package's script is `node <file>`; run that file with Bun, fully confined.
      const m = /^node (\S+)$/.exec(post.trim());
      if (!m) throw new Error(`${r.pkg}: unexpected install script ${post}`);
      run(["/usr/bin/sandbox-exec", "-p", installProfile(dir), process.execPath, m[1]!], pkgDir, {
        PATH: "/usr/bin:/bin",
        HOME: join(dir, ".home"),
        TMPDIR: join(dir, ".tmp"),
      });
    }
    writeFileSync(marker, "");
  }
  return all;
}

if (import.meta.main) {
  for (const r of stage()) console.log(`${r.harnessId}: ${r.pkg}@${r.version} staged in ${stagedDir(r)}`);
}
