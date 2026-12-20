#!/usr/bin/env bun
/**
 * mt#5496 probe: the Vercel `HarnessAgent` adapters (Claude Code, Codex) inside cached Harbor task images, with
 * a scripted local model and no network. Writes `summary.json` (sanitized: task names, no host paths, no task
 * sources, no transcripts, no credentials) and exits non-zero if any expectation fails, so a false pass fails.
 *
 * Run under the Docker lease (from evals/):
 *   uv run --locked --offline python -m feasibility.vercel_harbor.lease --containers 2 --memory-mb 2048 -- \
 *     bun --cwd feasibility/vercel_harbor probe.ts --task <dir> [--task <dir> ...] [--sections a,b] [--out file]
 * The first --task is the development task; the rest are held-out onboarding targets (no code change allowed).
 */
// First import: stubs the OS credential CLIs before any adapter module loads (see keychain-stub.ts).
import "./keychain-stub.ts";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { AUTH_CASES, authCase } from "./auth.ts";
import { DockerTaskSandbox, docker, leftovers } from "./docker-sandbox.ts";
import { grade, goldPatch, loadTask, type HarborTask } from "./harbor-task.ts";
import { harborExecOnly, harborExecSignature, REFUSAL } from "./harbor-exec.ts";
import { PROVIDERS, type ProviderId } from "./providers.ts";
import { PORTABLE, recipe, stage, VARIANT_HARNESS, variantDir, type Variant } from "./stage.ts";
import { INCONTAINER, leaseFromEnv, taskTrial } from "./trial.ts";
import { HarnessAgent } from "@ai-sdk/harness/agent";
import { Upstream } from "./upstream.ts";

const HERE = import.meta.dir;
const EVALS = resolve(HERE, "../..");
const args = process.argv.slice(2);
const flag = (k: string) => args.flatMap((a, i) => (a === k ? [args[i + 1]!] : []));
const taskDirs = flag("--task");
const sections = new Set((flag("--sections")[0] ?? "survey,variants,controls,trials,network-control,auth,harbor-exec").split(","));
const outFile = flag("--out")[0] ?? join(HERE, "summary.json");
// Checkpoints: each finished item (trial, control, auth case...) is kept in out/checkpoints.json (gitignored), so a
// run cut short resumes with only the outstanding items. An entry is reused only when its fingerprint matches: the
// hash of every runtime source file in this directory (incontainer/ included) plus the item's own inputs (task
// image id, compat mounts and env). Any code, image or workaround change therefore re-runs the item. Each entry
// keeps the duration of the run that produced it, so reported wall times survive reuse. `--fresh` discards all.
const CKPT = join(HERE, "out", "checkpoints.json");
mkdirSync(join(HERE, "out"), { recursive: true });
if (args.includes("--fresh")) rmSync(CKPT, { force: true });
const ckpt: Record<string, { fp: string; ms: number; v: any }> = existsSync(CKPT) ? JSON.parse(readFileSync(CKPT, "utf8")) : {};
const RUNTIME_FILES = [...new Bun.Glob("{*.ts,*.py,incontainer/*}").scanSync({ cwd: HERE })].filter((f) => !/^(report|unit\.test)\.ts$/.test(f)).sort();
const CODE_FP = sha256(RUNTIME_FILES.map((f) => `${f}\0${readFileSync(join(HERE, f), "utf8")}`).join("\0"));
const reused: string[] = [];
const rerun: string[] = [];
function sha256(s: string | Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(s).digest("hex");
}
/** Per-item inputs beyond the code: the task image's id, and for compat-* items the workaround's content. */
const IMAGE_IDS: Record<string, string> = {};
let COMPAT_FP: string | null = null;
async function once<T>(key: string, f: () => Promise<T>): Promise<T> {
  const task = Object.keys(IMAGE_IDS).find((n) => key.includes(n));
  const inputs = { image: task ? IMAGE_IDS[task] : null, compat: key.startsWith("compat-") ? COMPAT_FP : null };
  const fp = sha256(`${CODE_FP}\0${JSON.stringify(inputs)}`);
  const hit = ckpt[key];
  if (hit && typeof hit === "object" && hit.fp === fp && "v" in hit) {
    reused.push(key);
    return hit.v as T;
  }
  if (hit) rerun.push(key);
  const t0 = performance.now();
  const v = await f();
  ckpt[key] = { fp, ms: Math.round(performance.now() - t0), v };
  writeFileSync(CKPT, JSON.stringify(ckpt));
  return v;
}
/** Duration recorded when the checkpointed item actually ran (not the lookup). */
const msOf = (key: string) => ckpt[key]?.ms ?? 0;
if (!taskDirs.length) throw new Error("pass at least one --task <harbor task dir>");
process.env.WORKFLOW_ENCRYPTION_SECRET ??= Buffer.alloc(32, 7).toString("base64"); // synthetic

/** Variant order per provider: the portable build first; the next one is tried only if it fails, and counted. */
const LADDER: Record<ProviderId, Variant[]> = { "claude-code": ["claude-code", "claude-code-arm64"], codex: ["codex", "codex-nonode"] };
const SECRET = "sk-synthetic-direct-mt5496";
/** The host each CLI's login mode must be pinned to (the negative controls require exactly this host). */
const VENDOR_HOST: Record<ProviderId, string> = { "claude-code": "api.anthropic.com", codex: "chatgpt.com" };
const lease = leaseFromEnv();
const assertions: { name: string; ok: boolean; detail?: unknown }[] = [];
const expect = (name: string, ok: boolean, detail?: unknown) => assertions.push({ name, ok, ...(ok ? {} : { detail }) });
const log = (s: string) => console.error(`[mt5496] ${s}`);

// Docker VM disk: refuse to start below 8 GiB free inside the VM (the host check is in lease.py).
const vmFree = docker(["run", "--rm", "--pull", "never", "--network", "none", "--label", "minsky.probe=mt5496-vercel-harbor", "--entrypoint", "sh", "alpine:3.20", "-c", "df -k / | tail -1"], { check: false });
const vmFreeGb = Math.round((Number(vmFree.stdout.toString().trim().split(/\s+/)[3]) / 1048576) * 10) / 10;
if (!(vmFreeGb >= 8)) throw new Error(`Docker VM has ${vmFreeGb} GiB free; refusing (need 8)`);

stage();
const tasks = taskDirs.map(loadTask);
for (const t of tasks) {
  const id = docker(["image", "inspect", "--format", "{{.Id}}", t.image], { check: false }).stdout.toString().trim();
  if (!id) throw new Error(`task image ${t.image} is not cached; this probe never pulls`);
  IMAGE_IDS[t.name] = id;
}
const summary: Record<string, any> = {
  study: "mt#5496 Vercel HarnessAgent adapters in cached Harbor task images",
  model: "scripted loopback upstream; no inference, no provider traffic, no paid API, no gateway",
  generated_at: new Date().toISOString(),
  environment: {
    adapters: Object.fromEntries((["@ai-sdk/harness", "@ai-sdk/harness-claude-code", "@ai-sdk/harness-codex"] as const).map((n) => [n, JSON.parse(readFileSync(join(HERE, "node_modules", n, "package.json"), "utf8")).version])),
    clis: { "claude-code": recipe("claude-code").version, codex: recipe("codex").version },
    harbor: (() => {
      const s = harborExecSignature(EVALS);
      return "error" in s ? s : { version: s.version, exec_params: s.params, exec_result_fields: s.returns, exec_has_stdin_or_stream: s.hasStdin };
    })(),
    docker_server: docker(["version", "--format", "{{.Server.Version}} {{.Server.Os}}/{{.Server.Arch}}"]).stdout.toString().trim(),
    host: `${process.platform}/${process.arch}`,
    amd64_execution: "qemu-x86_64 user-mode emulation (arm64 Docker VM)",
    docker_vm_free_gb_at_start: vmFreeGb,
    bun: Bun.version,
  },
  tasks: tasks.map((t, i) => ({ name: t.name, benchmark: t.benchmark, role: i === 0 ? "development" : "held-out onboarding", image_id: t.imageInfo.id, image_platform: `${t.imageInfo.os}/${t.imageInfo.arch}`, image_mb: t.imageInfo.sizeMb, agent_network: t.agentNetwork, verifier_network: t.verifierNetwork, workdir: t.workdir })),
};

async function withSandbox<T>(task: HarborTask, stageMap: Record<string, string>, f: (sb: DockerTaskSandbox) => Promise<T>, extra: Partial<Parameters<typeof DockerTaskSandbox.create>[0]> = {}): Promise<T> {
  const sb = await DockerTaskSandbox.create({ image: task.image, workdir: task.workdir, upstreamPort: 9, stage: stageMap, inContainerDir: INCONTAINER, memoryMb: lease.memoryMb, reservation: lease.reservation, reservationLabel: lease.reservationLabel, relay: false, ...extra });
  try {
    return await f(sb);
  } finally {
    await sb.destroy();
  }
}

// 1. What bootstrap relies on, per image (measured inside the task container).
if (sections.has("survey")) {
  summary.bootstrap_reliance = [];
  for (const t of tasks) {
    log(`survey ${t.name}`);
    const facts = await once(`survey:${t.name}`, () => withSandbox(t, {}, async (sb) => {
      const q = async (c: string) => (await sb.run({ command: c })).stdout.trim().split("\n")[0] ?? "";
      return {
        task: t.name,
        os: await q(". /etc/os-release; echo \"$PRETTY_NAME\""),
        libc: await q("ldd --version 2>&1 | head -1 | sed 's/.* //'"),
        arch_in_container: await q("uname -m"),
        node: await q("command -v node >/dev/null && node --version || echo absent"),
        npm_in_image: await q("command -v npm >/dev/null && npm --version 2>/dev/null || echo absent"),
        python3: await q("python3 -c 'import platform;print(platform.python_version())' 2>/dev/null || echo absent"),
        git: await q("git --version 2>/dev/null | sed 's/git version //' || echo absent"),
        curl: await q("command -v curl >/dev/null && echo present || echo absent"),
        setsid_w: await q("setsid -w true && echo ok || echo missing"),
        readlink_f: await q("readlink -f / >/dev/null && echo ok || echo missing"),
        uid: await q("id -u"),
        home_writable: await q("mkdir -p /tmp/mt5496-home/x && echo yes || echo no"),
        tmp_exec: await q("printf '#!/bin/sh\\necho ok\\n' > /tmp/mt5496-home/x/e && chmod +x /tmp/mt5496-home/x/e && /tmp/mt5496-home/x/e || echo noexec"),
        network: await q("python3 -c 'import socket;socket.create_connection((\"1.1.1.1\",443),3)' 2>&1 | tail -1 | cut -c1-60"),
        repo_is_git: await q("git rev-parse --is-inside-work-tree 2>/dev/null || echo no"),
        // Commands the task's own test runner calls, each started once: which of them the emulator cannot run.
        // Only command NAMES are recorded, never the script.
        runner_commands: await (async () => {
          const f = join(t.dir, "tests", "run_script.sh");
          if (!existsSync(f)) return [];
          const words = [...new Set(readFileSync(f, "utf8").split("\n").map((l) => l.trim().split(/\s+/)[0] ?? "").filter((w) => /^[a-z][a-z0-9_-]{1,30}$/.test(w)))];
          const res: { cmd: string; crashed_under_emulation: boolean }[] = [];
          for (const c of words) {
            const r = await sb.run({ command: `command -v ${c} >/dev/null 2>&1 || exit 77; timeout 30 ${c} --version 2>&1 | tail -3` });
            if (r.exitCode === 77) continue;
            res.push({ cmd: c, crashed_under_emulation: /qemu: uncaught target signal|Segmentation fault/.test(r.stdout + r.stderr) });
          }
          return res;
        })(),
      };
    }));
    summary.bootstrap_reliance.push(facts);
  }
}

// 2. Each staged variant's `--version` in each image, through the adapter's own recipe path (offline npm shim).
if (sections.has("variants")) {
  summary.variants = [];
  for (const t of tasks) {
    for (const v of Object.keys(VARIANT_HARNESS) as Variant[]) {
      const h = VARIANT_HARNESS[v];
      const r = recipe(h);
      const res = await once(`variant:${t.name}:${v}`, () => withSandbox(t, { [h]: variantDir(v) }, async (sb) => {
        const dir = `/tmp/mt5496-home/v-${h}`;
        await sb.writeTextFile({ path: `${dir}/package.json`, content: JSON.stringify({ dependencies: { [r.pkg]: r.version } }) });
        const s = performance.now();
        const inst = await sb.run({ command: "npm install --no-audit --no-fund", workingDirectory: dir });
        const ver = await sb.run({ command: `./node_modules/.bin/${h === "claude-code" ? "claude" : "codex"} --version`, workingDirectory: dir });
        return { install_rc: inst.exitCode, version_rc: ver.exitCode, version: ver.stdout.trim().slice(0, 60), error: ver.exitCode ? (ver.stderr || ver.stdout).trim().split("\n")[0]!.slice(0, 160) : undefined, ms: Math.round(performance.now() - s) };
      }));
      summary.variants.push({ task: t.name, variant: v, portable: PORTABLE[v], ...res });
      log(`variant ${v} on ${t.name}: rc=${res.version_rc}`);
    }
  }
}

// 3. Grading controls per task: the pipeline must pass the gold patch and fail an empty one.
if (sections.has("controls")) {
  summary.grading_controls = [];
  for (const t of tasks) {
    log(`controls ${t.name}`);
    const gold = await once(`gold:${t.name}`, () => grade(t, goldPatch(t), { inContainerDir: INCONTAINER, ...lease }));
    const empty = await once(`empty:${t.name}`, () => grade(t, "", { inContainerDir: INCONTAINER, ...lease }));
    summary.grading_controls.push({ task: t.name, gold, empty });
    // A gold patch that does not pass is acceptable ONLY with its blocker demonstrated (a runner command the
    // emulator cannot run); then this task's rewards are reported as not evaluable here, never as results.
    const crashed = (summary.bootstrap_reliance ?? []).find((f: any) => f.task === t.name)?.runner_commands?.filter((c: any) => c.crashed_under_emulation).map((c: any) => c.cmd) ?? [];
    const evaluable = gold.reward === 1;
    summary.grading_controls[summary.grading_controls.length - 1].evaluable_here = evaluable;
    if (!evaluable) summary.grading_controls[summary.grading_controls.length - 1].blocker = crashed.length ? `runner commands crash under qemu: ${crashed.join(", ")}` : "unexplained";
    expect(`${t.name}: gold patch grades 1, or its blocker is demonstrated`, evaluable || crashed.length > 0, { gold, crashed });
    expect(`${t.name}: empty patch grades 0 (no false pass)`, empty.reward === 0, empty);
  }
}

// 4. Trials: both providers, every task, climbing the variant ladder only on failure.
if (sections.has("trials")) {
  summary.trials = [];
  for (const t of tasks) {
    for (const pid of ["claude-code", "codex"] as ProviderId[]) {
      for (const v of LADDER[pid]) {
        log(`trial ${pid}/${v} on ${t.name}`);
        const r: any = await once(`trial:${t.name}:${pid}:${v}`, () => taskTrial(PROVIDERS[pid], v, t, lease, SECRET));
        summary.trials.push({ ...r, portable_variant: PORTABLE[v] });
        const tag = `${t.name} ${pid}/${v}`;
        expect(`${tag}: no verifier or solution in the agent container`, r.private_paths_present?.length === 0, r.private_paths_present);
        expect(`${tag}: credential never in the container`, !r.credential?.secret_in_requests_from_sandbox && !r.credential?.secret_in_sandbox_env && !r.credential?.secret_in_sandbox_files, r.credential);
        expect(`${tag}: container removed, no host clients left`, r.cleanup?.container_removed === true && r.cleanup?.host_exec_clients_left === 0, r.cleanup);
        expect(`${tag}: no direct egress`, /unreachable/i.test(r.containment?.external_direct_ip?.err ?? "") && r.containment?.external_direct_ip?.rc !== 0, r.containment);
        if (r.outcome === "completed") {
          expect(`${tag}: placeholder revoked after destroy`, r.credential?.placeholder_after_destroy_status === 401, r.credential);
          expect(`${tag}: native edit reached the patch`, r.patch_is_scripted_edit === true, r.patch_files);
          expect(`${tag}: scripted edit is not a solve (reward 0)`, r.grade?.reward === 0, r.grade);
          break;
        }
      }
      // Every task/provider pair must complete on some variant: a provider that fails on all of them fails the run.
      expect(`${t.name} ${pid}: completed on at least one variant`, summary.trials.some((x: any) => x.task === t.name && x.provider === pid && x.outcome === "completed"), summary.trials.filter((x: any) => x.task === t.name && x.provider === pid).map((x: any) => ({ variant: x.variant, outcome: x.outcome })));
    }
  }
}

// 5. Negative control: the adapters' bootstrap needs the registry; with the image's own npm and no network it fails.
if (sections.has("network-control")) {
  const t = tasks[0]!;
  const r = recipe("codex");
  summary.network_negative_control = await once(`network:${t.name}`, () => withSandbox(t, {}, async (sb) => {
    const dir = "/tmp/mt5496-home/net";
    await sb.writeTextFile({ path: `${dir}/package.json`, content: JSON.stringify({ dependencies: { [r.pkg]: r.version } }) });
    const res = await sb.run({ command: "timeout 120 npm install --no-audit --no-fund --fetch-retries=0", workingDirectory: dir });
    return { task: t.name, npm: "image's own", install_rc: res.exitCode, error: (res.stderr || res.stdout).trim().split("\n").find((l) => /ERR|ENOTFOUND|EAI_AGAIN|ECONN|network/i.test(l))?.slice(0, 160) };
  }, { offlineNpm: false, proxyEnv: false }));
  expect("registry bootstrap fails without network (negative control)", summary.network_negative_control.install_rc !== 0, summary.network_negative_control);
}

// 6. Authentication routing, on the development task only (host-side behaviour; the image does not change it).
if (sections.has("auth")) {
  summary.auth = [];
  const t = tasks[0]!;
  const chosen = (pid: ProviderId) => (summary.trials ?? []).find((x: any) => x.provider === pid && x.task === t.name && x.outcome === "completed")?.variant ?? LADDER[pid][LADDER[pid].length - 1];
  for (const pid of ["claude-code", "codex"] as ProviderId[]) {
    for (const c of AUTH_CASES) {
      log(`auth ${pid} ${c}`);
      const r = await once(`auth:${t.name}:${pid}:${c}`, () => authCase(pid, c, chosen(pid), t.dir));
      summary.auth.push(r);
      expect(`auth ${pid}/${c}: no synthetic credential in container env or files`, (r.synthetic_values_in_sandbox_env ?? []).filter((k: string) => k !== "access" && k !== "rotated").length === 0 && !r.synthetic_values_in_sandbox_files, r);
      expect(`auth ${pid}/${c}: no gateway contacted`, r.gateway_contacted === false, r);
      expect(`auth ${pid}/${c}: container removed`, r.container_removed === true, r);
      const vendor = VENDOR_HOST[pid];
      const none = (r.requests_reaching_upstream ?? []).length === 0;
      const errs = (r.errors ?? []).join("\n");
      if (c === "login-env-vendor-host") expect(`auth ${pid}/${c}: vendor host refused, no fallback request reached the upstream`, (r.egress_refused ?? []).includes(`${vendor}:443`) && none, r);
      if (c === "login-refresh-revoked") expect(`auth ${pid}/${c}: revoked refresh fails closed`, r.outcome !== "completed" && /refresh failed with status 400/.test(errs) && (r.token_endpoint_calls ?? []).length > 0 && none && (r.proxy_rules ?? []).length === 0, r);
      if (c.startsWith("login-") && (r.proxy_rules ?? []).length) {
        const rp = r.offline_rule_replay ?? [];
        expect(`auth ${pid}/${c}: replayed rule swaps only with the placeholder, only for its host`, rp.length > 0 && rp.every((x: any) => x.with_placeholder.swapped && !x.without_placeholder.swapped && !x.other_host.swapped), rp);
      }
      if (c === "login-env-base-url-override") expect(`auth ${pid}/${c}: login ignores the base-URL override (pinned to vendor host)`, none && (r.proxy_rules ?? []).length > 0 && (r.proxy_rules ?? []).every((x: any) => x.host === vendor) && (r.egress_refused ?? []).includes(`${vendor}:443`), r);
      if (c === "login-no-request-transformations") expect(`auth ${pid}/${c}: refused without proxy rules`, r.outcome !== "completed" && /AI_HarnessCapabilityUnsupportedError/.test(errs) && none && (r.proxy_rules ?? []).length === 0, r);
    }
  }
}

// 7. The same adapters over ONLY Harbor's exec contract: the smallest concrete refusal.
if (sections.has("harbor-exec")) {
  summary.harbor_exec_only = [];
  const t = tasks[0]!;
  for (const pid of ["claude-code", "codex"] as ProviderId[]) {
    const rec: any = await once(`harbor-exec:${t.name}:${pid}`, async () => {
      const p = PROVIDERS[pid];
      const v = (summary.trials ?? []).find((x: any) => x.provider === pid && x.task === t.name && x.outcome === "completed")?.variant ?? LADDER[pid][LADDER[pid].length - 1];
      const up = new Upstream();
      up.script = () => ({ text: "scripted" });
      const inner = await DockerTaskSandbox.create({ image: t.image, workdir: t.workdir, upstreamPort: up.port, stage: { [pid]: variantDir(v) }, inContainerDir: INCONTAINER, memoryMb: lease.memoryMb, reservation: lease.reservation, reservationLabel: lease.reservationLabel });
      up.getTransformations = () => inner.transformations;
      const sb = harborExecOnly(inner);
      const errors: string[] = [];
      let bootstrapped = false;
      try {
        const agent = new HarnessAgent({ harness: p.harness(), getSandboxSession: async () => sb, model: p.model, sandboxConfig: { workDir: "." }, auth: { mode: "direct", env: p.directEnv(up.url, SECRET) } } as any);
        const session = await agent.createSession({ sandboxId: sb.id });
        const r = await agent.stream({ session, prompt: "Probe.", abortSignal: AbortSignal.timeout(120_000) });
        for await (const part of r.fullStream as AsyncIterable<any>) if (part.type === "error") errors.push(String(part.error).slice(0, 240));
      } catch (e) {
        errors.push(String((e as Error).message).slice(0, 240));
      }
      bootstrapped = sb.executed.some((x) => x.startsWith("0 [--version] "));
      await inner.destroy();
      up.stop();
      return { provider: pid, variant: v, bootstrap_completed_over_exec: bootstrapped, refused_spawns: sb.refusals.length, commands_completed_over_exec: sb.executed.length, executed: sb.executed.map((x) => x.replace(/\/tmp\/mt5496-home/g, "$HOME").split(SECRET).join("<synthetic>")), first_refused_command: sb.refusals[0]?.replace(/\/tmp\/mt5496-home/g, "$HOME"), error: errors[0]?.split(SECRET).join("<synthetic>"), model_requests: up.seen.length, container_removed: !inner.exists() };
    });
    summary.harbor_exec_only.push(rec);
    expect(`harbor-exec ${pid}: bootstrap (install + --version) completed over exec before the refusal`, rec.bootstrap_completed_over_exec === true, rec);
    expect(`harbor-exec ${pid}: refused at the stdin spawn, never reached the model`, rec.refused_spawns > 0 && rec.model_requests === 0 && (rec.error ?? "").includes(REFUSAL), rec);
  }
}

// 8. Opt-in per-task onboarding workaround (never applied to the frozen sections above). Enabled only by
//    --compat-task <name substring> --compat-mount <host>:<container> [--compat-env K=V ...]. Everything it
//    needs is counted as onboarding cost for that task, separately from the generic adapter work.
const compatTask = flag("--compat-task")[0];
if (compatTask) {
  const t = tasks.find((x) => x.name.includes(compatTask));
  if (!t) throw new Error(`--compat-task ${compatTask} matches no --task`);
  const mounts = flag("--compat-mount").map((m) => {
    const [host, container] = m.split(":");
    if (!host || !container || !existsSync(host)) throw new Error(`bad --compat-mount ${m}`);
    return { host: resolve(host), container };
  });
  const env = Object.fromEntries(flag("--compat-env").map((kv) => [kv.slice(0, kv.indexOf("=")), kv.slice(kv.indexOf("=") + 1)]));
  const compat = { mounts, env };
  const sha = (f: string) => new Bun.CryptoHasher("sha256").update(readFileSync(f)).digest("hex").slice(0, 16);
  COMPAT_FP = sha256(JSON.stringify({ mounts: mounts.map((m) => [m.container, sha(m.host)]), env }));
  const rec: Record<string, any> = {
    task: t.name,
    cost: {
      read_only_mounts: mounts.map((m) => ({ file: m.host.split("/evals/")[1] ?? m.host.split("/").pop(), container: m.container, sha256_16: sha(m.host) })),
      env_entries: Object.keys(env),
      image_modifications: 0,
      task_or_benchmark_code_changes: 0,
    },
  };
  log(`onboarding compat for ${t.name}`);
  rec.runner_commands = await once(`compat-survey:${t.name}`, () => withSandbox(t, {}, async (sb) => {
    const f = join(t.dir, "tests", "run_script.sh");
    const words = existsSync(f) ? [...new Set(readFileSync(f, "utf8").split("\n").map((l) => l.trim().split(/\s+/)[0] ?? "").filter((w) => /^[a-z][a-z0-9_-]{1,30}$/.test(w)))] : [];
    const res: { cmd: string; crashed_under_emulation: boolean }[] = [];
    for (const c of words) {
      const r = await sb.run({ command: `command -v ${c} >/dev/null 2>&1 || exit 77; timeout 30 ${c} --version 2>&1 | tail -3` });
      if (r.exitCode !== 77) res.push({ cmd: c, crashed_under_emulation: /qemu: uncaught target signal|Segmentation fault/.test(r.stdout + r.stderr) });
    }
    return res;
  }, { compat }));
  rec.gold = await once(`compat-gold:${t.name}`, () => grade(t, goldPatch(t), { inContainerDir: INCONTAINER, ...lease, compat }));
  rec.empty = await once(`compat-empty:${t.name}`, () => grade(t, "", { inContainerDir: INCONTAINER, ...lease, compat }));
  rec.trials = [];
  for (const pid of ["claude-code", "codex"] as ProviderId[]) {
    const v = (summary.trials ?? []).find((x: any) => x.provider === pid && x.task === t.name && x.outcome === "completed")?.variant;
    if (!v) continue;
    const r: any = await once(`compat-trial:${t.name}:${pid}:${v}`, () => taskTrial(PROVIDERS[pid], v, t, lease, SECRET, compat));
    rec.trials.push({ provider: pid, variant: v, outcome: r.outcome, patch_is_scripted_edit: r.patch_is_scripted_edit, grade: r.grade });
    expect(`compat ${t.name} ${pid}: scripted edit is not a solve (reward 0)`, r.grade?.reward === 0, r.grade);
  }
  // Sum of the durations recorded when each item actually ran (checkpoint reuse does not reset it).
  rec.cost.wall_ms_survey_controls_and_regrades = [`compat-survey:${t.name}`, `compat-gold:${t.name}`, `compat-empty:${t.name}`, ...rec.trials.map((x: any) => `compat-trial:${t.name}:${x.provider}:${x.variant}`)].reduce((a, k) => a + msOf(k), 0);
  expect(`compat ${t.name}: wall time recorded from the runs that produced the results`, rec.cost.wall_ms_survey_controls_and_regrades > 0, rec.cost);
  summary.onboarding_workarounds = [rec];
  expect(`compat ${t.name}: runner commands no longer crash`, rec.runner_commands.every((c: any) => !c.crashed_under_emulation), rec.runner_commands);
  expect(`compat ${t.name}: gold grades 1`, rec.gold.reward === 1, rec.gold);
  expect(`compat ${t.name}: empty grades 0 (no false pass)`, rec.empty.reward === 0, rec.empty);
}

expect("no probe containers left", leftovers().length === 0, leftovers());
summary.reused_checkpoints = reused.length;
summary.rerun_after_fingerprint_change = rerun.length;
summary.assertions = { passed: assertions.filter((a) => a.ok).length, failed: assertions.filter((a) => !a.ok) };
// Sanitize: no host paths, no synthetic secret, no home directory.
const home = process.env.HOME ?? "~";
const json = JSON.stringify(summary, null, 2).split(home).join("~").split(SECRET).join("<synthetic>");
writeFileSync(outFile, `${json}\n`);
log(`assertions: ${summary.assertions.passed} passed, ${summary.assertions.failed.length} failed -> ${outFile}`);
process.exit(summary.assertions.failed.length ? 1 : 0);
