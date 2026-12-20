/**
 * A `HarnessV2NetworkSandboxSession` over a disposable container started from a cached Harbor task image
 * (mt#5496). Everything the adapters run (their bootstrap, the native CLI, its tools) runs INSIDE the task
 * container through `docker exec`; every file operation runs inside it too, so the host never follows a
 * path the sandbox controls (the race mt#5486's directory sandbox documented does not arise).
 *
 * Container: `--pull never` (cached images only), `--network none`, all capabilities dropped,
 * `no-new-privileges`, memory- and pid-limited, labelled with the probe's capacity reservation, removed on
 * destroy. Read-only mounts and nothing else: the chosen host-staged Linux CLI variant per harness under
 * /opt/mt5496/stage and this probe's `incontainer/` (offline npm shim + relay) at /opt/mt5496/bin. No Docker socket, no host port,
 * no host home.
 *
 * Network: the container has none. One `docker exec -i` runs `incontainer/relay.py`, which listens on the
 * container's own loopback at the SAME port number as the host's `Upstream` and carries each connection
 * over its stdio to that host process (relay.ts). The CLI therefore reaches the scripted model and nothing
 * else; HTTP(S)_PROXY points at the same port so any outside host is recorded and refused there.
 *
 * Environment: built from nothing. Values reach `docker exec` through the docker CLI's own environment
 * (`-e NAME`, no value on the command line), so no variable value appears in host argv.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HarnessV2NetworkPolicy, HarnessV2NetworkSandboxSession, HarnessV2RequestTransformation } from "@ai-sdk/harness";
import { Relay } from "./relay.ts";

export const PROBE_LABEL = "minsky.probe=mt5496-vercel-harbor";
export const IN_STAGE = "/opt/mt5496/stage";
export const IN_BIN = "/opt/mt5496/bin";
export const IN_HOME = "/tmp/mt5496-home";
export const IN_PIDS = "/tmp/mt5496-pids";

export type SpawnRecord = { command: string; cwd: string; envKeys: string[]; env: Record<string, string>; stdin: boolean };

/** How the docker CLI is reached: its config dir and endpoint, resolved once from the operator's context. */
let dockerEnvCache: Record<string, string> | undefined;
export function dockerCliEnv(): Record<string, string> {
  if (dockerEnvCache) return dockerEnvCache;
  // A child run with a disposable HOME (auth cases) is handed the operator's docker endpoint explicitly.
  if (process.env.MT5496_DOCKER_HOST && process.env.MT5496_DOCKER_CONFIG) {
    dockerEnvCache = { DOCKER_CONFIG: process.env.MT5496_DOCKER_CONFIG, DOCKER_HOST: process.env.MT5496_DOCKER_HOST };
    return dockerEnvCache;
  }
  const home = process.env.HOME ?? "/";
  const p = Bun.spawnSync(["docker", "context", "inspect", "--format", "{{.Endpoints.docker.Host}}"], { stderr: "pipe" });
  const host = p.stdout.toString().trim();
  if (p.exitCode !== 0 || !host) throw new Error(`docker context inspect failed: ${p.stderr.toString().slice(0, 300)}`);
  dockerEnvCache = { DOCKER_CONFIG: join(home, ".docker"), DOCKER_HOST: host };
  return dockerEnvCache;
}
const DOCKER = Bun.which("docker") ?? "/usr/local/bin/docker";

/** Run the docker CLI to completion. */
export function docker(args: string[], o: { input?: Uint8Array | string; timeoutMs?: number; check?: boolean } = {}) {
  const input = o.input == null ? undefined : typeof o.input === "string" ? new TextEncoder().encode(o.input) : o.input;
  const p = Bun.spawnSync([DOCKER, ...args], {
    env: { PATH: "/usr/bin:/bin:/usr/local/bin", ...dockerCliEnv() },
    stdin: (input ?? "ignore") as "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: o.timeoutMs ?? 120_000,
  });
  const r = { rc: p.exitCode ?? -1, stdout: p.stdout, stderr: p.stderr.toString() };
  if (o.check !== false && r.rc !== 0) throw new Error(`docker ${args[0]} failed (${r.rc}): ${r.stderr.slice(0, 400)}`);
  return r;
}

export type DockerSandboxOptions = {
  image: string;
  /** The task's working directory inside the image (Harbor tasks here: /app). */
  workdir: string;
  /** Host port of the Upstream; the relay listens on the same number inside the container. */
  upstreamPort: number;
  /** Host directories of the staged CLI variants, mounted read-only at IN_STAGE/<harnessId>. */
  stage: Record<string, string>;
  inContainerDir: string;
  memoryMb: number;
  reservation?: string;
  reservationLabel?: string;
  /** False: no relay at all (grading containers, bootstrap-needs-network control). */
  relay?: boolean;
  proxyEnv?: boolean;
  /** False: do not put the offline npm shim on PATH (the image's own npm, if any, then runs). */
  offlineNpm?: boolean;
  name?: string;
  /** Per-task onboarding workaround (counted as setup by the caller): extra read-only mounts and env. */
  compat?: Compat;
};
export type Compat = { mounts: { host: string; container: string }[]; env: Record<string, string> };

export class DockerTaskSandbox implements HarnessV2NetworkSandboxSession {
  readonly id: string;
  readonly name: string;
  readonly defaultWorkingDirectory: string;
  readonly spawns: SpawnRecord[] = [];
  readonly ports: number[] = [];
  readonly fileOps: { op: string; path: string }[] = [];
  transformations: HarnessV2RequestTransformation[] = [];
  extraEnv: Record<string, string> = {};
  networkPolicies: HarnessV2NetworkPolicy[] = [];
  relay?: Relay;
  readonly startedMs: number;
  private seq = 0;
  private readonly live = new Map<number, Bun.Subprocess>();
  private destroyed = false;

  private constructor(readonly o: DockerSandboxOptions, name: string) {
    this.name = name;
    this.id = name;
    this.defaultWorkingDirectory = o.workdir;
    this.startedMs = Date.now();
  }

  static async create(o: DockerSandboxOptions): Promise<DockerTaskSandbox> {
    const name = o.name ?? `mt5496-${crypto.randomUUID().slice(0, 10)}`;
    const labels = ["--label", PROBE_LABEL];
    if (o.reservation) labels.push("--label", `${o.reservationLabel ?? "minsky.reservation"}=${o.reservation}`);
    docker([
      "run", "-d", "--pull", "never", "--name", name, "--network", "none",
      "--memory", `${o.memoryMb}m`, "--pids-limit", "1024", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
      ...Object.entries(o.stage).flatMap(([h, dir]) => ["--mount", `type=bind,source=${dir},target=${IN_STAGE}/${h},readonly`]),
      "--mount", `type=bind,source=${o.inContainerDir},target=${IN_BIN},readonly`,
      ...(o.compat?.mounts ?? []).flatMap((m) => ["--mount", `type=bind,source=${m.host},target=${m.container},readonly`]),
      ...labels, "--workdir", o.workdir, "--entrypoint", "sleep", o.image, "infinity",
    ], { timeoutMs: 180_000 });
    const sb = new DockerTaskSandbox(o, name);
    if (o.compat) sb.extraEnv = { ...o.compat.env };
    try {
      const mk = docker(["exec", name, "mkdir", "-p", IN_HOME, IN_PIDS, `${IN_HOME}/tmp`], { check: false });
      if (mk.rc !== 0) throw new Error(`mkdir in container: ${mk.stderr}`);
      if (o.relay !== false) {
        sb.relay = new Relay([DOCKER, "exec", "-i", name, "python3", "-u", `${IN_BIN}/relay.py`, String(o.upstreamPort)], o.upstreamPort, dockerCliEnv());
        await sb.relay.ready(30_000);
      }
    } catch (e) {
      docker(["rm", "-f", name], { check: false });
      throw e;
    }
    return sb;
  }

  get description(): string {
    return `Linux task container from a cached Harbor image. Working directory: ${this.defaultWorkingDirectory}. No network.`;
  }

  env(extra?: Record<string, string>): Record<string, string> {
    const proxy = `http://127.0.0.1:${this.o.upstreamPort}`;
    return {
      PATH: [...(this.o.offlineNpm === false ? [] : [IN_BIN]), "/usr/local/sbin", "/usr/local/bin", "/usr/sbin", "/usr/bin", "/sbin", "/bin"].join(":"),
      HOME: IN_HOME,
      TMPDIR: `${IN_HOME}/tmp`,
      LANG: "C.UTF-8",
      GIT_CONFIG_NOSYSTEM: "1",
      ...(this.o.proxyEnv === false
        ? {}
        : { HTTPS_PROXY: proxy, HTTP_PROXY: proxy, https_proxy: proxy, http_proxy: proxy, NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost" }),
      ...this.extraEnv,
      ...(extra ?? {}),
    };
  }

  /**
   * `docker exec` argv plus the docker CLI environment carrying the values. The command runs under `setsid -w`
   * as its own session/process group (`-w`: without it, setsid forks when already a group leader and returns 0
   * at once, which made every command look successful and the adapter skip its bootstrap), whose id is written to IN_PIDS so `kill` and `destroy` reach every
   * process it started (Codex's app-server outlives its shell otherwise).
   */
  private execArgv(command: string, cwd: string, env: Record<string, string>, stdin: boolean, id: number) {
    const names = Object.keys(env);
    for (const n of names) if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(n)) throw new Error(`bad env name ${n}`);
    const wrapper = `echo $$ > ${IN_PIDS}/${id}; exec sh -c "$MT5496_CMD"`;
    const argv = [DOCKER, "exec", ...(stdin ? ["-i"] : []), "-w", cwd, ...names.flatMap((n) => ["-e", n]), "-e", "MT5496_CMD", this.name, "setsid", "-w", "sh", "-c", wrapper];
    // `-e NAME` takes the value from the docker CLI's environment: put the sandbox values there, under the
    // two variables the CLI itself needs (which the sandbox env never sets).
    const cliEnv = { ...env, MT5496_CMD: command, ...dockerCliEnv() };
    return { argv, cliEnv };
  }

  readonly spawn = (async (options: { command: string; workingDirectory?: string; env?: Record<string, string>; stdin?: boolean; abortSignal?: AbortSignal }) => {
    if (this.destroyed) throw new Error("sandbox destroyed");
    const cwd = options.workingDirectory ?? this.defaultWorkingDirectory;
    const env = this.env(options.env);
    for (const k of Object.keys(env)) if (k === "DOCKER_CONFIG" || k === "DOCKER_HOST") throw new Error(`reserved env ${k}`);
    const id = ++this.seq;
    this.spawns.push({ command: options.command, cwd, envKeys: Object.keys(env).sort(), env, stdin: !!options.stdin });
    const { argv, cliEnv } = this.execArgv(options.command, cwd, env, !!options.stdin, id);
    const proc = Bun.spawn(argv, { env: cliEnv, stdin: options.stdin ? "pipe" : "ignore", stdout: "pipe", stderr: "pipe" });
    this.live.set(id, proc);
    proc.exited.then(() => this.live.delete(id));
    const kill = async () => {
      this.killGroup(id);
      proc.kill("SIGKILL");
      await proc.exited;
    };
    options.abortSignal?.addEventListener("abort", () => void kill(), { once: true });
    const base = {
      pid: proc.pid,
      stdout: proc.stdout as ReadableStream<Uint8Array>,
      stderr: proc.stderr as ReadableStream<Uint8Array>,
      wait: async () => ({ exitCode: await proc.exited }),
      kill,
    };
    if (!options.stdin) return base;
    const sink = proc.stdin as unknown as { write(c: Uint8Array): unknown; end(): unknown; flush?(): unknown };
    const stdin = new WritableStream<Uint8Array>({
      write(chunk) {
        sink.write(chunk);
        sink.flush?.();
      },
      close() {
        sink.end();
      },
      abort() {
        sink.end();
      },
    });
    return { ...base, stdin };
  }) as HarnessV2NetworkSandboxSession["spawn"];

  /** SIGKILL the process group of spawn ID inside the container (a group that already exited is fine). */
  killGroup(id: number): void {
    docker(["exec", this.name, "sh", "-c", `p=$(cat ${IN_PIDS}/${id} 2>/dev/null) && kill -KILL -- -$p 2>/dev/null; true`], { check: false, timeoutMs: 20_000 });
  }

  readonly run = async (options: { command: string; workingDirectory?: string; env?: Record<string, string>; maxOutputLength?: number; abortSignal?: AbortSignal }) => {
    const p = await this.spawn({ ...options, stdin: false });
    const [stdout, stderr, { exitCode }] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.wait()]);
    const cap = options.maxOutputLength;
    return cap == null
      ? { exitCode, stdout, stderr }
      : { exitCode, stdout: stdout.slice(0, cap), stderr: stderr.slice(0, cap), stdoutLength: stdout.length, stderrLength: stderr.length };
  };

  private abs(path: string): string {
    return path.startsWith("/") ? path : `${this.defaultWorkingDirectory}/${path}`;
  }

  /** A file operation executed inside the container as a shell snippet with the path as $1. */
  private fileExec(script: string, path: string, input?: Uint8Array) {
    return docker(["exec", ...(input ? ["-i"] : []), this.name, "sh", "-c", script, "sh", this.abs(path)], { input, check: false, timeoutMs: 60_000 });
  }

  readonly readBinaryFile = async ({ path }: { path: string }) => {
    this.fileOps.push({ op: "read", path: this.abs(path) });
    const r = this.fileExec('[ -f "$1" ] || exit 44; cat -- "$1"', path);
    if (r.rc === 44) return null;
    if (r.rc !== 0) throw new Error(`readFile ${path}: ${r.stderr}`);
    return new Uint8Array(r.stdout);
  };
  readonly readFile = async ({ path }: { path: string }) => {
    const b = await this.readBinaryFile({ path });
    return b == null ? null : new Response(b).body!;
  };
  readonly readTextFile = async ({ path, startLine, endLine }: { path: string; startLine?: number; endLine?: number }) => {
    const b = await this.readBinaryFile({ path });
    if (b == null) return null;
    const text = new TextDecoder().decode(b);
    if (startLine == null && endLine == null) return text;
    return text.split("\n").slice((startLine ?? 1) - 1, endLine ?? undefined).join("\n");
  };
  readonly writeBinaryFile = async ({ path, content }: { path: string; content: Uint8Array }) => {
    this.fileOps.push({ op: "write", path: this.abs(path) });
    const r = this.fileExec('mkdir -p "$(dirname "$1")" && cat > "$1"', path, content);
    if (r.rc !== 0) throw new Error(`writeFile ${path}: ${r.stderr}`);
  };
  readonly writeTextFile = async ({ path, content }: { path: string; content: string }) =>
    this.writeBinaryFile({ path, content: new TextEncoder().encode(content) });
  readonly writeFile = async ({ path, content }: { path: string; content: ReadableStream<Uint8Array> }) =>
    this.writeBinaryFile({ path, content: new Uint8Array(await new Response(content).arrayBuffer()) });
  readonly stat = async ({ path }: { path: string }) => {
    const r = this.fileExec('[ -e "$1" ] || exit 44; stat -c "%F|%s" -- "$1"', path);
    if (r.rc === 44) return null;
    if (r.rc !== 0) throw new Error(`stat ${path}: ${r.stderr}`);
    const [kind, size] = r.stdout.toString().trim().split("|");
    const type = kind === "regular file" || kind === "regular empty file" ? ("file" as const) : kind === "directory" ? ("directory" as const) : ("other" as const);
    return { type, size: Number(size) };
  };
  readonly listDirectory = async ({ path }: { path: string }) => {
    const r = this.fileExec('[ -d "$1" ] || exit 44; find "$1" -mindepth 1 -maxdepth 1 -printf "%y %f\\n"', path);
    if (r.rc === 44) return null;
    if (r.rc !== 0) throw new Error(`listDirectory ${path}: ${r.stderr}`);
    const kinds: Record<string, "file" | "directory" | "symlink"> = { f: "file", d: "directory", l: "symlink" };
    return r.stdout
      .toString()
      .split("\n")
      .filter(Boolean)
      .map((l) => ({ name: l.slice(2), type: kinds[l[0]!] ?? ("other" as const) }));
  };
  readonly deleteFile = async ({ path }: { path: string }) => this.fileExec('rm -f -- "$1"', path).rc === 0;

  readonly getPortEndpoint = async () => {
    throw new Error("Task container publishes no ports");
  };
  readonly getPortUrl = async () => {
    throw new Error("Task container publishes no ports");
  };
  readonly setNetworkPolicy = async (policy: HarnessV2NetworkPolicy) => {
    this.networkPolicies.push(policy);
  };
  readonly setRequestTransformations = async (t: ReadonlyArray<HarnessV2RequestTransformation>) => {
    this.transformations = [...t];
  };
  readonly addRequestTransformations = async (t: ReadonlyArray<HarnessV2RequestTransformation>) => {
    this.transformations.push(...t);
  };
  readonly stop = async () => {
    for (const id of [...this.live.keys()]) this.killGroup(id);
    for (const p of this.live.values()) p.kill("SIGKILL");
  };
  readonly destroy = async () => {
    if (this.destroyed) return;
    this.destroyed = true;
    // Revoke first: a destroyed sandbox's placeholder must no longer be swapped for a credential.
    this.transformations = [];
    await this.stop();
    this.relay?.close();
    docker(["rm", "-f", this.name], { check: false, timeoutMs: 120_000 });
  };
  readonly restricted = () => {
    const { run, spawn, readFile, readBinaryFile, readTextFile, writeFile, writeBinaryFile, writeTextFile, stat, listDirectory, deleteFile, description } = this;
    return { run, spawn, readFile, readBinaryFile, readTextFile, writeFile, writeBinaryFile, writeTextFile, stat, listDirectory, deleteFile, description };
  };

  /** Whether the container still exists (cleanup evidence). */
  exists(): boolean {
    return docker(["ps", "-aq", "--filter", `name=^${this.name}$`], { check: false }).stdout.toString().trim() !== "";
  }
  /** Host-side `docker exec` client processes this sandbox started that have not exited. */
  liveClients(): number {
    return this.live.size;
  }
}

/** Containers this probe started that still exist (expected empty after every section). */
export function leftovers(): string[] {
  return docker(["ps", "-aq", "--filter", `label=${PROBE_LABEL}`], { check: false }).stdout.toString().split(/\s+/).filter(Boolean);
}

/** A private host scratch directory (patches, task metadata), removed by the caller. */
export function hostScratch(prefix: string): { dir: string; remove: () => void } {
  const dir = mkdtempSync(join(tmpdir(), `mt5496-${prefix}-`));
  return { dir, remove: () => rmSync(dir, { recursive: true, force: true }) };
}
