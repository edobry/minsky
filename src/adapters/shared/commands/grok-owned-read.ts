/** Owned Grok client read. Wait for process exit and helper cleanup; do not race a timeout. */
import { grokInvocation } from "./grok-usage";

export const GROK_USAGE_MS = 60_000;
export const GROK_WHOAMI_MS = 15_000;
export const GROK_CLEANUP_MS = 45_000;
export const GROK_MAX_BYTES = 64 * 1024;

export interface GrokOwnedCall {
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string>>;
}

export interface GrokOwnedResult {
  readonly stdout: string | null;
  readonly clientExited: boolean;
  readonly helperAlive: boolean | null;
  readonly interrupted: boolean;
}

export interface GrokOwnedProcess {
  readonly pid: number | undefined;
  readonly stdout: AsyncIterable<Uint8Array> | null;
  kill(signal?: NodeJS.Signals): void;
  readonly exited: Promise<number | null>;
}

export interface GrokOwnedIo {
  spawn(call: GrokOwnedCall): GrokOwnedProcess;
  groupAlive(pid: number): boolean | null;
  now(): number;
  wait(ms: number): Promise<void>;
}

export function grokWhoamiInvocation(
  source: Readonly<Record<string, string | undefined>>,
  find: (path: string) => string | null
) {
  const usage = grokInvocation(source, find);
  const binary = usage?.argv[0];
  if (!usage || !binary) return null;
  return {
    argv: [binary, "whoami", "--format", "json"],
    env: usage.env,
  };
}

function liveSpawn(call: GrokOwnedCall): GrokOwnedProcess {
  const binary = call.argv[0];
  if (!binary) throw new Error("missing grok binary");
  const options: NonNullable<Parameters<typeof Bun.spawn>[1]> & { detached: true } = {
    cwd: call.env.HOME,
    env: { ...call.env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    detached: true,
  };
  const proc = Bun.spawn([binary, ...call.argv.slice(1)], options);
  return {
    pid: proc.pid,
    stdout:
      proc.stdout && typeof proc.stdout !== "number"
        ? (proc.stdout as AsyncIterable<Uint8Array>)
        : null,
    kill: (signal = "SIGTERM") => {
      if (proc.pid) {
        try {
          process.kill(-proc.pid, signal);
        } catch {
          // intentional-swallow: the group may already have exited.
          proc.kill(signal);
        }
      }
    },
    exited: proc.exited,
  };
}

function liveGroupAlive(pid: number): boolean | null {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") return false;
    return null;
  }
}

export const liveGrokOwnedIo: GrokOwnedIo = {
  spawn: liveSpawn,
  groupAlive: liveGroupAlive,
  now: Date.now,
  wait: (ms) => Bun.sleep(ms),
};

async function readStdout(proc: GrokOwnedProcess, maxBytes: number) {
  if (!proc.stdout) return "";
  const decoder = new TextDecoder();
  let stdout = "";
  let total = 0;
  for await (const chunk of proc.stdout) {
    total += chunk.byteLength;
    if (total > maxBytes) {
      proc.kill();
      return null;
    }
    stdout += decoder.decode(chunk, { stream: true });
  }
  stdout += decoder.decode();
  return stdout;
}

async function waitForCleanup(
  io: GrokOwnedIo,
  pid: number | undefined,
  cleanupMs: number
): Promise<boolean | null> {
  if (pid === undefined) return null;
  const deadline = io.now() + cleanupMs;
  for (;;) {
    const alive = io.groupAlive(pid);
    if (alive !== true) return alive;
    if (io.now() >= deadline) return true;
    await io.wait(50);
  }
}

/** Read one Grok command and keep ownership until the process group is gone. */
export async function readOwnedGrok(
  call: GrokOwnedCall,
  budgetMs: number,
  io: GrokOwnedIo = liveGrokOwnedIo,
  cleanupMs: number = GROK_CLEANUP_MS,
  maxBytes: number = GROK_MAX_BYTES
): Promise<GrokOwnedResult> {
  let proc: GrokOwnedProcess;
  try {
    proc = io.spawn(call);
  } catch {
    // intentional-swallow: a missing client is an unavailable reading.
    return { stdout: null, clientExited: false, helperAlive: null, interrupted: true };
  }
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill();
  }, budgetMs);
  try {
    const stdout = await readStdout(proc, maxBytes);
    const code = await proc.exited;
    const helperAlive = await waitForCleanup(io, proc.pid, cleanupMs);
    const clientExited = code !== null || helperAlive === false;
    return {
      stdout: !timedOut && code === 0 ? stdout : null,
      clientExited,
      helperAlive,
      interrupted: timedOut,
    };
  } catch {
    // intentional-swallow: client diagnostics can contain account data.
    proc.kill();
    await proc.exited;
    const helperAlive = await waitForCleanup(io, proc.pid, cleanupMs);
    return { stdout: null, clientExited: true, helperAlive, interrupted: true };
  } finally {
    clearTimeout(timer);
  }
}
