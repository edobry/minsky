/**
 * Generic Harbor task handling for mt#5496: everything here reads the task directory and its image, never a
 * per-task list. A held-out task needs only its directory path.
 *
 * - `loadTask` reads `task.toml` (Harbor 1.x schema) and the cached image's own working directory.
 * - `grade` runs the task's OWN verifier (`tests/test.sh`) in a FRESH container from the same image: the
 *   submission patch is applied first, and only then are the task's `tests/` uploaded to /tests, so the
 *   agent container never holds the verifier, and the verifier never sees the agent container.
 *
 * The task's `solution/` is read only by `grade` for the gold-patch positive control. It is never uploaded
 * to an agent container and never shown to a scripted or real model.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { DockerTaskSandbox, docker, type Compat } from "./docker-sandbox.ts";

export type HarborTask = {
  dir: string;
  name: string;
  image: string;
  workdir: string;
  agentNetwork: string;
  verifierNetwork: string;
  memoryMb: number;
  verifierTimeoutSec: number;
  benchmark: string;
  /** The image as Docker reports it: platform and size, for the bootstrap dependency record. */
  imageInfo: { os: string; arch: string; sizeMb: number; id: string };
};

export function loadTask(dir: string): HarborTask {
  const toml = Bun.TOML.parse(readFileSync(join(dir, "task.toml"), "utf8")) as any;
  const image: string | undefined = toml.environment?.docker_image;
  if (!image) throw new Error(`${dir}: task.toml names no environment.docker_image`);
  const insp = docker(["image", "inspect", image, "--format", "{{.Os}}|{{.Architecture}}|{{.Size}}|{{.Id}}|{{.Config.WorkingDir}}"], { check: false });
  if (insp.rc !== 0) throw new Error(`image not cached locally (this probe never pulls): ${image}`);
  const [os, arch, size, id, wd] = insp.stdout.toString().trim().split("|");
  return {
    dir,
    name: basename(dir),
    image,
    workdir: wd || "/app",
    agentNetwork: toml.agent?.network_mode ?? "unknown",
    verifierNetwork: toml.verifier?.network_mode ?? "unknown",
    memoryMb: Number(toml.environment?.memory_mb ?? 4096),
    verifierTimeoutSec: Number(toml.verifier?.timeout_sec ?? 1800),
    benchmark: String(toml.task?.name ?? "").split("/")[0] || "unknown",
    imageInfo: { os: os!, arch: arch!, sizeMb: Math.round(Number(size) / 1e6), id: id!.replace("sha256:", "").slice(0, 12) },
  };
}

/** Upload a host directory into a container as a tar stream (the container's root creates the files). */
export function uploadDir(container: string, src: string, target: string): void {
  const tar = Bun.spawnSync(["/usr/bin/tar", "-c", "--no-xattrs", "--no-mac-metadata", "-C", src, "."], { env: { COPYFILE_DISABLE: "1", PATH: "/usr/bin:/bin" }, stdout: "pipe", stderr: "pipe" });
  if (tar.exitCode !== 0) throw new Error(`tar ${src}: ${tar.stderr.toString()}`);
  const r = docker(["exec", "-i", container, "sh", "-c", 'mkdir -p "$1" && tar -x --no-same-owner -C "$1"', "sh", target], { input: tar.stdout, check: false });
  if (r.rc !== 0) throw new Error(`upload ${src} -> ${target}: ${r.stderr}`);
}

export type GradeResult = { applied: boolean; rc: number; reward: number | null; required?: string; ms: number; note?: string; tail?: string; runner_tail?: string };

/**
 * Fresh-container grading. `patch` is a unified diff against the image's checkout ("" = unpatched control).
 * The grader container has no network: the measured verifiers here start their own local services
 * (NodeBB: redis) and need none, which is recorded rather than assumed (a failure would show in `note`).
 */
export async function grade(task: HarborTask, patch: string, o: { inContainerDir: string; reservation?: string; reservationLabel?: string; memoryMb: number; compat?: Compat }): Promise<GradeResult> {
  const t0 = performance.now();
  const sb = await DockerTaskSandbox.create({
    image: task.image, workdir: task.workdir, upstreamPort: 9, stage: {}, inContainerDir: o.inContainerDir,
    memoryMb: o.memoryMb, reservation: o.reservation, reservationLabel: o.reservationLabel, relay: false, proxyEnv: false, compat: o.compat,
  });
  try {
    let applied = true;
    if (patch) {
      await sb.writeTextFile({ path: "/tmp/mt5496-submission.patch", content: patch });
      const r = await sb.run({ command: "git apply --check /tmp/mt5496-submission.patch && git apply /tmp/mt5496-submission.patch" });
      applied = r.exitCode === 0;
    }
    uploadDir(sb.name, join(task.dir, "tests"), "/tests"); // only now, after the patch
    const r = await sb.run({ command: "bash /tests/test.sh", env: { PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" }, abortSignal: AbortSignal.timeout(task.verifierTimeoutSec * 1000) });
    const reward = await sb.readTextFile({ path: "/logs/verifier/reward.txt" });
    // The task runner's own output (test counts, errors), for diagnosing a grade; not task sources.
    const runErr = (await sb.run({ command: "tail -c 2000 /logs/verifier/run-script-stderr.txt 2>/dev/null; tail -c 600 /logs/verifier/run-script-stdout.txt 2>/dev/null" })).stdout;
    const required = /Required tests: (\d+)[\s\S]*?Required tests that passed: (\d+)/.exec(r.stdout);
    return {
      applied,
      rc: r.exitCode,
      reward: reward == null ? null : Number(reward.trim()),
      required: required ? `${required[2]}/${required[1]}` : undefined,
      ms: Math.round(performance.now() - t0),
      note: reward == null ? r.stdout.split("\n").slice(-6).join(" | ").slice(0, 400) : undefined,
      // Verifier's own last lines (test counts, not sources), kept for diagnosis.
      tail: `${r.stdout}\n${r.stderr}`.trim().split("\n").slice(-4).join(" | ").slice(-300),
      runner_tail: runErr.trim().split("\n").slice(-6).join(" | ").slice(-500),
    };
  } finally {
    await sb.destroy();
  }
}

/** The gold patch, read by the grader only (positive control for the grading pipeline). */
export function goldPatch(task: HarborTask): string {
  const p = join(task.dir, "solution", "gold_patch.diff");
  if (!existsSync(p)) throw new Error(`${task.name}: no solution/gold_patch.diff`);
  return readFileSync(p, "utf8");
}

/** Every file name under the task directory that an agent container must never contain. */
export function privateNames(task: HarborTask): string[] {
  return ["tests", "solution"].flatMap((d) => (existsSync(join(task.dir, d)) ? readdirSync(join(task.dir, d)) : []));
}
