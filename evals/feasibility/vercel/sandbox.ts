/**
 * A local `HarnessV2NetworkSandboxSession` for mt#5486: the interface `@ai-sdk/harness` asks a
 * sandbox provider to implement, backed by a directory and macOS `sandbox-exec` instead of a
 * hosted VM. Everything the adapters run (their bootstrap, the native CLI, its tools) goes
 * through `run`/`spawn` here.
 *
 * Containment, per command:
 * - network: all denied except loopback to the probe's fake upstream port;
 * - writes: only under ROOT and /dev;
 * - reads: the operator's home directory and the private paths passed in (grader, checkout) are
 *   unreadable, except ROOT, the staged CLI packages, Bun and the Node install the Codex launcher
 *   needs;
 * - `/usr/bin/security` (the macOS Keychain CLI) cannot be executed;
 * - the environment is built from nothing: no host variable is inherited.
 *
 * Request transformations are recorded and applied by the fake upstream (`upstream.ts`), which plays
 * the role of the sandbox's egress proxy. This is a SIMULATION of the provider-side proxy; the
 * adapters' calls into it (`addRequestTransformations`) are real.
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { readFile, writeFile, unlink, mkdir } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type {
  HarnessV2NetworkPolicy,
  HarnessV2NetworkSandboxSession,
  HarnessV2RequestTransformation,
} from "@ai-sdk/harness";

export type SpawnRecord = { command: string; cwd: string; envKeys: string[]; env: Record<string, string> };

export type LocalSandboxOptions = {
  root: string;
  /** Loopback port of the fake upstream: the only network destination the sandbox may reach. */
  upstreamPort: number;
  /** Staged CLI packages, keyed by npm package name, each a directory holding `node_modules`. */
  staged: Record<string, { version: string; dir: string }>;
  /** Host paths that must stay unreadable from inside (grader files, this checkout). */
  privatePaths?: string[];
  /** Set false to drop the egress-recording proxy variables (default true). */
  proxyEnv?: boolean;
  /**
   * The calling process is already inside `sandbox-exec` (macOS refuses to nest it), so commands
   * inherit the caller's profile and are run unwrapped. Used by the auth traces.
   */
  inheritContainment?: boolean;
};

const HOME = realpathSync(process.env.HOME ?? "/");

function sbString(p: string): string {
  return JSON.stringify(p);
}

/** Directory of the `node` binary on the host PATH, resolved through version-manager links. */
function nodeDir(): string | undefined {
  const node = Bun.which("node");
  return node ? dirname(realpathSync(node)) : undefined;
}

export function profile(o: { root: string; port: number | "*" | null; readable: string[]; privatePaths: string[]; listenLoopback?: boolean }): string {
  const allowRead = o.readable.map((p) => `(subpath ${sbString(p)})`).join(" ");
  const deny = o.privatePaths.map((p) => `(subpath ${sbString(p)})`).join(" ");
  return [
    "(version 1)",
    "(allow default)",
    "(deny network*)",
    // port null: no network at all, not even loopback or local sockets.
    o.port === null ? "" : `(allow network-outbound (remote ip ${sbString(`localhost:${o.port}`)}))`,
    o.port === null ? "" : "(allow network* (local unix-socket))",
    o.listenLoopback ? '(allow network-bind (local ip "localhost:*"))(allow network-inbound (local ip "localhost:*"))' : "",
    `(deny file-write* (require-not (require-any (subpath ${sbString(o.root)}) (subpath "/dev"))))`,
    `(deny file-read-data (subpath ${sbString(HOME)}))`,
    deny ? `(deny file-read-data ${deny})` : "",
    // Later rules win: the staged CLIs sit inside the (denied) checkout, so their allow comes last.
    `(allow file-read-data ${allowRead})`,
    '(deny process-exec (literal "/usr/bin/security"))',
  ].join("");
}

function isLink(p: string): boolean {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

/** SIGKILL every member of a process group; a group that already exited is not an error. */
export function killGroup(pgid: number): void {
  try {
    process.kill(-pgid, "SIGKILL");
  } catch {
    // intentional-swallow: ESRCH, the whole group already exited
  }
}

/** Whether any member of the process group is still alive (signal 0 probes without signalling). */
export function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

function toWritable(sink: { write(c: Uint8Array): unknown; end(): unknown; flush?(): unknown }): WritableStream<Uint8Array> {
  return new WritableStream<Uint8Array>({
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
}

export class LocalNetworkSandbox implements HarnessV2NetworkSandboxSession {
  readonly id: string;
  readonly root: string;
  readonly home: string;
  readonly defaultWorkingDirectory: string;
  readonly ports: number[] = [];
  readonly spawns: SpawnRecord[] = [];
  readonly fileOps: { op: string; path: string }[] = [];
  transformations: HarnessV2RequestTransformation[] = [];
  /** Provider-owned variables added to every command, under the adapter's own (which win). */
  extraEnv: Record<string, string> = {};
  networkPolicies: HarnessV2NetworkPolicy[] = [];
  /**
   * Process groups this sandbox started, kept until destroy whether or not their shell has exited:
   * a background child (Codex's app-server) stays in the group after the shell that started it.
   */
  private readonly groups = new Set<number>();
  private readonly o: LocalSandboxOptions;
  private readonly sbProfile: string;
  private readonly binDir: string;

  constructor(o: LocalSandboxOptions) {
    mkdirSync(o.root, { recursive: true });
    this.o = o;
    this.root = realpathSync(o.root);
    this.id = `local-${this.root.split("/").pop()}`;
    this.home = join(this.root, "home");
    this.defaultWorkingDirectory = join(this.root, "app");
    this.binDir = join(this.root, "bin");
    for (const d of [this.home, this.defaultWorkingDirectory, join(this.root, "tmp"), this.binDir]) mkdirSync(d, { recursive: true });
    const nd = nodeDir();
    const bun = Bun.which("bun");
    const readable = [
      this.root,
      ...Object.values(o.staged).map((s) => realpathSync(s.dir)),
      ...(nd ? [dirname(nd)] : []),
      ...(bun ? [dirname(dirname(realpathSync(bun)))] : []),
    ];
    this.sbProfile = profile({ root: this.root, port: o.upstreamPort, readable, privatePaths: (o.privatePaths ?? []).map((p) => realpathSync(p)) });
    this.writeNpmShim();
  }

  get description(): string {
    return `Local macOS sandbox. Working directory: ${this.defaultWorkingDirectory}. No network.`;
  }

  /** The bootstrap recipes run `npm install` for a pinned package; answer it from the stage only. */
  private writeNpmShim(): void {
    mkdirSync(this.binDir, { recursive: true });
    const entries = Object.entries(this.o.staged)
      .map(([pkg, s]) => `${pkg}@${s.version}) ln -sfn ${sbString(join(realpathSync(s.dir), "node_modules"))} node_modules ;;`)
      .join("\n    ");
    const script = `#!/bin/sh
# Offline npm for mt#5486: links a pre-staged, version-pinned package; refuses everything else.
[ "$1" = install ] || { echo "offline npm: only 'install' is supported" >&2; exit 2; }
want=$(/usr/bin/sed -n 's/.*"\\(@[^"]*\\)": *"\\([^"]*\\)".*/\\1@\\2/p' package.json | /usr/bin/head -1)
case "$want" in
    ${entries}
    *) echo "offline npm: $want is not staged" >&2; exit 1 ;;
esac
`;
    const p = join(this.binDir, "npm");
    writeFileSync(p, script, { mode: 0o755 });
  }

  env(extra?: Record<string, string>): Record<string, string> {
    const nd = nodeDir();
    const bun = Bun.which("bun");
    const proxy = `http://127.0.0.1:${this.o.upstreamPort}`;
    return {
      PATH: [this.binDir, ...(nd ? [nd] : []), ...(bun ? [dirname(realpathSync(bun))] : []), "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":"),
      HOME: this.home,
      TMPDIR: join(this.root, "tmp"),
      CLAUDE_CODE_TMPDIR: join(this.root, "tmp"),
      LANG: "C.UTF-8",
      GIT_CONFIG_NOSYSTEM: "1",
      ...(this.o.proxyEnv === false
        ? {}
        : { HTTPS_PROXY: proxy, HTTP_PROXY: proxy, https_proxy: proxy, http_proxy: proxy, NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost" }),
      ...this.extraEnv,
      ...(extra ?? {}),
    };
  }

  private inside(abs: string): boolean {
    const rel = relative(this.root, abs);
    return !(rel.startsWith("..") || isAbsolute(rel));
  }

  /**
   * Resolves a sandbox path for the HOST-side file API and refuses anything outside ROOT, after
   * following symlinks: the file API runs in the unrestricted host process, so a link a sandboxed
   * command created inside ROOT must not reach a host file. The longest existing prefix is resolved
   * with realpath and must stay inside ROOT; a final component that is itself a link is resolved too.
   * Residual: a sandboxed process could swap a component for a link between this check and the use.
   */
  resolvePath(p: string): string {
    const abs = isAbsolute(p) ? resolve(p) : resolve(this.defaultWorkingDirectory, p);
    if (!this.inside(abs)) throw new Error(`Outside the sandbox: ${p}`);
    let existing = abs;
    const rest: string[] = [];
    while (!existsSync(existing) && !isLink(existing)) {
      rest.unshift(existing.slice(dirname(existing).length + 1));
      existing = dirname(existing);
    }
    const real = isLink(existing) && !existsSync(existing) ? null : realpathSync(existing);
    if (real == null || !this.inside(real)) throw new Error(`Outside the sandbox (via a link): ${p}`);
    return rest.length ? join(real, ...rest) : real;
  }

  private argv(command: string): string[] {
    if (this.o.inheritContainment) return ["/bin/sh", "-c", command];
    return ["/usr/bin/sandbox-exec", "-p", this.sbProfile, "/bin/sh", "-c", command];
  }

  readonly spawn = (async (options: { command: string; workingDirectory?: string; env?: Record<string, string>; stdin?: boolean; abortSignal?: AbortSignal }) => {
    const cwd = this.resolvePath(options.workingDirectory ?? this.defaultWorkingDirectory);
    const env = this.env(options.env);
    this.spawns.push({ command: options.command, cwd, envKeys: Object.keys(env).sort(), env });
    const proc = Bun.spawn(this.argv(options.command), {
      cwd,
      // Its own process group, so destroy can kill everything it started (Codex's app-server
      // otherwise outlives its shell and keeps writing under ROOT). Bun 1.4.2 honours `detached`
      // at runtime; its type omits it, hence the assertion below.
      detached: true,
      env,
      stdin: options.stdin ? "pipe" : "ignore",
      stdout: "pipe",
      stderr: "pipe",
    } as { cwd: string; env: Record<string, string>; stdin: "pipe" | "ignore"; stdout: "pipe"; stderr: "pipe" });
    this.groups.add(proc.pid);
    options.abortSignal?.addEventListener("abort", () => killGroup(proc.pid), { once: true });
    const base = {
      pid: proc.pid,
      stdout: proc.stdout as ReadableStream<Uint8Array>,
      stderr: proc.stderr as ReadableStream<Uint8Array>,
      wait: async () => ({ exitCode: await proc.exited }),
      kill: async () => {
        killGroup(proc.pid);
        await proc.exited;
      },
    };
    return options.stdin ? { ...base, stdin: toWritable(proc.stdin as never) } : base;
  }) as HarnessV2NetworkSandboxSession["spawn"];

  readonly run = async (options: { command: string; workingDirectory?: string; env?: Record<string, string>; maxOutputLength?: number; abortSignal?: AbortSignal }) => {
    const p = await this.spawn({ ...options, stdin: false });
    const [stdout, stderr, { exitCode }] = await Promise.all([
      new Response(p.stdout).text(),
      new Response(p.stderr).text(),
      p.wait(),
    ]);
    const cap = options.maxOutputLength;
    return cap == null
      ? { exitCode, stdout, stderr }
      : { exitCode, stdout: stdout.slice(0, cap), stderr: stderr.slice(0, cap), stdoutLength: stdout.length, stderrLength: stderr.length };
  };

  readonly readBinaryFile = async ({ path }: { path: string }) => {
    const p = this.resolvePath(path);
    this.fileOps.push({ op: "read", path: p });
    try {
      return new Uint8Array(await readFile(p));
    } catch {
      return null;
    }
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
    const p = this.resolvePath(path);
    this.fileOps.push({ op: "write", path: p });
    await mkdir(dirname(p), { recursive: true });
    await writeFile(p, content);
  };
  readonly writeTextFile = async ({ path, content }: { path: string; content: string }) =>
    this.writeBinaryFile({ path, content: new TextEncoder().encode(content) });
  readonly writeFile = async ({ path, content }: { path: string; content: ReadableStream<Uint8Array> }) =>
    this.writeBinaryFile({ path, content: new Uint8Array(await new Response(content).arrayBuffer()) });
  readonly stat = async ({ path }: { path: string }) => {
    const p = this.resolvePath(path); // a containment refusal propagates; only "missing" becomes null
    try {
      const s = statSync(p);
      return { type: s.isFile() ? ("file" as const) : s.isDirectory() ? ("directory" as const) : ("other" as const), size: s.size };
    } catch {
      // intentional-swallow: the adapter's contract reports a missing path as null
      return null;
    }
  };
  readonly listDirectory = async ({ path }: { path: string }) => {
    const p = this.resolvePath(path);
    let names: string[];
    try {
      names = readdirSync(p);
    } catch {
      return null;
    }
    return names.map((name) => {
      const s = lstatSync(join(p, name));
      return { name, type: s.isSymbolicLink() ? ("symlink" as const) : s.isFile() ? ("file" as const) : s.isDirectory() ? ("directory" as const) : ("other" as const) };
    });
  };
  readonly deleteFile = async ({ path }: { path: string }) => {
    try {
      // Remove the entry itself (a link is removed, never its target); only the parent is resolved.
      const abs = isAbsolute(path) ? resolve(path) : resolve(this.defaultWorkingDirectory, path);
      await unlink(join(this.resolvePath(dirname(abs)), basename(abs)));
      return true;
    } catch {
      return false;
    }
  };

  readonly getPortEndpoint = async () => {
    throw new Error("Local sandbox exposes no ports");
  };
  readonly getPortUrl = async () => {
    throw new Error("Local sandbox exposes no ports");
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
    for (const g of this.groups) killGroup(g);
    await Bun.sleep(100);
  };
  readonly destroy = async () => {
    await this.stop();
    // Revoke: a destroyed sandbox's placeholder must no longer be swapped for a credential.
    this.transformations = [];
    rmSync(this.root, { recursive: true, force: true });
  };
  readonly restricted = () => {
    const { run, spawn, readFile, readBinaryFile, readTextFile, writeFile, writeBinaryFile, writeTextFile, stat, listDirectory, deleteFile, description } = this;
    return { run, spawn, readFile, readBinaryFile, readTextFile, writeFile, writeBinaryFile, writeTextFile, stat, listDirectory, deleteFile, description };
  };

  /** Process groups this sandbox started that still have a live member (for the cleanup check). */
  liveCount(): number {
    return [...this.groups].filter(groupAlive).length;
  }
}
