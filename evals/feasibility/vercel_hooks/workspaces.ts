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
import { dirname, join } from "node:path";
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

export type Extracted = { repo: RepoId; dir: string; files: number; bytes: number; ms: number; lockWaitMs: number | null; cached: boolean; containerRemoved: boolean; git: boolean };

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

/** `ms` is the extraction itself, from lock acquisition; `lockWaitMs` is time queued behind other workers. */
type Marker = { image: string; ms: number; lockWaitMs?: number; containerRemoved: boolean };

/** A reused checkout must come from the right image, with its container confirmed removed, and be intact. */
export function validateCheckout(repo: RepoId, m: Marker | null, dir: string): string[] {
  const problems: string[] = [];
  if (!m) return ["no extraction marker"];
  if (m.image !== REPOS[repo].image) problems.push("marker names another image");
  if (m.containerRemoved !== true) problems.push("extraction container was not confirmed removed");
  if (!existsSync(join(dir, ".git"))) problems.push("no .git directory");
  const grading = checkForGrading(dir);
  if (grading.length) problems.push(`grading inputs at the checkout root: ${grading.join(", ")}`);
  return problems;
}

/**
 * Copies `/app` out of the cached image, holding the probe lock for the Docker part only. Every
 * stage is checked: `pipefail` covers both ends of `docker cp | tar`, the container is removed
 * explicitly (not in a swallowing trap) and its absence confirmed afterwards, and `--pull=never`
 * makes `docker create` itself refuse a missing image. Only then is the `.extracted` marker
 * written; any failure removes the partial checkout and throws.
 */
export function extract(repo: RepoId): Extracted {
  const dir = workspaceDir(repo);
  const t0 = performance.now();
  if (existsSync(join(dir, ".extracted"))) {
    // Reuse: validate, then report the measurement taken when this checkout was extracted.
    let m: Marker | null = null;
    try {
      m = JSON.parse(readFileSync(join(dir, ".extracted"), "utf8")) as Marker;
    } catch {
      // intentional-swallow: an unreadable marker is reported by validateCheckout as "no extraction marker"
      m = null;
    }
    const problems = validateCheckout(repo, m, dir);
    if (problems.length) throw new Error(`cached checkout ${repo} is not usable (${problems.join("; ")}); run \`bun probe.ts --clean\``);
    const w = walk(dir);
    if (w.files === 0) throw new Error(`cached checkout ${repo} is empty; run \`bun probe.ts --clean\``);
    return { repo, dir, ...w, ms: m!.ms, lockWaitMs: m!.lockWaitMs ?? null, cached: true, containerRemoved: true, git: true };
  }
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const name = `mt5495-extract-${repo}-${process.pid}`;
  // The locked script writes the time it acquired the lock here, so queueing is not counted as setup.
  const acquiredFile = join(dirname(dir), `.${repo}.lock-acquired`);
  rmSync(acquiredFile, { force: true });
  const img = REPOS[repo].image;
  // One bash under lockf: create (never started), stream /app out, remove. `-k` keeps the lock file.
  const script = [
    "set -eu",
    "set -o pipefail",
    `/usr/bin/perl -MTime::HiRes=time -e 'printf "%.0f", time*1000' > '${acquiredFile}'`,
    `docker image inspect ${img} >/dev/null`,
    `docker create --pull=never --network none --name ${name} ${img} /bin/true >/dev/null`,
    "rc=0",
    `docker cp ${name}:/app/. - | tar -x -C '${dir}' --exclude 'node_modules' --strip-components 1 || rc=$?`,
    `docker rm -f ${name} >/dev/null || exit 90`,
    // Confirm the container is gone, still under the lock. Only Docker's own "No such container"
    // answer counts as absence: any other inspect failure (daemon unreachable, ...) is not proof.
    `if out=$(docker container inspect ${name} 2>&1); then exit 91; fi`,
    `case "$out" in *"No such container"*|*"no such container"*) ;; *) echo "$out" >&2; exit 92 ;; esac`,
    "exit $rc",
  ].join("\n");
  const r = sh(["/usr/bin/lockf", "-k", "-t", "1800", PROBE_LOCK, "/bin/bash", "-c", script]);
  // Removal is confirmed inside the locked script; codes 90-92 are its removal outcomes.
  const containerRemoved = r.code !== 90 && r.code !== 91 && r.code !== 92;
  const fail = (why: string): never => {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // intentional-swallow: the extraction error below is the one to report; out/ is gitignored
    }
    throw new Error(`extract ${repo} failed: ${why}`);
  };
  const REMOVAL: Record<number, string> = { 90: "docker rm failed", 91: "container still exists after docker rm", 92: "could not confirm the container is gone (docker inspect failed for another reason)" };
  if (!containerRemoved) fail(`${REMOVAL[r.code]}; check with \`docker container inspect ${name}\`: ${r.err.slice(0, 300)}`);
  if (r.code !== 0) fail(`exit ${r.code}: ${r.err.slice(0, 400)}`);
  const endWall = Date.now();
  const totalMs = Math.round(performance.now() - t0);
  let acquiredAt = NaN;
  try {
    acquiredAt = Number(readFileSync(acquiredFile, "utf8").trim());
    rmSync(acquiredFile, { force: true });
  } catch {
    // intentional-swallow: checked just below; a missing timestamp fails the extraction
  }
  if (!Number.isFinite(acquiredAt)) fail("the locked script did not record when it acquired the lock");
  const ms = Math.max(0, endWall - acquiredAt);
  const lockWaitMs = Math.max(0, totalMs - ms);
  const marker: Marker = { image: img, ms, lockWaitMs, containerRemoved };
  const problems = validateCheckout(repo, marker, dir);
  if (problems.length) fail(problems.join("; "));
  const w = walk(dir);
  if (w.files === 0) fail("no files extracted");
  writeFileSync(join(dir, ".extracted"), JSON.stringify(marker));
  return { repo, dir, ...w, ms, lockWaitMs, cached: false, containerRemoved, git: true };
}

export function cleanWorkspaces(): void {
  rmSync(join(HERE, "out/workspaces"), { recursive: true, force: true });
}
