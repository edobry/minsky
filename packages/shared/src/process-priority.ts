/**
 * Does macOS run this process, and the commands it starts, slower than normal programs?
 *
 * A launch entry without `ProcessType` `Interactive` makes macOS hold its program, and every
 * process that program starts, at a low priority. On a quiet Mac that costs almost nothing. On a
 * busy one the same command took 87 s instead of 3 s, and it looks exactly like a busy machine.
 * Only the priority itself tells the two apart, so this reads it.
 *
 * A freshly started command decides, not the process's own value: macOS lowers the momentary value
 * of a process that uses much CPU, so a normal but busy process shows 27 or 30 now and then. A new
 * command has used none, and inherits exactly the limit in question.
 */

import { execFile, execFileSync } from "child_process";

/** What macOS gives a program started from a shell or opened normally. */
export const NORMAL_PRIORITY = 31;

/** Far above the longest reading seen under load (0.6 s). A stuck `ps` is no reading. */
const PS_TIMEOUT_MS = 10_000;

export interface PriorityReading {
  state: "normal" | "low";
  /** This process, at this moment. Shown, not judged. */
  ownPriority: number;
  /** A command started a moment ago. Decides `state`. */
  commandPriority: number;
  normalPriority: number;
  checkedAt: string;
}

export interface Priorities {
  own: number;
  command: number;
}

/** Find this process and the command in the output of `ps -o pid= -o pri=`. */
export function parsePriorities(stdout: string, ownPid: number): Priorities | undefined {
  let own: number | undefined;
  let command: number | undefined;
  for (const line of stdout.split("\n")) {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s*$/);
    if (!match) continue;
    if (Number(match[1]) === ownPid) own = Number(match[2]);
    else command = Number(match[2]);
  }
  return own === undefined || command === undefined ? undefined : { own, command };
}

export function assessPriority(
  priorities: Priorities | undefined,
  checkedAt: string
): PriorityReading | undefined {
  if (!priorities) return undefined;
  return {
    state: priorities.command < NORMAL_PRIORITY ? "low" : "normal",
    ownPriority: priorities.own,
    commandPriority: priorities.command,
    normalPriority: NORMAL_PRIORITY,
    checkedAt,
  };
}

/** One or two sentences for a person or an agent who sees slow commands. */
export function describeLowPriority(reading: PriorityReading): string {
  return (
    `macOS runs commands started here at priority ${reading.commandPriority}, normal programs ` +
    `have ${reading.normalPriority}. On a busy Mac they take many times longer than in a normal ` +
    `shell. The usual cause is a launch entry without ProcessType Interactive.`
  );
}

/** The reading as a health or debug output shows it: with a sentence when it is low. */
export type ReportedPriority = PriorityReading & { hint?: string };

export function reportPriority(reading: PriorityReading): ReportedPriority {
  return reading.state === "low" ? { ...reading, hint: describeLowPriority(reading) } : reading;
}

/**
 * The shell is the freshly started command. The `:` after `ps` keeps the shell alive as its own
 * process: without it the shell would turn into `ps` and still be measured, but only by luck.
 */
const PS_ARGS = (pid: number): string[] => [
  "-c",
  '/bin/ps -o pid= -o pri= -p "$1,$$"; :',
  "sh",
  String(pid),
];

interface CommonDeps {
  platform?: string;
  pid?: number;
  nowIso?: string;
}

export interface ReadPriorityDeps extends CommonDeps {
  list?: (pid: number) => Promise<string>;
}

export interface ReadPrioritySyncDeps extends CommonDeps {
  list?: (pid: number) => string;
}

function listPriorities(pid: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("/bin/sh", PS_ARGS(pid), { timeout: PS_TIMEOUT_MS }, (error, stdout) =>
      error ? reject(error) : resolve(String(stdout))
    );
  });
}

function listPrioritiesSync(pid: number): string {
  return String(execFileSync("/bin/sh", PS_ARGS(pid), { timeout: PS_TIMEOUT_MS }));
}

/** Undefined when the priority is not known: not macOS, or `ps` gave no answer. */
export async function readProcessPriority(
  deps: ReadPriorityDeps = {}
): Promise<PriorityReading | undefined> {
  if ((deps.platform ?? process.platform) !== "darwin") return undefined;
  const pid = deps.pid ?? process.pid;
  try {
    const stdout = await (deps.list ?? listPriorities)(pid);
    return assessPriority(parsePriorities(stdout, pid), deps.nowIso ?? new Date().toISOString());
  } catch {
    // intentional-swallow: no answer is an unknown priority, which every caller shows as absent.
    return undefined;
  }
}

/** For a short-lived process that has nothing else to do, such as a commit hook. */
export function readProcessPrioritySync(
  deps: ReadPrioritySyncDeps = {}
): PriorityReading | undefined {
  if ((deps.platform ?? process.platform) !== "darwin") return undefined;
  const pid = deps.pid ?? process.pid;
  try {
    const stdout = (deps.list ?? listPrioritiesSync)(pid);
    return assessPriority(parsePriorities(stdout, pid), deps.nowIso ?? new Date().toISOString());
  } catch {
    // intentional-swallow: see readProcessPriority.
    return undefined;
  }
}
