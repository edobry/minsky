#!/usr/bin/env bun
/**
 * Opt-in ahead-of-time (AOT) native build of the Minsky CLI.
 *
 *   bun scripts/build-aot.ts [--outfile=<path>] [--verify]
 *   bun run build:aot
 *   bun run check:native-types   (the build's type errors, without building)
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
 * `--verify` relocates only the executable to a temporary install and
 * uses an isolated HOME and environment. It checks version, help, MCP health,
 * the shim and asset consumers. It exits non-zero on any failure.
 *
 * Runtime files are embedded in the executable (bun --asset). See docs/cli-native-distribution.md.
 */
import { recordVerification } from "./lib/native-receipt";
import { verifyProjectModules } from "./lib/native-module-smoke";
import { cpSync, mkdirSync, mkdtempSync, rmSync, statSync } from "fs";
import { tmpdir } from "os";
import { basename, dirname, join, resolve } from "path";
import { buildNativeAssets, publishNativeDistribution } from "./lib/native-distribution-build";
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

interface NativeCommandOptions {
  mode: "aot" | "release";
  bunPath: string;
  entry: string;
  outfile: string;
  buildCommit?: string;
  /** Repo-root-relative staging directory embedded as the runtime assets. */
  assetDirectory: string;
}

/** The constants the native build substitutes. The type check takes the same names: a define
 * can remove a branch, and a module only that branch imports, from what is checked. */
function nativeDefineFlags(buildCommit: string, assetDirectory: string): string[] {
  return [
    "--define",
    `MINSKY_NATIVE_BUILD_COMMIT:${JSON.stringify(buildCommit)}`,
    "--define",
    `MINSKY_NATIVE_ASSET_DIR:${JSON.stringify(assetDirectory)}`,
  ];
}

/**
 * The type errors of the native build, without building. The values stand in for a clean
 * checkout's. `bun check` has no `--external`, so it also follows the packages in
 * AOT_EXTERNALS, where an import that does not resolve fails the check.
 */
export function buildNativeTypeCheckCommand(bunPath: string): string[] {
  return [
    bunPath,
    "check",
    "--aot",
    "--no-script",
    ...nativeDefineFlags("0000000", ".minsky-native-assets-check"),
    AOT_ENTRY,
  ];
}

/** Both native launchers use the same runtime assets and externals. */
export function buildNativeCommand(opts: NativeCommandOptions): string[] {
  return [
    opts.bunPath,
    "build",
    "--compile",
    ...(opts.mode === "aot" ? ["--aot"] : []),
    "--env=disable",
    ...nativeDefineFlags(opts.buildCommit ?? "", opts.assetDirectory),
    `--asset=${opts.assetDirectory}`,
    `--outfile=${opts.outfile}`,
    ...AOT_EXTERNALS.flatMap((pkg) => ["--external", pkg]),
    opts.entry,
  ];
}

/** Stage directly under the build root. AOT retains the whole relative path, while
 * ordinary compilation keeps the directory basename. Delete it before relocation checks.
 */
export function compileNativeRuntime(
  mode: NativeCommandOptions["mode"],
  outfile: string,
  buildCommit?: string
): void {
  const repoRoot = resolve(import.meta.dir, "..");
  const assets = mkdtempSync(join(repoRoot, ".minsky-native-assets-"));
  try {
    buildNativeAssets(repoRoot, assets, process.execPath, BUILD_TIMEOUT_MS);
    const cmd = buildNativeCommand({
      mode,
      bunPath: process.execPath,
      entry: AOT_ENTRY,
      outfile,
      buildCommit,
      assetDirectory: basename(assets),
    });
    console.log(`$ ${cmd.join(" ")}`);
    const build = Bun.spawnSync(cmd, {
      cwd: repoRoot,
      timeout: BUILD_TIMEOUT_MS,
      stdout: "inherit",
      stderr: "inherit",
    });
    if (build.exitCode !== 0) throw new Error(`Native build failed (exit ${build.exitCode})`);
  } finally {
    rmSync(assets, { recursive: true, force: true });
  }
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
  commit?: unknown;
}

/**
 * Why a /health body does NOT prove the spawned executable is serving, or null
 * when it does. The pid must match: a server already listening on the port
 * would otherwise answer for an executable that never started.
 */
export function healthProblem(
  body: HealthBody | null,
  spawnedPid: number,
  buildCommit?: string
): string | null {
  if (!body) return "no /health response before the deadline";
  if (body.status !== "ok") return `status was ${JSON.stringify(body.status)}, expected "ok"`;
  if (body.service !== "minsky-mcp") {
    return `service was ${JSON.stringify(body.service)}, expected "minsky-mcp"`;
  }
  if (body.pid !== spawnedPid) {
    return `answered by pid ${JSON.stringify(body.pid)}, not the spawned executable (pid ${spawnedPid})`;
  }
  if (buildCommit && body.commit !== buildCommit) {
    return `build commit was ${JSON.stringify(body.commit)}, expected ${buildCommit}`;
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

async function verify(builtExe: string, buildCommit: string): Promise<string[]> {
  const failures: string[] = [];
  const home = mkdtempSync(join(tmpdir(), "minsky-aot-home-"));
  const cwd = mkdtempSync(join(tmpdir(), "minsky-aot-cwd-"));
  const env = isolatedSmokeEnv(home, process.env);
  const install = mkdtempSync(join(tmpdir(), "minsky-aot-install-"));
  const exe = join(install, `relocated-${basename(builtExe)}`);
  try {
    // Only the executable is relocated: every runtime asset must come from inside it.
    cpSync(builtExe, exe);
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
      // eslint-disable-next-line custom/require-isolated-service-start -- `isolatedSmokeEnv` builds the environment
      [exe, "mcp", "start", "--http", "--host=127.0.0.1", `--port=${port}`],
      { env, cwd, stdout: "ignore", stderr: "ignore" }
    );
    try {
      const health = await waitForHealth(`http://127.0.0.1:${port}/health`, server);
      console.log(
        `/health: ${health ? JSON.stringify({ status: health.status, service: health.service, pid: health.pid, spawnedPid: server.pid, commit: health.commit }) : "no response"}`
      );
      const problem = healthProblem(health, server.pid, buildCommit);
      if (problem) failures.push(`mcp start --http: ${problem}`);
      else await verifyNativeShim(exe, cwd, env, port);
    } finally {
      server.kill();
      await server.exited;
    }
    await verifyProjectModules([exe], env, "native");
    await verifyNativeAssets(
      exe,
      cwd,
      env,
      process.env.MINSKY_NATIVE_VERIFY_POSTGRES_URL,
      process.env.MINSKY_NATIVE_VERIFY_FRESH_POSTGRES_URL
    );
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

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const checkTypes = argv.length === 1 && argv[0] === "--check-types";
  const args = parseArgs(checkTypes ? [] : argv);
  if (!meetsMinimumVersion(Bun.version, MIN_AOT_BUN_VERSION)) {
    console.error(
      `AOT compilation needs Bun >= ${MIN_AOT_BUN_VERSION}; this is Bun ${Bun.version}.\n` +
        `Run this script with a Bun ${MIN_AOT_BUN_VERSION}+ binary: /path/to/bun scripts/build-aot.ts`
    );
    process.exit(2);
  }

  const repoRoot = resolve(import.meta.dir, "..");
  if (checkTypes) {
    const check = Bun.spawnSync(buildNativeTypeCheckCommand(process.execPath), {
      cwd: repoRoot,
      timeout: BUILD_TIMEOUT_MS,
      stdout: "inherit",
      stderr: "inherit",
    });
    // A check killed at the timeout has no exit code, which must not read as a pass.
    process.exit(check.exitCode ?? 1);
  }
  // Capture before creating the output parent or staging artifacts. Custom
  // output directories inside the checkout may not be gitignored.
  const buildCommit = cleanBuildCommit(repoRoot);
  const outfile = resolve(repoRoot, args.outfile);
  mkdirSync(dirname(outfile), { recursive: true });
  const stage = mkdtempSync(join(dirname(outfile), ".minsky-aot-"));
  try {
    const stagedExe = join(stage, basename(outfile));
    const started = Date.now();
    compileNativeRuntime("aot", stagedExe, buildCommit);

    if (args.verify) {
      const failures = await verify(stagedExe, buildCommit);
      if (failures.length > 0) throw new Error(failures.join("\n"));
      recordVerification(stagedExe);
      console.log("PASS: relocated native CLI, MCP health, shim, rules, hooks and Cockpit");
    }

    publishNativeDistribution(stagedExe, outfile);
    const size = statSync(outfile).size;
    console.log(
      `Built ${outfile} (${(size / 1024 / 1024).toFixed(1)} MiB) in ${Date.now() - started} ms`
    );
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  await main();
}
