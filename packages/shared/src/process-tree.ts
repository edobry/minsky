/**
 * Run a command that can be stopped together with everything it started (mt#3881).
 *
 * `child_process.exec` signals the shell only, so what the shell started lives on: a `git push`
 * that ran out of time left its hook and the test run below it working for nobody.
 *
 * The command leads its own process group, so one signal reaches all of it. A process that left the
 * group is still found through its parent links, for as long as those exist. In a terminal the
 * command stays in the terminal's group instead: a new session has no terminal, and git or ssh
 * could not ask for a password. Then only the processes below the command are signalled.
 *
 * Only processes that belong to the command are ever signalled. A remembered pid that names a
 * process with another start time is somebody else's.
 *
 * @see scripts/spawn-with-watchdog.ts for the test runners' own limit, which works with parent links
 *   alone because `Bun.spawn` cannot start a process group
 */
import { spawn, spawnSync } from "child_process";
import { randomUUID } from "crypto";
import { closeSync, fstatSync, openSync, readSync, unlinkSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { sleep } from "./sleep";

export interface ProcessRow {
  pid: number;
  ppid: number;
  pgid: number;
  startedAtMs: number;
}

export interface StartedCommand {
  pid: number;
  startedAtMs: number;
  /** The command leads a process group whose id is `pid`. */
  ownGroup: boolean;
}

const PROCESS_LIST_LIMIT_MS = 5_000;
/** `ps` reports whole seconds, and on a busy machine a start and its reading lie apart. */
const START_TIME_TOLERANCE_MS = 5_000;
const STOP_GRACE_MS = 5_000;
const KILL_WAIT_MS = 2_000;
const POLL_MS = 50;
/** How long a process that a signal ends waits for its commands before it uses SIGKILL. */
const EXIT_GRACE_MS = 500;
const MAX_OUTPUT_BYTES = 10 * 1024 * 1024;

/** Seconds in a POSIX `ps` elapsed time, `[[dd-]hh:]mm:ss`. */
export function parseElapsedSeconds(text: string): number | null {
  const match = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$/.exec(text.trim());
  if (!match) return null;
  const [days, hours, minutes, seconds] = match.slice(1).map((part) => Number(part ?? 0));
  return ((days ?? 0) * 24 + (hours ?? 0)) * 3600 + (minutes ?? 0) * 60 + (seconds ?? 0);
}

/** Rows of `ps -o pid= -o ppid= -o pgid= -o stat= -o etime=`, without processes that have ended. */
export function parseProcessRows(output: string, nowMs: number): ProcessRow[] {
  const rows: ProcessRow[] = [];
  for (const line of output.split("\n")) {
    const [pid, ppid, pgid, state, elapsed] = line.trim().split(/\s+/);
    const seconds = parseElapsedSeconds(elapsed ?? "");
    if (seconds === null || state === undefined || state.startsWith("Z")) continue;
    rows.push({
      pid: Number(pid),
      ppid: Number(ppid),
      pgid: Number(pgid),
      startedAtMs: nowMs - seconds * 1000,
    });
  }
  return rows;
}

/** Every running process, or `null` when they cannot be listed. Command lines are never read. */
export function readProcesses(nowMs: number = Date.now()): ProcessRow[] | null {
  const args = ["-A", "-o", "pid=", "-o", "ppid=", "-o", "pgid=", "-o", "stat=", "-o", "etime="];
  const result = spawnSync("ps", args, { encoding: "utf8", timeout: PROCESS_LIST_LIMIT_MS });
  if (result.error || result.status !== 0) return null;
  const rows = parseProcessRows(String(result.stdout), nowMs);
  return rows.length > 0 ? rows : null;
}

function isSameStart(leftMs: number, rightMs: number): boolean {
  return Math.abs(leftMs - rightMs) <= START_TIME_TOLERANCE_MS;
}

/** False when the pid is free, or when it names a process that started at another time. */
export function isSameProcess(row: ProcessRow, rows: ProcessRow[]): boolean {
  const current = rows.find((candidate) => candidate.pid === row.pid);
  return current !== undefined && isSameStart(current.startedAtMs, row.startedAtMs);
}

/**
 * The command, its group when it leads one, and everything below either. Empty when the command's
 * pid has been given to another program: then its group id is not ours either.
 */
export function selectCommandProcesses(
  rows: ProcessRow[],
  command: StartedCommand,
  ownPid: number = process.pid
): ProcessRow[] {
  const holder = rows.find((row) => row.pid === command.pid);
  if (holder && !isSameStart(holder.startedAtMs, command.startedAtMs)) return [];

  const childrenOf = new Map<number, ProcessRow[]>();
  for (const row of rows) {
    childrenOf.set(row.ppid, [...(childrenOf.get(row.ppid) ?? []), row]);
  }
  const queue = rows.filter(
    (row) => row.pid === command.pid || (command.ownGroup && row.pgid === command.pid)
  );
  const selected = new Map<number, ProcessRow>();
  for (let row = queue.shift(); row; row = queue.shift()) {
    if (row.pid <= 1 || row.pid === ownPid || selected.has(row.pid)) continue;
    selected.set(row.pid, row);
    queue.push(...(childrenOf.get(row.pid) ?? []));
  }
  return [...selected.values()];
}

/** Sends a signal; false when nothing has that id. Signal 0 only asks. */
export function sendSignal(id: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(id, signal);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export interface StopCommandDeps {
  readProcesses: () => ProcessRow[] | null;
  sendSignal: (id: number, signal: NodeJS.Signals | 0) => boolean;
  sleep: (ms: number) => Promise<unknown>;
  now: () => number;
}

const defaultStopDeps: StopCommandDeps = {
  readProcesses: () => readProcesses(),
  sendSignal,
  sleep,
  now: () => performance.now(),
};

/** What a stop may signal: single processes, and the group while it is still the command's. */
interface StopTargets {
  group: number | null;
  processes: ProcessRow[];
}

function findTargets(command: StartedCommand, rows: ProcessRow[] | null): StopTargets {
  if (rows === null) {
    // Without a list only the command itself is known.
    const { pid, startedAtMs } = command;
    return command.ownGroup
      ? { group: pid, processes: [] }
      : { group: null, processes: [{ pid, ppid: 0, pgid: 0, startedAtMs }] };
  }
  const processes = selectCommandProcesses(rows, command);
  const groupIsAlive = command.ownGroup && processes.some((row) => row.pgid === command.pid);
  return { group: groupIsAlive ? command.pid : null, processes };
}

function signalTargets(
  targets: StopTargets,
  signal: NodeJS.Signals,
  send: StopCommandDeps["sendSignal"]
): void {
  if (targets.group !== null) send(-targets.group, signal);
  for (const row of targets.processes) {
    if (targets.group === null || row.pgid !== targets.group) send(row.pid, signal);
  }
}

function anyRunning(targets: StopTargets, send: StopCommandDeps["sendSignal"]): boolean {
  return (
    (targets.group !== null && send(-targets.group, 0)) ||
    targets.processes.some((row) => send(row.pid, 0))
  );
}

/**
 * SIGTERM to all of the command's processes, then SIGKILL to those that are left after the grace.
 * Returns the pids that survived both.
 */
export async function stopCommand(
  command: StartedCommand,
  limits: { graceMs?: number; killWaitMs?: number } = {},
  deps: StopCommandDeps = defaultStopDeps
): Promise<number[]> {
  // Listed before the first signal: a dead parent leaves nothing that links its children to it.
  let targets = findTargets(command, deps.readProcesses());

  const waitUntilGone = async (limitMs: number): Promise<boolean> => {
    const deadline = deps.now() + limitMs;
    while (anyRunning(targets, deps.sendSignal)) {
      if (deps.now() >= deadline) return false;
      await deps.sleep(POLL_MS);
    }
    return true;
  };
  /** What still runs: the known processes that are still the same ones, and what joined since. */
  const listAgain = (): StopTargets => {
    const rows = deps.readProcesses();
    const current = findTargets(command, rows);
    if (rows === null) return current;
    const outside = targets.processes
      .filter((row) => isSameProcess(row, rows))
      .flatMap((row) => selectCommandProcesses(rows, { ...row, ownGroup: false }));
    const processes = new Map([...current.processes, ...outside].map((row) => [row.pid, row]));
    return { group: current.group, processes: [...processes.values()] };
  };

  signalTargets(targets, "SIGTERM", deps.sendSignal);
  if (await waitUntilGone(limits.graceMs ?? STOP_GRACE_MS)) return [];

  targets = listAgain();
  signalTargets(targets, "SIGKILL", deps.sendSignal);
  if (await waitUntilGone(limits.killWaitMs ?? KILL_WAIT_MS)) return [];
  const left = listAgain();
  // A group without a list of its members still counts: something in it answered.
  if (left.processes.length === 0 && left.group !== null) return [left.group];
  return left.processes.map((row) => row.pid);
}

/** Rejection of a command that was stopped. `survivors` is empty unless SIGKILL did not end it. */
export class CommandStoppedError extends Error {
  override readonly name = "CommandStoppedError";
  constructor(
    readonly survivors: number[],
    readonly stdout: string,
    readonly stderr: string
  ) {
    super(
      survivors.length === 0
        ? "The command was stopped before it finished"
        : `The command could not be stopped; still running: ${survivors.join(", ")}`
    );
  }
}

// ---------------------------------------------------------------------------
// Commands of a process that a signal ends
// ---------------------------------------------------------------------------

const runningCommands = new Map<number, StartedCommand>();
const ENDING_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
type EndingSignal = (typeof ENDING_SIGNALS)[number];

/** Without `await`: a signal handler that ends the process cannot wait for a promise. */
function stopRunningCommandsNow(): void {
  const rows = readProcesses();
  const targets = [...runningCommands.values()].map((command) => findTargets(command, rows));
  runningCommands.clear();
  for (const target of targets) signalTargets(target, "SIGTERM", sendSignal);

  const pause = new Int32Array(new SharedArrayBuffer(4));
  const deadline = performance.now() + EXIT_GRACE_MS;
  while (targets.some((target) => anyRunning(target, sendSignal)) && performance.now() < deadline) {
    Atomics.wait(pause, 0, 0, POLL_MS);
  }
  for (const target of targets) signalTargets(target, "SIGKILL", sendSignal);
}

const onEndingSignal: Record<EndingSignal, () => void> = {
  SIGINT: () => endBySignal("SIGINT"),
  SIGTERM: () => endBySignal("SIGTERM"),
  SIGHUP: () => endBySignal("SIGHUP"),
};

/**
 * Somebody ends a command line tool, for example with Ctrl-C, and means what it was doing too. A
 * process with a handler of its own, like the MCP server, decides itself what the signal means.
 */
function endBySignal(signal: EndingSignal): void {
  if (process.listenerCount(signal) > 1) return;
  stopRunningCommandsNow();
  forgetSignalHandlers();
  process.kill(process.pid, signal);
}

function forgetSignalHandlers(): void {
  for (const signal of ENDING_SIGNALS) process.removeListener(signal, onEndingSignal[signal]);
}

function trackCommand(command: StartedCommand): () => void {
  if (runningCommands.size === 0) {
    for (const signal of ENDING_SIGNALS) process.on(signal, onEndingSignal[signal]);
  }
  runningCommands.set(command.pid, command);
  return () => {
    if (runningCommands.delete(command.pid) && runningCommands.size === 0) forgetSignalHandlers();
  };
}

// ---------------------------------------------------------------------------
// Running
// ---------------------------------------------------------------------------

export interface StoppableCommandOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Stops the command and everything it started. */
  stopSignal: AbortSignal;
  /** Called at once after the start, before anything else can run. */
  onStart?: (command: StartedCommand) => void;
  /** Defaults to true, unless this process has a terminal. */
  ownGroup?: boolean;
  graceMs?: number;
}

/**
 * A file without a name for one output stream. A pipe would lose its reader when this process ends,
 * and then every later `echo` of the command fails, and a hook with it.
 */
function openOutput(): { fd: number; finish: () => string } {
  const path = join(tmpdir(), `minsky-command-${randomUUID()}`);
  const fd = openSync(path, "wx+", 0o600);
  unlinkSync(path);
  return {
    fd,
    /** Its end, which is where a failing command says why. */
    finish: () => {
      const size = fstatSync(fd).size;
      const tail = Buffer.alloc(Math.min(size, MAX_OUTPUT_BYTES));
      readSync(fd, tail, 0, tail.length, size - tail.length);
      closeSync(fd);
      return tail.toString("utf8");
    },
  };
}

/**
 * Runs `command` in a shell. Resolves and rejects like `exec`, and rejects with
 * {@link CommandStoppedError} when `stopSignal` fired first. A signal that has fired already starts
 * nothing.
 *
 * When this process exits while the command runs, the command goes on and can finish.
 */
export function runStoppableCommand(
  command: string,
  options: StoppableCommandOptions
): Promise<{ stdout: string; stderr: string }> {
  const { stopSignal } = options;
  if (stopSignal.aborted) return Promise.reject(new CommandStoppedError([], "", ""));

  const hasTerminal = Boolean(process.stdin.isTTY || process.stdout.isTTY || process.stderr.isTTY);
  const ownGroup = options.ownGroup ?? !hasTerminal;

  return new Promise((resolve, reject) => {
    const startedAtMs = Date.now();
    const stdout = openOutput();
    const stderr = openOutput();
    const finishOutput = () => ({ stdout: stdout.finish(), stderr: stderr.finish() });
    const child = spawn(command, {
      shell: true,
      detached: ownGroup,
      stdio: ["ignore", stdout.fd, stderr.fd],
      ...(options.cwd ? { cwd: options.cwd } : {}),
      ...(options.env ? { env: options.env } : {}),
    });
    let untrack = () => {};
    let stopping = false;
    let settled = false;

    const onStop = (): void => {
      if (child.pid === undefined) return;
      stopping = true;
      void stopCommand(
        { pid: child.pid, startedAtMs, ownGroup },
        { graceMs: options.graceMs }
      ).then((survivors) => {
        untrack();
        const output = finishOutput();
        reject(new CommandStoppedError(survivors, output.stdout, output.stderr));
      }, reject);
    };
    const settle = (finish: () => void): void => {
      // While it is being stopped, the command's own end says nothing about what it started. A
      // command that could not be started reports an error and then its end.
      if (stopping || settled) return;
      settled = true;
      stopSignal.removeEventListener("abort", onStop);
      untrack();
      finish();
    };

    child.on("error", (error) =>
      settle(() => {
        finishOutput();
        reject(error);
      })
    );
    child.on("close", (code, signal) =>
      settle(() => {
        const output = finishOutput();
        if (code === 0) return resolve(output);
        const failure = new Error(`Command failed: ${command}\n${output.stderr}`);
        reject(Object.assign(failure, { code, signal, killed: false, cmd: command, ...output }));
      })
    );

    if (child.pid === undefined) return;
    const started: StartedCommand = { pid: child.pid, startedAtMs, ownGroup };
    untrack = trackCommand(started);
    stopSignal.addEventListener("abort", onStop, { once: true });
    options.onStart?.(started);
  });
}
