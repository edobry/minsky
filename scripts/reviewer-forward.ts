#!/usr/bin/env bun
/**
 * Opt-in local loopback bridge: GitHub webhook (HTTP) -> Reviewer pod in a cluster (mt#5578).
 *
 * Usage:
 *   KUBECONFIG=/abs/path/kubeconfig bun scripts/reviewer-forward.ts <profile> <namespace> <port>
 *
 * Listens on 127.0.0.1:<port> (exclusive; an existing listener is a hard failure, never adopted).
 * Serves GET /health (bridge liveness), GET /ready (200 only while routed), and exactly
 * POST /webhook. Everything else is 404/405. A webhook is forwarded only while the bridge holds a
 * verified route: a single Ready, non-terminating pod labelled app=reviewer, pinned by name+UID,
 * reached through a `kubectl port-forward` child bound to a private ephemeral 127.0.0.1 port whose
 * /health and /ready both answered 200 with service=minsky-reviewer. Otherwise 503.
 *
 * A webhook is forwarded exactly once: no retry, no redirect following, no replay. The raw body is
 * forwarded byte-for-byte (the signature covers it) with only the allowlisted headers.
 *
 * Logging records state transitions only; request bodies, headers and credentials are never logged.
 */
import { mkdirSync, chmodSync } from "fs";
import { dirname, join } from "path";

const BIND_HOST = "127.0.0.1";
const REVIEWER_POD_PORT = 3000;
const REVIEWER_SERVICE = "minsky-reviewer";
const POD_SELECTOR = "app=reviewer";
const WEBHOOK_PATH = "/webhook";
const MAX_BODY_BYTES = 25 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const MAX_IN_FLIGHT = 8;
const FORWARD_TIMEOUT_MS = 30_000;
const PROBE_TIMEOUT_MS = 3_000;
const KUBECTL_TIMEOUT_MS = 10_000;
const FORWARD_LINE_TIMEOUT_MS = 10_000;
const STOP_GRACE_MS = 3_000;
const POLL_INTERVAL_MS = 2_000;
const MIN_PORT = 1024;
const MAX_PORT = 65_535;
/** Answers after which the pod may still have received the webhook. */
export const UNCERTAIN_ANSWERS = {
  failed: "upstream unavailable",
  redirected: "upstream redirect",
  cut: "incomplete response",
} as const;
const FORWARD_HEADERS = [
  "x-hub-signature-256",
  "x-github-event",
  "x-github-delivery",
  "content-type",
] as const;
// A DNS label with the word "minsky" in it, so a typo cannot select somebody else's cluster.
const MINSKY_NAME_PATTERN = /^(?=.{1,63}$)([a-z0-9]+-+)*minsky(-+[a-z0-9]+)*$/;
const POD_NAME_PATTERN = /^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/;
const FORWARD_LINE_PATTERN = /Forwarding from 127\.0\.0\.1:(\d+) -> 3000/;

export interface ForwardConfig {
  kubeconfig: string;
  profile: string;
  namespace: string;
  port: number;
  cacheDir: string;
}

export interface KubectlResult {
  code: number;
  stdout: string;
}

export interface PortForwardChild {
  waitForLine(pattern: RegExp, timeoutMs: number): Promise<RegExpMatchArray | null>;
  hasExited(): boolean;
  kill(signal: "SIGTERM" | "SIGKILL"): void;
  exited: Promise<number>;
}

export interface BridgeDeps {
  runKubectl(args: string[], timeoutMs: number, signal: AbortSignal): Promise<KubectlResult>;
  spawnPortForward(args: string[]): PortForwardChild;
  fetch(url: string, init?: RequestInit): Promise<Response>;
  sleep(ms: number): Promise<void>;
  log(line: string): void;
}

export function parseForwardArgs(
  argv: string[],
  env: Record<string, string | undefined>
): ForwardConfig {
  if (argv.length !== 3 || argv.some((a) => a.startsWith("-"))) {
    throw new Error("usage: KUBECONFIG=/abs/path reviewer-forward <profile> <namespace> <port>");
  }
  const [profile, namespace, portText] = argv as [string, string, string];
  const kubeconfig = env.KUBECONFIG;
  if (!kubeconfig || !kubeconfig.startsWith("/") || kubeconfig.includes(":")) {
    throw new Error("KUBECONFIG must be set to exactly one absolute path");
  }
  if (kubeconfig.split("/").includes("..")) throw new Error("KUBECONFIG must not contain '..'");
  for (const [name, value] of Object.entries({ profile, namespace })) {
    if (!MINSKY_NAME_PATTERN.test(value))
      throw new Error(`${name} must be a DNS label that contains the word minsky`);
  }
  const port = /^\d+$/.test(portText) ? Number(portText) : NaN;
  if (!Number.isInteger(port) || port < MIN_PORT || port > MAX_PORT) {
    throw new Error(`port must be an integer in ${MIN_PORT}..${MAX_PORT}`);
  }
  const cacheDir = join(dirname(kubeconfig), ".reviewer-forward-cache");
  return { kubeconfig, profile, namespace, port, cacheDir };
}

interface PodRef {
  name: string;
  uid: string;
}

interface Route {
  port: number;
}

function parseReadyPods(stdout: string): PodRef[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    // intentional-swallow: unparseable kubectl output is treated as "pod set unknown"
    return null;
  }
  const items = (parsed as { items?: unknown }).items;
  if (!Array.isArray(items)) return null;
  const ready: PodRef[] = [];
  for (const item of items) {
    const meta = item?.metadata;
    const status = item?.status;
    const conditions: unknown[] = Array.isArray(status?.conditions) ? status.conditions : [];
    const isReady = conditions.some(
      (c) =>
        (c as { type?: string; status?: string }).type === "Ready" &&
        (c as { status?: string }).status === "True"
    );
    if (
      typeof meta?.name === "string" &&
      typeof meta?.uid === "string" &&
      POD_NAME_PATTERN.test(meta.name) &&
      !meta.deletionTimestamp &&
      status?.phase === "Running" &&
      isReady
    ) {
      ready.push({ name: meta.name, uid: meta.uid });
    }
  }
  return ready;
}

export class ForwardBridge {
  private pin: PodRef | null = null;
  private child: PortForwardChild | null = null;
  private route: Route | null = null;
  private stopped = false;
  private readonly lifetime = new AbortController();
  private inFlight = 0;
  private readonly baseArgs: string[];

  constructor(
    private readonly config: ForwardConfig,
    private readonly deps: BridgeDeps
  ) {
    this.baseArgs = [
      "--kubeconfig",
      config.kubeconfig,
      "--context",
      config.profile,
      "--namespace",
      config.namespace,
      "--cache-dir",
      config.cacheDir,
    ];
  }

  async handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (url.search !== "" || ![WEBHOOK_PATH, "/health", "/ready"].includes(url.pathname)) {
      return text(404, "not found");
    }
    if (url.pathname === WEBHOOK_PATH) {
      return req.method === "POST" ? this.forward(req) : text(405, "method not allowed");
    }
    if (req.method !== "GET") return text(405, "method not allowed");
    if (url.pathname === "/health") return text(200, "ok");
    return this.route && this.child && !this.child.hasExited() && !this.stopped
      ? text(200, "ready")
      : text(503, "not routed");
  }

  private async forward(req: Request): Promise<Response> {
    const route = this.route;
    if (!route || this.stopped || !this.child || this.child.hasExited())
      return text(503, "not routed");
    if (this.inFlight >= MAX_IN_FLIGHT) return text(503, "busy");
    const declared = Number(req.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return text(413, "too large");
    this.inFlight++;
    try {
      const body = await req.arrayBuffer();
      if (body.byteLength > MAX_BODY_BYTES) return text(413, "too large");
      if (this.route !== route || this.child?.hasExited() !== false)
        return text(503, "route changed");
      const headers = new Headers();
      for (const name of FORWARD_HEADERS) {
        const value = req.headers.get(name);
        if (value !== null) headers.set(name, value);
      }
      let upstream: Response;
      try {
        upstream = await this.deps.fetch(`http://${BIND_HOST}:${route.port}${WEBHOOK_PATH}`, {
          method: "POST",
          headers,
          body,
          redirect: "manual",
          signal: AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(FORWARD_TIMEOUT_MS)]),
        });
      } catch {
        // intentional-swallow: error text may echo request data; only the transition is logged
        this.unroute(route, "upstream request failed");
        return text(502, UNCERTAIN_ANSWERS.failed);
      }
      if (upstream.status >= 300 && upstream.status < 400)
        return text(502, UNCERTAIN_ANSWERS.redirected);
      const payload = upstream.body
        ? await readBytes(upstream.body, MAX_RESPONSE_BYTES)
        : new Uint8Array(0);
      const out = new Headers();
      const contentType = upstream.headers.get("content-type");
      if (contentType) out.set("content-type", contentType);
      const nullBody = payload.byteLength === 0 || upstream.status === 204;
      return new Response(nullBody ? null : payload, { status: upstream.status, headers: out });
    } catch {
      // intentional-swallow: a partial response must never trigger a replay.
      return text(502, UNCERTAIN_ANSWERS.cut);
    } finally {
      this.inFlight--;
    }
  }

  private unroute(route: Route, reason: string): void {
    if (this.route === route) {
      this.route = null;
      this.deps.log(`unrouted: ${reason}`);
    }
  }

  async tick(): Promise<void> {
    if (this.stopped) return;
    try {
      await this.step();
    } catch {
      // intentional-swallow: a failed tick leaves the bridge unrouted; the next tick retries
      await this.release("tick failed");
    }
  }

  private async step(): Promise<void> {
    const pods = await this.listReadyPods();
    if (this.pin && this.child) {
      const same =
        pods?.length === 1 && pods[0]?.uid === this.pin.uid && pods[0]?.name === this.pin.name;
      if (!same || this.child.hasExited()) {
        await this.release(same ? "port-forward exited" : "pinned pod changed");
      } else {
        await this.reverify();
        return;
      }
    }
    if (this.stopped || !pods?.[0] || pods.length !== 1) return;
    await this.establish(pods[0]);
  }

  private async listReadyPods(): Promise<PodRef[] | null> {
    const result = await this.deps.runKubectl(
      [...this.baseArgs, "get", "pods", "-l", POD_SELECTOR, "-o", "json"],
      KUBECTL_TIMEOUT_MS,
      this.lifetime.signal
    );
    return result.code === 0 ? parseReadyPods(result.stdout) : null;
  }

  private async establish(pod: PodRef): Promise<void> {
    const child = this.deps.spawnPortForward([
      ...this.baseArgs,
      "port-forward",
      `pod/${pod.name}`,
      `:${REVIEWER_POD_PORT}`,
      "--address",
      BIND_HOST,
    ]);
    this.child = child;
    this.pin = pod;
    const match = await child.waitForLine(FORWARD_LINE_PATTERN, FORWARD_LINE_TIMEOUT_MS);
    const port = match ? Number(match[1]) : NaN;
    if (
      !Number.isInteger(port) ||
      port < MIN_PORT ||
      port > MAX_PORT ||
      port === this.config.port
    ) {
      await this.release("port-forward did not report a usable port");
      return;
    }
    if (this.stopped) return;
    if (!(await this.verifyIdentity(port))) {
      await this.release("reviewer identity check failed");
      return;
    }
    await this.admit(pod, child, port);
  }

  private async admit(pod: PodRef, child: PortForwardChild, port: number): Promise<void> {
    if (this.stopped || this.child !== child) return;
    const current = await this.listReadyPods();
    if (
      this.stopped ||
      child.hasExited() ||
      this.child !== child ||
      current?.length !== 1 ||
      current[0]?.uid !== pod.uid ||
      current[0]?.name !== pod.name
    ) {
      await this.release("pod changed during verification");
      return;
    }
    this.route = { port };
    this.deps.log(`routed pod=${pod.name}`);
  }

  private async reverify(): Promise<void> {
    const port = this.route?.port ?? this.lastPort;
    if (port === null) return;
    const child = this.child;
    const pin = this.pin;
    const ok = await this.verifyIdentity(port);
    if (ok && !this.route && child && pin) {
      await this.admit(pin, child, port);
    } else if (!ok && this.route) {
      this.unroute(this.route, "reviewer identity check failed");
    }
  }

  private lastPort: number | null = null;

  private async verifyIdentity(port: number): Promise<boolean> {
    this.lastPort = port;
    for (const path of ["/health", "/ready"]) {
      try {
        const res = await this.deps.fetch(`http://${BIND_HOST}:${port}${path}`, {
          redirect: "manual",
          signal: AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(PROBE_TIMEOUT_MS)]),
        });
        if (res.status !== 200) return false;
        if (!res.body) return false;
        const body = JSON.parse(
          new TextDecoder().decode(await readBytes(res.body, MAX_RESPONSE_BYTES))
        ) as { service?: unknown };
        if (body.service !== REVIEWER_SERVICE) return false;
      } catch {
        // intentional-swallow: an unreachable or non-JSON probe is a failed identity check
        return false;
      }
    }
    return true;
  }

  private async release(reason: string): Promise<void> {
    if (this.route) this.unroute(this.route, reason);
    const child = this.child;
    this.child = null;
    this.pin = null;
    this.lastPort = null;
    if (child) await this.stopChild(child);
  }

  private async stopChild(child: PortForwardChild): Promise<void> {
    if (child.hasExited()) return;
    child.kill("SIGTERM");
    await Promise.race([child.exited, this.deps.sleep(STOP_GRACE_MS)]);
    if (child.hasExited()) return;
    child.kill("SIGKILL");
    await Promise.race([child.exited, this.deps.sleep(STOP_GRACE_MS)]);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.lifetime.abort();
    await this.release("stopping");
  }
}

function text(status: number, body: string): Response {
  return new Response(body, { status, headers: { "content-type": "text/plain" } });
}

export interface RunDeps {
  serve(port: number, handler: (req: Request) => Promise<Response>): { stop(): void };
  sleep(ms: number): Promise<void>;
  signal: AbortSignal;
}

export async function runForward(
  config: ForwardConfig,
  bridge: ForwardBridge,
  deps: RunDeps
): Promise<void> {
  const server = deps.serve(config.port, (req) => bridge.handle(req));
  let shutdown: Promise<void> | undefined;
  const stop = () => {
    if (shutdown) return;
    server.stop();
    shutdown = bridge.stop();
  };
  deps.signal.addEventListener("abort", stop, { once: true });
  try {
    while (!deps.signal.aborted) {
      // Detach from a stalled collaborator on shutdown, without accumulating
      // promises on a single never-settling abort race over the process lifetime.
      const cancelled = Promise.withResolvers<void>();
      const cancel = () => cancelled.resolve();
      deps.signal.addEventListener("abort", cancel, { once: true });
      try {
        await Promise.race([bridge.tick(), cancelled.promise]);
      } finally {
        deps.signal.removeEventListener("abort", cancel);
      }
      if (deps.signal.aborted) break;
      await deps.sleep(POLL_INTERVAL_MS);
    }
  } finally {
    deps.signal.removeEventListener("abort", stop);
    stop();
    await shutdown;
  }
}

// --- real collaborators (exercised only by live runs, not unit tests) ---

async function readBytes(
  stream: ReadableStream<Uint8Array>,
  limit: number
): Promise<Uint8Array<ArrayBuffer>> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.byteLength;
    if (size > limit) throw Error("Response too large");
    chunks.push(chunk);
  }
  return new Uint8Array(Buffer.concat(chunks));
}

function kubectlEnv(config: ForwardConfig): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: config.cacheDir,
    KUBECONFIG: config.kubeconfig,
  };
}

function realDeps(config: ForwardConfig): BridgeDeps {
  const env = kubectlEnv(config);
  return {
    async runKubectl(args, timeoutMs, signal) {
      signal.throwIfAborted();
      const proc = Bun.spawn(["kubectl", ...args], {
        env,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "ignore",
        signal,
        timeout: timeoutMs,
        killSignal: "SIGKILL",
      });
      const stdout = new TextDecoder().decode(await readBytes(proc.stdout, 8 * 1024 * 1024));
      return { code: await proc.exited, stdout };
    },
    spawnPortForward(args) {
      const proc = Bun.spawn(["kubectl", ...args], {
        env,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "ignore",
      });
      let exitedFlag = false;
      const exited = proc.exited.then((code) => {
        exitedFlag = true;
        return code;
      });
      const lines = (async function* () {
        const decoder = new TextDecoder();
        let buffer = "";
        for await (const chunk of proc.stdout) {
          buffer += decoder.decode(chunk, { stream: true });
          if (buffer.length > 64 * 1024) buffer = buffer.slice(-1024);
          yield buffer;
        }
      })();
      const iterator = lines[Symbol.asyncIterator]();
      let drained = false;
      return {
        exited,
        hasExited: () => exitedFlag,
        kill: (signal) => proc.kill(signal),
        async waitForLine(pattern, timeoutMs) {
          const deadline = Date.now() + timeoutMs;
          while (!drained) {
            const remaining = deadline - Date.now();
            if (remaining <= 0) return null;
            const next = await Promise.race([
              iterator.next(),
              new Promise<null>((r) => setTimeout(() => r(null), remaining)),
            ]);
            if (next === null || next.done) return null;
            const match = next.value.match(pattern);
            if (match) {
              drained = true;
              void (async () => {
                // keep reading so the child never blocks on a full pipe
                let step = await iterator.next();
                while (!step.done) step = await iterator.next();
              })();
              return match;
            }
          }
          return null;
        },
      };
    },
    fetch: (url, init) => fetch(url, init),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    log: (line) => console.error(`[reviewer-forward] ${line}`),
  };
}

/** Runs the bridge until a termination signal or `stop`. Returns the exit code. */
export async function runForwardCommand(
  argv: string[],
  env: Record<string, string | undefined>,
  stop?: AbortSignal
): Promise<number> {
  let config: ForwardConfig;
  try {
    config = parseForwardArgs(argv, env);
  } catch (error) {
    console.error(`reviewer-forward: ${(error as Error).message}`);
    return 2;
  }
  mkdirSync(config.cacheDir, { recursive: true, mode: 0o700 });
  chmodSync(config.cacheDir, 0o700);
  const deps = realDeps(config);
  const bridge = new ForwardBridge(config, deps);
  const controller = new AbortController();
  for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => controller.abort());
  stop?.addEventListener("abort", () => controller.abort(), { once: true });
  try {
    await runForward(config, bridge, {
      serve: (port, handler) =>
        Bun.serve({
          hostname: BIND_HOST,
          port,
          reusePort: false,
          maxRequestBodySize: MAX_BODY_BYTES,
          fetch: handler,
        }),
      sleep: (ms) =>
        new Promise((resolve) => {
          const finish = () => {
            clearTimeout(timer);
            controller.signal.removeEventListener("abort", finish);
            resolve();
          };
          const timer = setTimeout(finish, ms);
          controller.signal.addEventListener("abort", finish, { once: true });
        }),
      signal: controller.signal,
    });
  } catch (error) {
    console.error(`reviewer-forward: ${(error as Error).message}`);
    return 1;
  }
  return 0;
}

if (import.meta.main) {
  process.exit(await runForwardCommand(process.argv.slice(2), process.env));
}
