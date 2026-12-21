#!/usr/bin/env bun
/**
 * Opt-in ahead-of-time (AOT) native build of the Minsky CLI.
 *
 *   bun scripts/build-aot.ts [--outfile=<path>] [--verify]
 *   bun run build:aot
 *
 * Requires Bun >= 1.5.0, whose experimental `bun build --compile --aot`
 * compiles JavaScript and TypeScript to machine code. Run this script WITH
 * a 1.5+ binary (`/path/to/bun-1.5 scripts/build-aot.ts`); it refuses to run otherwise and
 * never falls back to a plain `--compile` executable.
 *
 * This is NOT part of `bun run build`, the Dockerfile or any deployment. Those
 * keep shipping the JS bundle (`dist/minsky.js`).
 *
 * Input is the TypeScript native launcher, which loads `src/cli.ts` from
 * source, not the minified bundle.
 * AOT compiles a single-file bundle's module initializers as one function, and
 * gpt-tokenizer's encoding table then needs a ~1.6 MB stack frame, which the
 * compiler rejects (TS100057). Compiling the module graph keeps it modular.
 * Compiling source means `--aot` type-checks it. Nothing here suppresses that.
 *
 * Externals differ from the JS build on purpose. `typescript`, `tiktoken` and
 * `@pnpm/tabtab` are imported statically, and an AOT executable resolves
 * imports inside its own virtual filesystem, so leaving them external makes
 * the CLI fail at startup. They are embedded. Only `vite` stays external: it
 * is imported dynamically, and only by `cockpit start --dev`.
 *
 * `--verify` relocates the executable and companion to a temporary install and
 * uses an isolated HOME and environment. It checks version, help, MCP health,
 * the shim and asset consumers. It exits non-zero on any failure.
 *
 * Runtime files travel in a sibling .assets directory. See docs/cli-native-distribution.md.
 */
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  statSync,
} from "fs";
import { tmpdir } from "os";
import { basename, dirname, join, resolve } from "path";
import { assetDirectoryForExecutable } from "@minsky/shared/native-distribution";
import { BASELINE_INSTALL_FILES } from "../packages/domain/src/setup/hook-provisioning";
import {
  reserveNativeProbePort,
  runNativeProbe,
  verifyNativeAssets,
  verifyNativeShim,
} from "./lib/native-distribution-smoke";

export const MIN_AOT_BUN_VERSION = "1.5.0";
export const AOT_ENTRY = "src/native-cli.ts";
export const DEFAULT_AOT_OUTFILE = "dist-native/minsky-aot";
/** Packages left out of the executable. Each must be loaded dynamically and optionally. */
export const AOT_EXTERNALS = ["vite"] as const;

const BUILD_TIMEOUT_MS = 10 * 60 * 1000;
const HEALTH_DEADLINE_MS = 30 * 1000;

function numericParts(version: string): number[] | null {
  const core = version.split(/[-+]/)[0] ?? "";
  const parts = core.split(".");
  if (parts.length !== 3 || parts.some((p) => !/^\d+$/.test(p))) return null;
  return parts.map(Number);
}

/** True when `version` is at least `minimum`. Pre-release/build suffixes are ignored. */
export function meetsMinimumVersion(version: string, minimum: string): boolean {
  const have = numericParts(version);
  const need = numericParts(minimum);
  if (!have || !need) return false;
  for (let i = 0; i < 3; i++) {
    const h = have[i] ?? 0;
    const n = need[i] ?? 0;
    if (h !== n) return h > n;
  }
  return true;
}

export interface AotCommandOptions {
  bunPath: string;
  entry: string;
  outfile: string;
  buildCommit?: string;
}

/** The exact `bun build` argv for the AOT executable. */
export function buildAotCommand(opts: AotCommandOptions): string[] {
  return [
    opts.bunPath,
    "build",
    "--compile",
    "--aot",
    "--env=disable",
    "--define",
    `MINSKY_NATIVE_BUILD_COMMIT:${JSON.stringify(opts.buildCommit ?? "")}`,
    `--outfile=${opts.outfile}`,
    ...AOT_EXTERNALS.flatMap((pkg) => ["--external", pkg]),
    opts.entry,
  ];
}

/** Environment for probing the executable without touching the caller's Minsky state. */
export function isolatedSmokeEnv(
  home: string,
  base: Record<string, string | undefined>
): Record<string, string> {
  const env: Record<string, string> = {};
  // Pass only OS/locale necessities to avoid inheriting service credentials
  // or database configuration through unrelated environment variables.
  for (const key of [
    "PATH",
    "SystemRoot",
    "ComSpec",
    "TMPDIR",
    "TMP",
    "TEMP",
    "LANG",
    "LC_ALL",
    "TERM",
  ]) {
    const value = base[key];
    if (value !== undefined) env[key] = value;
  }
  env.HOME = home;
  env.XDG_CONFIG_HOME = join(home, ".config");
  env.XDG_STATE_HOME = join(home, ".local", "state");
  return env;
}

export interface CliArgs {
  outfile: string;
  verify: boolean;
}

export function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = { outfile: DEFAULT_AOT_OUTFILE, verify: false };
  for (const arg of argv) {
    if (arg === "--verify") args.verify = true;
    else if (arg.startsWith("--outfile=")) args.outfile = arg.slice("--outfile=".length);
    else
      throw new Error(
        `Unknown argument: ${arg}. Usage: build-aot.ts [--outfile=<path>] [--verify]`
      );
  }
  return args;
}

export interface HealthBody {
  status?: unknown;
  service?: unknown;
  pid?: unknown;
}

/**
 * Why a /health body does NOT prove the spawned executable is serving, or null
 * when it does. The pid must match: a server already listening on the port
 * would otherwise answer for an executable that never started.
 */
export function healthProblem(body: HealthBody | null, spawnedPid: number): string | null {
  if (!body) return "no /health response before the deadline";
  if (body.status !== "ok") return `status was ${JSON.stringify(body.status)}, expected "ok"`;
  if (body.service !== "minsky-mcp") {
    return `service was ${JSON.stringify(body.service)}, expected "minsky-mcp"`;
  }
  if (body.pid !== spawnedPid) {
    return `answered by pid ${JSON.stringify(body.pid)}, not the spawned executable (pid ${spawnedPid})`;
  }
  return null;
}

async function waitForHealth(
  url: string,
  server: { exitCode: number | null }
): Promise<HealthBody | null> {
  const deadline = Date.now() + HEALTH_DEADLINE_MS;
  while (Date.now() < deadline && server.exitCode === null) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(1000) });
      if (res.ok) return (await res.json()) as HealthBody;
    } catch {
      // intentional-swallow: the server is not listening yet; retry until the deadline
    }
    await Bun.sleep(250);
  }
  return null;
}

async function verify(builtExe: string): Promise<string[]> {
  const failures: string[] = [];
  const home = mkdtempSync(join(tmpdir(), "minsky-aot-home-"));
  const cwd = mkdtempSync(join(tmpdir(), "minsky-aot-cwd-"));
  const env = isolatedSmokeEnv(home, process.env);
  const install = mkdtempSync(join(tmpdir(), "minsky-aot-install-"));
  const exe = join(install, basename(builtExe));
  try {
    cpSync(builtExe, exe);
    cpSync(assetDirectoryForExecutable(builtExe), assetDirectoryForExecutable(exe), {
      recursive: true,
    });
    const version = runNativeProbe([exe, "--version"], env, cwd);
    console.log(`--version: exit ${version.exitCode}, ${version.stdout.trim()}`);
    if (version.exitCode !== 0 || !/^\d+\.\d+\.\d+/.test(version.stdout.trim())) {
      failures.push(`--version failed: ${version.stderr.trim() || version.stdout.trim()}`);
    }

    const help = runNativeProbe([exe, "--help"], env, cwd);
    const helpLines = help.stdout.split("\n").filter((l) => l.trim()).length;
    console.log(`--help: exit ${help.exitCode}, ${helpLines} lines`);
    if (help.exitCode !== 0 || !/\bmcp\b/.test(help.stdout)) {
      failures.push(`--help failed: ${help.stderr.trim() || help.stdout.trim()}`);
    }

    const port = reserveNativeProbePort();
    const server = Bun.spawn(
      [exe, "mcp", "start", "--http", "--host=127.0.0.1", `--port=${port}`],
      { env, cwd, stdout: "ignore", stderr: "ignore" }
    );
    try {
      const health = await waitForHealth(`http://127.0.0.1:${port}/health`, server);
      console.log(
        `/health: ${health ? JSON.stringify({ status: health.status, service: health.service, pid: health.pid, spawnedPid: server.pid }) : "no response"}`
      );
      const problem = healthProblem(health, server.pid);
      if (problem) failures.push(`mcp start --http: ${problem}`);
      else await verifyNativeShim(exe, cwd, env, port);
    } finally {
      server.kill();
      await server.exited;
    }
    await verifyNativeAssets(exe, cwd, env, process.env.MINSKY_NATIVE_VERIFY_POSTGRES_URL);
  } finally {
    rmSync(install, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
  return failures;
}

/** Only stamp a clean checkout; a dirty build does not represent its HEAD. */
function cleanBuildCommit(repoRoot: string): string {
  const status = Bun.spawnSync(["git", "status", "--porcelain"], {
    cwd: repoRoot,
    timeout: 15_000,
  });
  if (status.exitCode !== 0 || status.stdout.toString().trim()) return "";
  const head = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: repoRoot, timeout: 15_000 });
  return head.exitCode === 0 ? head.stdout.toString().trim() : "";
}

function buildAssets(repoRoot: string, assetRoot: string): void {
  const cockpit = Bun.spawnSync([process.execPath, "run", "cockpit:build"], {
    cwd: repoRoot,
    timeout: BUILD_TIMEOUT_MS,
    stdout: "inherit",
    stderr: "inherit",
  });
  if (cockpit.exitCode !== 0) throw new Error("Cockpit frontend build failed");

  mkdirSync(join(assetRoot, "storage", "migrations"), { recursive: true });
  cpSync(
    join(repoRoot, "packages/domain/src/storage/migrations/pg"),
    join(assetRoot, "storage/migrations/pg"),
    {
      recursive: true,
      filter: (path) =>
        statSync(path).isDirectory() || path.endsWith(".sql") || basename(path) === "_journal.json",
    }
  );
  mkdirSync(join(assetRoot, "rules"), { recursive: true });
  cpSync(join(repoRoot, "packages/domain/src/rules/corpus"), join(assetRoot, "rules/corpus"), {
    recursive: true,
    filter: (path) => statSync(path).isDirectory() || path.endsWith(".mdc"),
  });
  cpSync(join(repoRoot, "src/cockpit/web/dist"), join(assetRoot, "cockpit-web"), {
    recursive: true,
  });
  const hooks = join(assetRoot, "hooks");
  mkdirSync(hooks, { recursive: true });
  for (const fileName of BASELINE_INSTALL_FILES) {
    const target = join(hooks, fileName);
    copyFileSync(join(repoRoot, ".claude/hooks", fileName), target);
    if (process.platform !== "win32") chmodSync(target, 0o755);
  }
}

/** Replace a completed pair together, retaining the previous pair on failure. */
function publishNativeDistribution(stagedExe: string, outfile: string): void {
  const assets = assetDirectoryForExecutable(outfile);
  if (existsSync(outfile) && !lstatSync(outfile).isFile()) {
    throw new Error(`Native executable output is not a regular file: ${outfile}`);
  }
  if (existsSync(assets) && !lstatSync(assets).isDirectory()) {
    throw new Error(`Native companion output is not a directory: ${assets}`);
  }
  const backup = mkdtempSync(join(dirname(outfile), ".minsky-aot-backup-"));
  const moves = [
    { from: assetDirectoryForExecutable(stagedExe), to: assets, saved: join(backup, "assets") },
    { from: stagedExe, to: outfile, saved: join(backup, "executable") },
  ];
  const replaced: typeof moves = [];
  try {
    for (const move of moves) {
      if (existsSync(move.to)) renameSync(move.to, move.saved);
      renameSync(move.from, move.to);
      replaced.push(move);
    }
  } catch (error) {
    // A failed restoration must preserve the backup for recovery.
    try {
      for (const move of replaced.reverse()) renameSync(move.to, move.from);
      for (const move of moves) {
        if (existsSync(move.saved)) renameSync(move.saved, move.to);
      }
    } catch (restoreError) {
      throw new Error(
        `Native output replacement and restoration failed; previous artifacts are in ${backup}`,
        { cause: restoreError }
      );
    }
    rmSync(backup, { recursive: true, force: true });
    throw error;
  }
  rmSync(backup, { recursive: true, force: true });
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (!meetsMinimumVersion(Bun.version, MIN_AOT_BUN_VERSION)) {
    console.error(
      `AOT compilation needs Bun >= ${MIN_AOT_BUN_VERSION}; this is Bun ${Bun.version}.\n` +
        `Run this script with a Bun ${MIN_AOT_BUN_VERSION}+ binary: /path/to/bun scripts/build-aot.ts`
    );
    process.exit(2);
  }

  const repoRoot = resolve(import.meta.dir, "..");
  const outfile = resolve(repoRoot, args.outfile);
  mkdirSync(dirname(outfile), { recursive: true });
  const stage = mkdtempSync(join(dirname(outfile), ".minsky-aot-"));
  try {
    const stagedExe = join(stage, basename(outfile));
    const stagedAssets = assetDirectoryForExecutable(stagedExe);
    const started = Date.now();
    buildAssets(repoRoot, stagedAssets);
    const cmd = buildAotCommand({
      bunPath: process.execPath,
      entry: AOT_ENTRY,
      outfile: stagedExe,
      buildCommit: cleanBuildCommit(repoRoot),
    });
    console.log(`$ ${cmd.join(" ")}`);
    const build = Bun.spawnSync(cmd, {
      cwd: repoRoot,
      timeout: BUILD_TIMEOUT_MS,
      stdout: "inherit",
      stderr: "inherit",
    });
    if (build.exitCode !== 0) throw new Error(`AOT build failed (exit ${build.exitCode})`);

    if (args.verify) {
      const failures = await verify(stagedExe);
      if (failures.length > 0) throw new Error(failures.join("\n"));
      console.log("PASS: relocated native CLI, MCP health, shim, rules, hooks and Cockpit");
    }

    const assets = assetDirectoryForExecutable(outfile);
    publishNativeDistribution(stagedExe, outfile);
    const size = statSync(outfile).size;
    console.log(
      `Built ${outfile} (${(size / 1024 / 1024).toFixed(1)} MiB) and ${assets} in ${Date.now() - started} ms`
    );
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  await main();
}
