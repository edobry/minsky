#!/usr/bin/env bun
/**
 * Stages the Linux builds of the CLIs the two Vercel adapters' bootstrap recipes install (mt#5496).
 *
 * The cached Harbor task images are linux/amd64 and their agent network mode is `no-network`, so the adapters'
 * own bootstrap (`npm install @anthropic-ai/claude-code@X` / `@openai/codex@Y`) cannot reach the registry from
 * inside a task container. This step downloads the same packages once on the host; the probe mounts ONE variant
 * per CLI read-only into each container, where an offline `npm` shim (incontainer/npm) links it.
 *
 * Versions are read from the installed adapters' source, never typed here. This and the loader copy are the
 * only steps that touch anything outside this directory (the npm registry; a CACHED local alpine image).
 *
 * Variants (each is a directory `npm install` would have produced, with `node_modules/.bin/<cli>`):
 * - `claude-code`       linux-x64 glibc. The portable path: what an amd64 Linux host (a hosted sandbox,
 *                       a CI runner) would install. Its postinstall cannot run for a foreign platform here, so
 *                       the platform binary is hardlinked over `bin/claude.exe` exactly as its install.cjs does.
 * - `claude-code-arm64` HOST-SPECIFIC workaround, never counted as portable setup: on this arm64 Mac the
 *                       amd64 images run under qemu user-mode, where the x64 binary aborts at start; the arm64
 *                       musl build runs natively on the VM's arm64 kernel inside the same amd64 container,
 *                       through musl's own loader copied from the cached alpine:3.20 image.
 * - `codex`             linux-x64 static musl binary behind the package's node launcher (`bin/codex.js`).
 * - `codex-nonode`      the same binary behind a POSIX sh wrapper that does what the launcher does (prepend
 *                       `codex-path` to PATH, set CODEX_MANAGED_BY_NPM=1, exec). For images with no node
 *                       (Ansible); counted as per-benchmark setup wherever it is used.
 *
 * Run under lease.py (it starts one container for the arm64 loader copy); probe.ts also calls it. Idempotent.
 */
import { chmodSync, existsSync, linkSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const HERE = import.meta.dir;
export const STAGE = join(HERE, ".stage");
export const MUSL_SOURCE_IMAGE = "alpine:3.20";

export type HarnessId = "claude-code" | "codex";
export type Variant = "claude-code" | "claude-code-arm64" | "codex" | "codex-nonode";
export type Recipe = { harnessId: HarnessId; pkg: string; version: string };
export const VARIANT_HARNESS: Record<Variant, HarnessId> = {
  "claude-code": "claude-code",
  "claude-code-arm64": "claude-code",
  codex: "codex",
  "codex-nonode": "codex",
};
export const PORTABLE: Record<Variant, boolean> = { "claude-code": true, "claude-code-arm64": false, codex: true, "codex-nonode": true };

function recipeVersion(adapterPkg: string, constant: string): string {
  const src = readFileSync(join(HERE, "node_modules", adapterPkg, "dist/index.js"), "utf8");
  const m = src.match(new RegExp(`const ${constant} = "([^"]+)"`));
  if (!m) throw new Error(`${adapterPkg}: ${constant} not found; adapter source changed`);
  return m[1]!;
}

export function recipe(h: HarnessId): Recipe {
  return h === "claude-code"
    ? { harnessId: h, pkg: "@anthropic-ai/claude-code", version: recipeVersion("@ai-sdk/harness-claude-code", "CLAUDE_CODE_BINARY_VERSION") }
    : { harnessId: h, pkg: "@openai/codex", version: recipeVersion("@ai-sdk/harness-codex", "CODEX_BINARY_VERSION") };
}

export const variantDir = (v: Variant) => join(STAGE, v);
const marker = (v: Variant, r: Recipe) => join(variantDir(v), `.staged-${r.version}`);

function run(argv: string[], cwd: string, env?: Record<string, string>): void {
  const p = Bun.spawnSync(argv, { cwd, stdout: "inherit", stderr: "inherit", env: env ? { ...process.env, ...env } : undefined });
  if (p.exitCode !== 0) throw new Error(`${argv.join(" ")} exited ${p.exitCode}`);
}

function install(dir: string, r: Recipe, cpu: "x64" | "arm64"): void {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), `${JSON.stringify({ private: true, dependencies: { [r.pkg]: r.version } })}\n`);
  // --os/--cpu select the optional platform packages for the task containers, not for this Mac.
  run(["bun", "install", "--ignore-scripts", "--no-save", "--os", "linux", "--cpu", cpu], dir);
}

function relink(dir: string, bin: string, target: string): void {
  const p = join(dir, "node_modules", ".bin", bin);
  rmSync(p, { force: true });
  symlinkSync(target, p);
}

function writeExec(path: string, body: string): void {
  rmSync(path, { force: true });
  writeFileSync(path, body);
  chmodSync(path, 0o755);
}

const STAGERS: Record<Variant, (dir: string, r: Recipe) => void> = {
  "claude-code": (dir, r) => {
    install(dir, r, "x64");
    const nm = join(dir, "node_modules", "@anthropic-ai");
    const exe = join(nm, "claude-code", "bin", "claude.exe");
    rmSync(exe, { force: true });
    linkSync(join(nm, "claude-code-linux-x64", "claude"), exe); // what install.cjs does on linux-x64 glibc
    chmodSync(exe, 0o755);
    rmSync(join(nm, "claude-code-linux-x64-musl"), { recursive: true, force: true });
    relink(dir, "claude", "../@anthropic-ai/claude-code/bin/claude.exe");
  },
  "claude-code-arm64": (dir, r) => {
    install(dir, r, "arm64");
    const nm = join(dir, "node_modules", "@anthropic-ai");
    rmSync(join(nm, "claude-code-linux-arm64"), { recursive: true, force: true });
    const loaderDir = join(nm, "musl-loader");
    mkdirSync(loaderDir, { recursive: true });
    // Docker only under lease.py (probe lock + capacity reservation), with the same VM free-space floor as the probe.
    const reservation = process.env.MT5496_RESERVATION;
    if (!reservation) throw new Error("staging claude-code-arm64 runs a container: run it under lease.py (see README)");
    const df = Bun.spawnSync(["docker", "run", "--rm", "--pull", "never", "--network", "none", "--label", "minsky.probe=mt5496-vercel-harbor", "--label", `${process.env.MT5496_RESERVATION_LABEL ?? "minsky.reservation"}=${reservation}`, "--entrypoint", "sh", MUSL_SOURCE_IMAGE, "-c", "df -k / | tail -1"]);
    const freeGib = Number(df.stdout.toString().trim().split(/\s+/)[3]) / 1048576;
    if (!(freeGib >= 8)) throw new Error(`Docker VM has ${freeGib.toFixed(1)} GiB free; refusing (need 8)`);
    const docker = Bun.spawnSync(
      ["docker", "run", "--rm", "--pull", "never", "--network", "none", "--label", "minsky.probe=mt5496-vercel-harbor", "--label", `${process.env.MT5496_RESERVATION_LABEL ?? "minsky.reservation"}=${reservation}`, "--mount", `type=bind,source=${loaderDir},target=/out`, "--entrypoint", "sh", MUSL_SOURCE_IMAGE, "-c", "cp -L /lib/ld-musl-aarch64.so.1 /out/ && cp -L /lib/ld-musl-aarch64.so.1 /out/libc.musl-aarch64.so.1"],
      { stdout: "inherit", stderr: "inherit" }
    );
    if (docker.exitCode !== 0) throw new Error(`copying the musl loader from cached ${MUSL_SOURCE_IMAGE} failed`);
    writeExec(
      join(nm, "claude-code", "bin", "claude.exe"),
      `#!/bin/sh\n# mt#5496 host-specific: run the arm64 musl build natively through musl's loader (see stage.ts).\nd=$(dirname "$(readlink -f "$0")")/../..\nexec "$d/musl-loader/ld-musl-aarch64.so.1" --library-path "$d/musl-loader" "$d/claude-code-linux-arm64-musl/claude" "$@"\n`
    );
    relink(dir, "claude", "../@anthropic-ai/claude-code/bin/claude.exe");
  },
  codex: (dir, r) => install(dir, r, "x64"),
  "codex-nonode": (dir, r) => {
    install(dir, r, "x64");
    const vend = "@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl";
    writeExec(
      join(dir, "node_modules", "@openai", "codex", "bin", "codex-nonode"),
      `#!/bin/sh\n# mt#5496: what bin/codex.js does, without node (see stage.ts).\nv=$(dirname "$(readlink -f "$0")")/../../../${vend}\nPATH="$v/codex-path:$PATH" CODEX_MANAGED_BY_NPM=1 exec "$v/bin/codex" "$@"\n`
    );
    relink(dir, "codex", "../@openai/codex/bin/codex-nonode");
  },
};

export function stage(variants: Variant[] = Object.keys(STAGERS) as Variant[]): void {
  for (const v of variants) {
    const r = recipe(VARIANT_HARNESS[v]);
    if (existsSync(marker(v, r))) continue;
    STAGERS[v](variantDir(v), r);
    writeFileSync(marker(v, r), "");
    console.log(`${v}: ${r.pkg}@${r.version} staged in ${variantDir(v)}`);
  }
}

if (import.meta.main) stage();
