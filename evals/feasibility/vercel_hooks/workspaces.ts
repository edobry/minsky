/**
 * Real-task checkouts for the workspace experiments (mt#5495), taken from the CACHED SWE-bench Pro
 * images only: nothing is pulled or built, so the HARD-51 tools lock is never needed.
 *
 * Under `~/.local/share/minsky-eval-runs/architecture-probes.lock` (flock, the same lock the sibling
 * Python probes take with fcntl), each image's `/app` is copied out of a container that is CREATED
 * but never started (`--network none`), and the container is removed straight after. Dependency
 * trees (`node_modules`) are left out: the trials edit source files and never run the project. The
 * copy is a plain directory under `out/workspaces/` (gitignored), deleted by `--clean`.
 *
 * Only the base checkout reaches the agent. The image's grading inputs live outside `/app`, and
 * `checkForGrading` refuses a checkout carrying any of the known run-script names at its root.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { HERE } from "./stage.ts";

export const PROBE_LOCK = join(homedir(), ".local/share/minsky-eval-runs/architecture-probes.lock");
const REGISTRY = "ghcr.io/scaleapi/swe-bench_pro-v2";

/** The three common real-task targets. NodeBB is the development repo; the others are held out. */
export const REPOS = {
  nodebb: { role: "development", image: `${REGISTRY}:instance_NodeBB__NodeBB-8168c6c40707478f71b8af60300830fe554c778c-vf2cf3cbd463b7ad942381f1c6d077626485a1e9e`, short: "NodeBB 8168c6c4" },
  element: { role: "held-out", image: `${REGISTRY}:instance_element-hq__element-web-1077729a19c0ce902e713cf6fab42c91fb7907f1-vnan`, short: "element-web 1077729a" },
  ansible: { role: "held-out", image: `${REGISTRY}:instance_ansible__ansible-d33bedc48fdd933b5abd65a77c081876298e2f07-v0f01c69f1e2528b935359cfe578530722bca2c59`, short: "ansible d33bedc4" },
} as const;
export type RepoId = keyof typeof REPOS;

const GRADING_NAMES = ["run_script.sh", "parser.py", "run_tests.sh", "eval.sh", "tests.json"];

export type Extracted = { repo: RepoId; dir: string; files: number; bytes: number; ms: number; cached: boolean; containerRemoved: boolean; git: boolean };

function sh(argv: string[]): { code: number; out: string; err: string } {
  const p = Bun.spawnSync(argv, { stdout: "pipe", stderr: "pipe" });
  return { code: p.exitCode ?? 1, out: p.stdout.toString(), err: p.stderr.toString() };
}

function walk(dir: string): { files: number; bytes: number } {
  let files = 0;
  let bytes = 0;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      const r = walk(p);
      files += r.files;
      bytes += r.bytes;
    } else if (e.isFile()) {
      files++;
      bytes += statSync(p).size;
    }
  }
  return { files, bytes };
}

export function checkForGrading(dir: string): string[] {
  return GRADING_NAMES.filter((n) => existsSync(join(dir, n)));
}

export function workspaceDir(repo: RepoId): string {
  return join(HERE, "out/workspaces", repo);
}

/** Copies `/app` out of the cached image, holding the probe lock for the Docker part only. */
export function extract(repo: RepoId): Extracted {
  const dir = workspaceDir(repo);
  const t0 = performance.now();
  if (existsSync(join(dir, ".extracted"))) {
    // Reuse: report the measurement taken when this checkout was extracted.
    const m = JSON.parse(readFileSync(join(dir, ".extracted"), "utf8")) as { image: string; ms: number; containerRemoved: boolean };
    if (m.image !== REPOS[repo].image) throw new Error(`cached checkout ${repo} came from another image`);
    const w = walk(dir);
    return { repo, dir, ...w, ms: m.ms, cached: true, containerRemoved: m.containerRemoved, git: existsSync(join(dir, ".git")) };
  }
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const name = `mt5495-extract-${repo}-${process.pid}`;
  // One shell under lockf: create (never started), stream /app out, remove. `-k` keeps the lock file.
  const script = [
    "set -e",
    `docker image inspect ${REPOS[repo].image} >/dev/null`,
    `docker create --network none --name ${name} ${REPOS[repo].image} /bin/true >/dev/null`,
    `trap 'docker rm -f ${name} >/dev/null 2>&1 || true' EXIT`,
    `docker cp ${name}:/app/. - | tar -x -C '${dir}' --exclude 'node_modules' --strip-components 1`,
  ].join("\n");
  const r = sh(["/usr/bin/lockf", "-k", "-t", "1800", PROBE_LOCK, "/bin/sh", "-c", script]);
  const containerRemoved = sh(["docker", "container", "inspect", name]).code !== 0;
  if (r.code !== 0) throw new Error(`extract ${repo} failed (${r.code}): ${r.err.slice(0, 400)}`);
  const grading = checkForGrading(dir);
  if (grading.length) throw new Error(`extract ${repo}: grading inputs at the checkout root: ${grading.join(", ")}`);
  const ms = Math.round(performance.now() - t0);
  writeFileSync(join(dir, ".extracted"), JSON.stringify({ image: REPOS[repo].image, ms, containerRemoved }));
  const w = walk(dir);
  return { repo, dir, ...w, ms, cached: false, containerRemoved, git: existsSync(join(dir, ".git")) };
}

export function cleanWorkspaces(): void {
  rmSync(join(HERE, "out/workspaces"), { recursive: true, force: true });
}
