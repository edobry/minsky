import { dlopen } from "bun:ffi";
import { spawn } from "child_process";
import {
  closeSync,
  openSync,
  renameSync,
  rmSync,
  writeFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  type BigIntStats,
} from "fs";
import { dirname, join } from "path";
import { checkoutHead, isolatedEnv, runLinkedCli, type CliAotDeps } from "./cli-aot";

export function tryLinkedCli(root: string, args: string[]): (() => void) | undefined {
  return runLinkedCli(root, args, linkedCli);
}

const CACHE = "linked-cli";
const DIST = "dist-native";
export const COMPILE_BUDGET_MS = 10 * 60_000; // The native builder's existing compile budget.
export const PREPARE_LIMIT_MS = COMPILE_BUDGET_MS + 2 * 60_000; // Two bounded probes.
export const ACTIVE = "current.json";
export const ATTEMPT = "attempt.json";
export const BINARY = /^minsky-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const uid = () => process.getuid?.();

export function buildId(head: string): string {
  return [head, process.platform, process.arch, Bun.version, Bun.revision].join("/");
}

type RunStatus = (root: string, args: string[], env: Record<string, string>) => string | undefined;
const gitStatus: RunStatus = (cwd, args, env) => {
  if (!existsSync(join(cwd, ".git"))) return;
  const result = Bun.spawnSync(["/usr/bin/git", ...args], {
    cwd,
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    timeout: 1500,
  });
  if (result.exitCode === 0) return result.stdout.toString();
};

export function freshRevision(root: string, run: RunStatus = gitStatus): string | undefined {
  const status = run(
    root,
    [
      "--no-optional-locks",
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.untrackedCache=false",
      "status",
      "--porcelain=v2",
      "--branch",
      "--no-ahead-behind",
      "--untracked-files=all",
      "--no-renames",
      "--ignore-submodules=none",
      "-z",
    ],
    {
      PATH: "/usr/bin:/bin",
      HOME: join(root, ".git", "no-user-home"),
      GIT_CEILING_DIRECTORIES: dirname(root),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
    }
  );
  return status ? checkoutHead(status) : undefined;
}

type Facts = Pick<
  BigIntStats,
  "isFile" | "uid" | "nlink" | "mode" | "size" | "dev" | "ino" | "ctimeNs" | "mtimeNs"
>;
export function fileIdentity(stat: Facts, owner: bigint): string | undefined {
  if (
    !stat.isFile() ||
    stat.uid !== owner ||
    stat.nlink !== 1n ||
    (stat.mode & 0o100n) === 0n ||
    (stat.mode & 0o6022n) !== 0n ||
    stat.size <= 0n
  )
    return;
  return [stat.dev, stat.ino, stat.size, stat.mode, stat.ctimeNs, stat.mtimeNs].join(":");
}

export function executableStamp(path: string): string | undefined {
  const me = uid();
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (me !== undefined && stat) return fileIdentity(stat, BigInt(me));
}

function parseRecord(raw: string): Record<string, unknown> {
  try {
    const data: unknown = JSON.parse(raw);
    if (data && typeof data === "object" && !Array.isArray(data))
      return data as Record<string, unknown>;
  } catch {
    // intentional-swallow: an incomplete or unreadable record is a cache miss.
  }
  return {};
}

export function selectedBinary(
  dir: string,
  key: string,
  raw: string,
  inspect = executableStamp
): string | undefined {
  const record = parseRecord(raw);
  if (
    record.key !== key ||
    typeof record.name !== "string" ||
    !BINARY.test(record.name) ||
    typeof record.stamp !== "string" ||
    !record.stamp
  )
    return;
  const exe = join(dir, record.name);
  return inspect(exe) === record.stamp ? exe : undefined;
}

export function readyToRetry(key: string, raw: string, now: number): boolean {
  const record = parseRecord(raw);
  if (record.key !== key || typeof record.retryAt !== "number") return true;
  const left = record.retryAt - now;
  return !(left > 0 && left <= PREPARE_LIMIT_MS);
}

function ownedDir(path: string, create: boolean, privateOnly: boolean): boolean {
  if (create && !existsSync(path)) {
    try {
      mkdirSync(path, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  const stat = lstatSync(path, { throwIfNoEntry: false });
  return (
    !!stat?.isDirectory() && stat.uid === uid() && (stat.mode & (privateOnly ? 0o077 : 0o022)) === 0
  );
}

export function cacheDirectory(root: string, create = false): string | undefined {
  const dist = join(root, DIST);
  const dir = join(dist, CACHE);
  if (ownedDir(dist, create, false) && ownedDir(dir, create, true)) return dir;
}

export function readRecord(dir: string, name: typeof ACTIVE | typeof ATTEMPT): string {
  const file = join(dir, name);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.uid !== uid() || stat.nlink !== 1 || stat.size > 4096) return "";
  return readFileSync(file, "utf8");
}

export function enabled(root: string): boolean {
  return (
    !process.env.CI &&
    typeof process.execve === "function" &&
    (process.platform === "darwin" || process.platform === "linux") &&
    Bun.semver.satisfies(Bun.version, ">=1.5.0") &&
    !lstatSync(join(root, DIST, "disable-cli-aot"), { throwIfNoEntry: false }) &&
    existsSync(join(root, "src", "cli.ts")) &&
    existsSync(join(root, ".git"))
  );
}

/** As in install-aot, the OS releases the lock even on abrupt process exit. */
export function lockDirectory(dir: string): (() => void) | undefined {
  const libc = process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6";
  const library = dlopen(libc, { flock: { args: ["int", "int"], returns: "int" } });
  const fd = openSync(dir, "r");
  const close = () => {
    closeSync(fd);
    library.close();
  };
  const exclusiveNonblocking = 2 | 4;
  if (library.symbols.flock(fd, exclusiveNonblocking) === 0) return close;
  close();
}

export function record(dir: string, name: typeof ACTIVE | typeof ATTEMPT, data: object): void {
  // The lock serializes writers. Only replace the selection with a whole record.
  const file = join(dir, `${name}.new`);
  rmSync(file, { force: true });
  writeFileSync(file, `${JSON.stringify(data)}\n`, { flag: "wx", mode: 0o600 });
  renameSync(file, join(dir, name));
}

export function recordAttempt(
  dir: string,
  head: string,
  phase: "requested" | "building" | "failed",
  nowMs = Date.now()
): void {
  record(dir, ATTEMPT, { key: buildId(head), phase, retryAt: nowMs + PREPARE_LIMIT_MS });
}

export function workerBackoff(dir: string, head: string, nowMs = Date.now()): boolean {
  const attempt = readRecord(dir, ATTEMPT);
  return parseRecord(attempt).phase !== "requested" && !readyToRetry(buildId(head), attempt, nowMs);
}

function launchWorker(root: string, dir: string): void {
  const script = join(root, "scripts/lib/cli-aot-refresh.ts");
  const child = spawn(process.execPath, ["--no-env-file", "--no-install", script], {
    cwd: root,
    env: isolatedEnv(dir, { PATH: `${dirname(process.execPath)}:/usr/bin:/bin` }),
    stdio: "ignore",
    detached: true,
  });
  child.on("error", () => {
    // The OS could not start the builder. The command has already chosen Bun.
  });
  child.unref();
}

/** Reserve before spawning, including when Bun cannot even load the helper. */
export function requestBuild(
  root: string,
  head: string,
  launch = launchWorker,
  nowMs = Date.now()
): void {
  const dir = cacheDirectory(root, true);
  if (!dir) return;
  const release = lockDirectory(dir);
  if (!release) return;
  try {
    if (linkedCli.active(root, head) || linkedCli.backoff(root, head, nowMs)) return;
    recordAttempt(dir, head, "requested", nowMs);
  } finally {
    release();
  }
  launch(root, dir);
}

export const linkedCli = {
  enabled,
  revision: freshRevision,
  active(root, head) {
    const dir = cacheDirectory(root);
    if (dir) return selectedBinary(dir, buildId(head), readRecord(dir, ACTIVE));
  },
  backoff(root, head, nowMs = Date.now()) {
    const dir = cacheDirectory(root);
    return !!dir && !readyToRetry(buildId(head), readRecord(dir, ATTEMPT), nowMs);
  },
  prepare: requestBuild,
  execute(exe, args) {
    process.execve?.(exe, [exe, ...args], process.env);
  },
} satisfies CliAotDeps;
