/** The sign-in and cache check that decides whether a waiting shell may exec /usage. */
import type { BigIntStats } from "node:fs";
import {
  REFRESH_DEADLINES,
  type cacheIdentity,
} from "../packages/domain/src/capacity/claude-refresh";
import type { Termination } from "../packages/domain/src/capacity/refresh-diagnostic";

type Identity = NonNullable<ReturnType<typeof cacheIdentity>>;
type ConfigStat = Pick<
  BigIntStats,
  "dev" | "ino" | "size" | "mtimeNs" | "ctimeNs" | "mode" | "uid" | "isFile"
>;

export interface UsageCheck {
  configStat: () => ConfigStat | null;
  ownerUid: number | undefined;
  before: Identity;
  checkedAt: number;
  reservedAt: number;
  identity: () => Promise<Identity | null>;
  file: () => "same" | "changed" | "unsafe";
  now: () => number;
}

type Permit =
  | { kind: "go"; at: number }
  | { kind: "advanced"; at: number; reading: Identity }
  | { kind: "client-updated"; at: number }
  | {
      kind: "halt";
      reason: "invalid-cache" | "account-changed" | "clock" | "client-changed" | "incomplete";
    };
export type BeforePermit = (signal: AbortSignal) => Promise<Permit>;

const MAX_PREFLIGHT_MS = 10_000;
const MAX_OUTPUT = 128 * 1024;

// lstat refuses a symlink via isFile(). Match the config reader's ownership check. The
// mode is part of the comparison, not a new enrollment restriction.
function configStamp(check: UsageCheck): string | null {
  try {
    const stat = check.configStat();
    if (!stat?.isFile()) return null;
    if (check.ownerUid !== undefined && stat.uid !== BigInt(check.ownerUid)) return null;
    const { dev, ino, size, mtimeNs, ctimeNs, mode, uid } = stat;
    return [dev, ino, size, mtimeNs, ctimeNs, mode, uid].join(":");
  } catch {
    // intentional-swallow: the caller denies permission on a missing or unreadable file.
    return null;
  }
}

export async function checkUsagePermit(check: UsageCheck): Promise<Permit> {
  const invalid: Permit = { kind: "halt", reason: "invalid-cache" };
  const stamp = configStamp(check);
  if (stamp === null) return invalid;
  const current = await check.identity().catch(() => null);
  if (!current) return invalid;
  if (current.account !== check.before.account) return { kind: "halt", reason: "account-changed" };
  // Filesystem checks can stall too. Take the time after the last one, immediately
  // before deciding whether this command may start.
  const file = current.fetched === check.before.fetched ? check.file() : null;
  if (stamp !== configStamp(check)) return invalid;
  const at = check.now();
  if (at < check.reservedAt || at - check.checkedAt > MAX_PREFLIGHT_MS) {
    return { kind: "halt", reason: "clock" };
  }
  if (current.fetched > check.before.fetched) return { kind: "advanced", reading: current, at };
  if (file === null) return invalid;
  if (file === "unsafe") return { kind: "halt", reason: "client-changed" };
  if (file === "changed") return { kind: "client-updated", at };
  return { kind: "go", at };
}

export interface CommandResult {
  termination: Termination;
  bytes: Uint8Array | null;
  permit?: Permit;
}

export interface GatedClient {
  pid: number;
  exitCode: number | null;
  signalCode: string | null;
  stdin: { write(line: string): unknown; end(): unknown };
  stdout: AsyncIterable<Uint8Array>;
  exited: Promise<number>;
  kill(signal: "SIGKILL"): void;
}

export async function runGatedCommand(
  child: GatedClient,
  timeout: number,
  exitGrace: number,
  reserve: (pid: number) => void,
  beforePermit?: BeforePermit
): Promise<CommandResult> {
  const running = () => child.exitCode === null && child.signalCode === null;
  // Deadlines are kept here, not delegated to the spawn option, so a kill is
  // recorded by cause. With no output by `timeout` the client is killed as a
  // `timeout`. With output already received it may take `exitGrace` more to exit:
  // a result still counts only after exit 0, and a client killed in the grace is
  // an `exit-delay`, never a success.
  let killed: "timeout" | "exit-delay" | null = null;
  let received = 0;
  const kill = (cause: "timeout" | "exit-delay") => {
    if (!running()) return;
    killed = cause;
    child.kill("SIGKILL");
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const armOutput = () => {
    timer = setTimeout(() => {
      if (received === 0 || exitGrace <= 0) return kill("timeout");
      timer = setTimeout(() => kill("exit-delay"), exitGrace);
    }, timeout);
  };
  try {
    // Commands without a final identity read keep their existing timer and reservation order.
    if (!beforePermit) armOutput();
    reserve(child.pid);
    let permit: Permit | undefined;
    if (beforePermit) {
      // The watchdog already budgets this read separately. The reader checks for abort
      // only after I/O returns, so also race the same signal against a stuck read.
      const interrupted: Permit = { kind: "halt", reason: "incomplete" };
      const deadline = performance.now() + REFRESH_DEADLINES.identityMs;
      const signal = AbortSignal.timeout(REFRESH_DEADLINES.identityMs);
      const expired = Promise.withResolvers<Permit>();
      const onAbort = () => expired.resolve(interrupted);
      signal.addEventListener("abort", onAbort, { once: true });
      try {
        permit = await Promise.race([
          beforePermit(signal),
          child.exited.then(() => interrupted),
          expired.promise,
        ]);
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
      // A blocked event loop can postpone both the timeout and the exit notification.
      if (signal.aborted || !running() || performance.now() >= deadline) permit = interrupted;
      if (permit.kind !== "go") return { termination: "not-run", bytes: null, permit };
      armOutput();
    }
    child.stdin.write("go\n");
    child.stdin.end();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of child.stdout) {
      size += chunk.byteLength;
      if (size > MAX_OUTPUT) return { permit, termination: "output-limit", bytes: null };
      received = size;
      chunks.push(chunk);
    }
    const code = await child.exited;
    const bytes = Buffer.concat(chunks);
    if (killed !== null) return { permit, termination: killed, bytes };
    if (child.signalCode !== null) return { permit, termination: "signal", bytes };
    return { permit, termination: code === 0 ? "exit-0" : "exit-nonzero", bytes };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (running()) child.kill("SIGKILL");
    await child.exited;
  }
}
