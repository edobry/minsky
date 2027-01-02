/**
 * Starting and ending the process of one reply (mt#7117). The process is told apart by its pid and
 * the time it started, because a pid is given to another program sooner or later.
 */
import { closeSync, constants, openSync, readFileSync, writeSync } from "node:fs";
import { safeTruncate } from "@minsky/shared/safe-truncate";
import type { ReplyFiles } from "./claude-reply-folder";
import { readPidPresence } from "./process-identity";

/**
 * Runs before Claude in the same process, so its pid is Claude's. It writes down who it is and
 * only then becomes Claude. The hard link works for one process: a second start of the same reply,
 * or one that was given up, ends here. The file mode is set in a subshell, since Claude and its
 * commands would inherit it. `ps` runs in UTC because its start time has no time zone.
 */
const RECORD_THEN_RUN = `
( umask 077; echo "$$ $(LC_ALL=C TZ=UTC /bin/ps -o lstart= -p $$)" > "$1/pid.$$" ) &&
  /bin/ln "$1/pid.$$" "$1/pid" || exit 75
/bin/rm -f "$1/pid.$$"
shift
exec "$@"
`;

export interface ReplyCommand {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

export function startReplyProcess(
  files: ReplyFiles,
  { command, args, cwd, env }: ReplyCommand
): void {
  // Opened for reading and writing, so that Claude itself keeps the pipe open when we are gone.
  const input = openSync(files.path("in"), constants.O_RDWR | constants.O_NONBLOCK);
  const output = openSync(files.path("out.jsonl"), "a", 0o600);
  const errors = openSync(files.path("err.txt"), "a", 0o600);
  try {
    const stdio: [number, number, number] = [input, output, errors];
    // In a group of its own, so that a signal to the Cockpit's group does not reach it. The option
    // exists in Bun, but not in the types this project has, hence the variable.
    const options = { cwd, env, stdio, detached: true };
    Bun.spawn(
      ["/bin/sh", "-c", RECORD_THEN_RUN, "sh", files.dir, command, ...args],
      options
    ).unref();
  } finally {
    for (const fd of [input, output, errors]) closeSync(fd);
  }
}

interface ProcessRow {
  pid: number;
  parent: number;
  group: number;
  startedAt: string;
}

async function listProcesses(): Promise<ProcessRow[]> {
  const ps = Bun.spawn(["/bin/ps", "-axo", "pid=,ppid=,pgid=,lstart="], {
    env: { LC_ALL: "C", TZ: "UTC" },
    stdout: "pipe",
    stderr: "ignore",
    timeout: 5000,
  });
  const text = await new Response(ps.stdout).text();
  if ((await ps.exited) !== 0) throw new Error("ps could not list the processes");
  return text.split("\n").flatMap((line) => {
    const [pid, parent, group, ...started] = line.trim().split(/\s+/);
    if (!pid || started.length === 0) return [];
    return [
      {
        pid: Number(pid),
        parent: Number(parent),
        group: Number(group),
        startedAt: started.join(" "),
      },
    ];
  });
}

export function isPresent(pid: number): boolean {
  return pid > 0 && readPidPresence(pid) !== "absent";
}

export interface ProcessIdentity {
  pid: number;
  startedAt: string;
}

export async function identityOf(pid: number): Promise<ProcessIdentity | null> {
  return (await listProcesses()).find((candidate) => candidate.pid === pid) ?? null;
}

/** Whether this very process still runs. Throws when that cannot be found out. */
export async function isSameProcess(identity: ProcessIdentity): Promise<boolean> {
  if (!isPresent(identity.pid)) return false;
  const row = await identityOf(identity.pid);
  return row !== null && (!identity.startedAt || row.startedAt === identity.startedAt);
}

function send(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch {
    // intentional-swallow: it ended by itself between the look and the signal
  }
}

async function gone(processes: ProcessIdentity[], ms: number): Promise<ProcessIdentity[]> {
  const until = Date.now() + ms;
  let left = processes.filter(({ pid }) => isPresent(pid));
  while (left.length > 0 && Date.now() < until) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    left = left.filter(({ pid }) => isPresent(pid));
  }
  return left;
}

/**
 * End the process of a reply and everything it started that is still below it. Claude gets the
 * signal alone and first: it ends its own commands, and it saves the conversation.
 */
export async function endReplyProcess(identity: ProcessIdentity, graceMs = 3000): Promise<void> {
  const before = await listProcesses();
  const root = before.find((row) => row.pid === identity.pid);
  if (!root || (identity.startedAt && root.startedAt !== identity.startedAt)) return;

  const family = [root];
  for (const member of family) {
    family.push(...before.filter((row) => row.parent === member.pid && !family.includes(row)));
  }
  family.push(...before.filter((row) => row.group === root.pid && !family.includes(row)));

  send(root.pid, "SIGTERM");
  if ((await gone([root], graceMs)).length > 0) send(root.pid, "SIGKILL");
  // Tool servers end when Claude closes their input. What does not is ended here.
  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    if ((await gone(family, 1000)).length === 0) return;
    const now = await listProcesses();
    for (const member of family) {
      if (now.some((row) => row.pid === member.pid && row.startedAt === member.startedAt)) {
        send(member.pid, signal);
      }
    }
  }
}

/** Write what fits now. A pipe that is full, or that nobody reads any more, takes nothing. */
function writeToPipe(files: ReplyFiles, bytes: Uint8Array): number {
  const fd = openSync(files.path("in"), constants.O_RDWR | constants.O_NONBLOCK);
  let written = 0;
  try {
    while (written < bytes.length) written += writeSync(fd, bytes, written);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EAGAIN") throw err;
  } finally {
    closeSync(fd);
  }
  return written;
}

/** One input line, written as the pipe takes it. */
export class PipeWrite {
  private rest: Uint8Array;

  constructor(line: string) {
    this.rest = new TextEncoder().encode(`${line}\n`);
  }

  /** True once all of it is written. */
  advance(files: ReplyFiles): boolean {
    this.rest = this.rest.subarray(writeToPipe(files, this.rest));
    return this.rest.length === 0;
  }
}

export function sendInterrupt(files: ReplyFiles): void {
  const request = { subtype: "interrupt" };
  new PipeWrite(JSON.stringify({ type: "control_request", request_id: "stop", request })).advance(
    files
  );
}

/** The end of what Claude wrote as errors, for a message to the person. */
export function lastErrors(files: ReplyFiles): string {
  try {
    const text = safeTruncate((readFileSync(files.path("err.txt"), "utf8") as string).trim(), 2000);
    return text ? ` It said: ${text}` : "";
  } catch {
    // intentional-swallow: without the file there is nothing to add to the message
    return "";
  }
}
