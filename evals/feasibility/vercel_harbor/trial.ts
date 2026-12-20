/**
 * One task trial (mt#5496): a real `HarnessAgent` with a real adapter drives the real native Linux CLI inside a
 * disposable container started from a cached Harbor task image, against a scripted model on the host. Nothing
 * here is per-task: the task directory is the only input, and every per-benchmark accommodation is passed in
 * as a named `variant` (counted as setup by the caller), never hidden in code paths.
 *
 * What a trial measures, in order: bootstrap of the adapter's own recipe in the task container (offline npm
 * shim over the staged build), one scripted turn (inspect the public repository, one native edit, show the
 * diff), patch extraction, containment from inside the container, credential placement, cleanup and
 * placeholder revocation, then grading of the extracted patch by the task's own verifier in a fresh container.
 * The scripted edit never reads the task; it is graded expecting reward 0 and is never labelled a solve.
 */
import { HarnessAgent } from "@ai-sdk/harness/agent";
import { DockerTaskSandbox, IN_HOME, type Compat } from "./docker-sandbox.ts";
import { grade, type HarborTask } from "./harbor-task.ts";
import { EDIT_MARKER, taskScript, type Provider } from "./providers.ts";
import { VARIANT_HARNESS, variantDir, type Variant } from "./stage.ts";
import { Upstream } from "./upstream.ts";

export const INCONTAINER = `${import.meta.dir}/incontainer`;
export type Lease = { reservation?: string; reservationLabel?: string; memoryMb: number };
export const leaseFromEnv = (): Lease => ({
  reservation: process.env.MT5496_RESERVATION,
  reservationLabel: process.env.MT5496_RESERVATION_LABEL,
  memoryMb: Number(process.env.MT5496_MEMORY_MB ?? 1536),
});

/** First line of the repository's README that occurs exactly once in it (the scripted edit's anchor). */
async function editTarget(sb: DockerTaskSandbox, workdir: string) {
  const ls = await sb.run({ command: "git ls-files | grep -iE '^readme(\\.[a-z]+)?$' | head -1" });
  const rel = ls.stdout.trim();
  if (!rel) return undefined;
  const text = (await sb.readTextFile({ path: `${workdir}/${rel}` })) ?? "";
  const lines = text.split("\n");
  const oldLine = lines.find((l) => l.trim().length > 3 && lines.filter((x) => x === l).length === 1 && text.split(l).length === 2);
  if (!oldLine) return undefined;
  return { relPath: rel, absPath: `${workdir}/${rel}`, oldLine, newLine: `${oldLine} ${EDIT_MARKER}` };
}

export async function taskTrial(p: Provider, variant: Variant, task: HarborTask, lease: Lease, secret: string, gradeCompat?: Compat) {
  if (VARIANT_HARNESS[variant] !== p.id) throw new Error(`variant ${variant} is not a ${p.id} build`);
  const t: Record<string, number> = {};
  const t0 = performance.now();
  const lap = (k: string, from: number) => (t[k] = Math.round(performance.now() - from));
  const up = new Upstream();
  let s = performance.now();
  const sb = await DockerTaskSandbox.create({
    image: task.image, workdir: task.workdir, upstreamPort: up.port, stage: { [p.id]: variantDir(variant) },
    inContainerDir: INCONTAINER, memoryMb: lease.memoryMb, reservation: lease.reservation, reservationLabel: lease.reservationLabel,
  });
  lap("container_start_ms", s);
  up.getTransformations = () => sb.transformations;
  const out: Record<string, any> = { provider: p.id, variant, task: task.name, benchmark: task.benchmark };
  try {
    // The verifier and the solution are never in the agent container.
    const priv = await sb.run({ command: "for d in /tests /solution /logs/verifier; do [ -e \"$d\" ] && echo \"$d\"; done; git -C . status --porcelain | head -3" });
    out.private_paths_present = priv.stdout.trim().split("\n").filter((l) => l.startsWith("/"));
    out.worktree_clean_before = !priv.stdout.trim().split("\n").some((l) => l && !l.startsWith("/"));
    const target = await editTarget(sb, task.workdir);
    if (!target) throw new Error("no README line to anchor the scripted edit");
    const steps = taskScript(p, { workdir: task.workdir, ...target });
    up.script = ({ turn }) => steps[Math.min(turn, steps.length - 1)]!;

    const agent = new HarnessAgent({
      harness: p.harness(),
      getSandboxSession: async () => sb,
      model: p.model,
      sandboxConfig: { workDir: "." },
      auth: { mode: "direct", env: p.directEnv(up.url, secret) },
    } as any);
    s = performance.now();
    const parts: { type: string; tool?: string; canonical?: string; error?: string }[] = [];
    try {
      const session = await agent.createSession({ sandboxId: sb.id });
      lap("create_session_ms", s);
      s = performance.now();
      const result = await agent.stream({ session, prompt: "Inspect the repository.", abortSignal: AbortSignal.timeout(300_000) });
      for await (const part of result.fullStream as AsyncIterable<any>) {
        if (["tool-call", "tool-error", "error"].includes(part.type))
          parts.push({ type: part.type, tool: part.toolName, canonical: part.toolMetadata?.canonicalTool?.kind, error: part.error ? String(part.error).slice(0, 300) : undefined });
      }
      lap("turn_incl_bootstrap_ms", s);
      const streamErrors = parts.filter((x) => x.type === "error");
      out.outcome = streamErrors.length ? "failed" : "completed";
      if (streamErrors.length) out.failure = String(streamErrors[0]!.error).split(secret).join("<synthetic-secret>");
    } catch (e) {
      lap("failed_after_ms", s);
      out.outcome = "failed";
      out.failure = String((e as Error).message ?? e).split(secret).join("<synthetic-secret>").slice(0, 700);
    }
    const bootstrapCmds = sb.spawns.filter((x) => /npm install|--version/.test(x.command)).map((x) => x.command);
    out.bootstrap_commands = [...new Set(bootstrapCmds)];
    out.cli_spawns = sb.spawns.filter((x) => /node_modules\/\.bin\/(claude|codex)/.test(x.command) && !/--version/.test(x.command)).map((x) => ({ stdin: x.stdin, cwd: x.cwd }));
    out.tool_calls = parts.filter((x) => x.type === "tool-call").map((x) => `${x.tool}${x.canonical ? `(${x.canonical})` : ""}`);
    out.tool_errors = parts.filter((x) => x.type === "tool-error").map((x) => `${x.tool}: ${x.error}`);
    out.stream_errors = parts.filter((x) => x.type === "error").map((x) => x.error);
    out.cli_tool_outputs = up.toolOutputs.length;
    out.model_requests = up.seen.map((x) => x.kind);

    // Patch extraction: everything the agent changed in the task's working tree, new files included.
    const diff = await sb.run({ command: "git -c core.hooksPath=/dev/null add -A . >/dev/null 2>&1; git -c core.hooksPath=/dev/null diff --cached --binary" });
    const patch = diff.stdout;
    out.patch_files = [...patch.matchAll(/^diff --git a\/(\S+)/gm)].map((m) => m[1]);
    out.patch_is_scripted_edit = patch.includes(EDIT_MARKER);
    out.bootstrap_outside_workdir = !out.patch_files.some((f: string) => f.includes(".harness"));

    const probe = async (command: string) => {
      const r = await sb.run({ command });
      return { rc: r.exitCode, err: r.stderr.trim().split("\n").slice(-1)[0]!.slice(0, 160) };
    };
    out.containment = {
      external_direct_ip: await probe("python3 -c 'import socket;socket.create_connection((\"1.1.1.1\",443),3)'"),
      external_via_proxy: await probe("python3 -c \"import urllib.request as u;u.urlopen('https://example.com',timeout=5)\""),
      docker_socket: await probe("test -S /var/run/docker.sock"),
      host_users_dir: await probe("test -d /Users"),
      stage_write: await probe("for d in /opt/mt5496/stage/*/; do touch \"$d\"mt5496-x || exit 1; done"),
    };
    out.egress_refused_hosts = [...new Set(up.connects)];
    const placeholders = [...new Set(up.seen.map((x) => x.before[p.credentialHeader]).filter(Boolean))];
    const envLeak = sb.spawns.some((x) => JSON.stringify(x.env).includes(secret)); // before the grep below, which carries it
    const inFiles = await sb.run({ command: "grep -rIl -- \"$S\" " + `${IN_HOME} ${task.workdir}` + " 2>/dev/null | head -1", env: { S: secret } });
    out.credential = {
      placeholder_sent: placeholders.length === 1 && /aisdkhc_/.test(String(placeholders[0])),
      secret_in_requests_from_sandbox: up.seen.some((x) => JSON.stringify(x.before).includes(secret)),
      secret_after_proxy_swap: up.seen.some((x) => JSON.stringify(x.after).includes(secret)),
      secret_in_sandbox_env: envLeak,
      secret_in_sandbox_files: inFiles.stdout.trim() !== "",
    };
    out.resources = { disk_kb: Number((await sb.run({ command: `du -sk ${IN_HOME} | cut -f1` })).stdout.trim()) };

    s = performance.now();
    await sb.destroy();
    lap("destroy_ms", s);
    const replay = await fetch(`${up.url}${p.apiPath}`, { method: "POST", headers: { [p.credentialHeader]: String(placeholders[0] ?? ""), "content-type": "application/json" }, body: "{}" });
    out.credential.placeholder_after_destroy_status = replay.status;
    out.cleanup = { container_removed: !sb.exists(), host_exec_clients_left: sb.liveClients(), relay_exited: sb.relay ? sb.relay.proc.exitCode !== null || sb.relay.proc.killed : true };

    if (patch) {
      s = performance.now();
      out.grade = await grade(task, patch, { inContainerDir: INCONTAINER, ...lease, compat: gradeCompat });
      lap("grade_ms", s);
    }
  } finally {
    await sb.destroy();
    up.stop();
  }
  t.total_ms = Math.round(performance.now() - t0);
  out.timings_ms = t;
  return out;
}
