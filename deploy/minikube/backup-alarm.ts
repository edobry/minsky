#!/usr/bin/env bun
/**
 * Tell the phone when the database backup stops working (mt#5995).
 *
 * The backup writes what is wrong into `<home>/backup/state/status.json` (BACKUP.md). A Mac
 * job, installed with the cluster's other jobs, runs `look` once a minute. It reads that file
 * and sends one message when trouble lasts, and one when it is over. It needs neither Minsky,
 * nor Cockpit, nor a database.
 *
 * The message goes out the way `principal.notify` sends it, in a process of its own (`send`)
 * so that a hung read of the token or a hung connection can be ended.
 *
 *   look  <home> [--stand-in FILE]          one look, what the job runs
 *   send                                    one message from stdin to the phone
 *   check                                   can the phone be reached? Sends nothing
 */
import { existsSync } from "node:fs";
import { appendFile, mkdir, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { safeTruncate } from "../../packages/shared/src/safe-truncate";

export const SECOND = 1000;
export const MINUTE = 60 * SECOND;

/** The cluster that holds Minsky's data. Any other is a rehearsal. */
export const PRODUCTION = "local-minsky";
/** Seconds between two looks. */
export const INTERVAL = 60;
/** A status older than this means that nobody checks the backup any more (BACKUP.md). */
const STALE = 2 * MINUTE;
/**
 * Looks before a message, on top of the backup's own waiting. Five minutes cover a restart of
 * Docker. The same number of good looks in a row ends the episode.
 */
export const LOOKS = 5;
/** Until the backup has been fine once. Its first full backup takes a while. */
const FIRST = 30;
/** A longer pause between two looks means the Mac slept. */
export const SLEPT = 3 * INTERVAL * SECOND;
/** Longest pause between two attempts to deliver. */
const RETRY = 10 * MINUTE;
/** Messages that may wait for the phone: two episodes, each with its end. */
export const WAITING = 4;
const SEND_TIMEOUT = 60 * SECOND;
const LONGEST = 600;

export type Message = { title: string; message: string };

/** What `deliver` needs of a job's state. */
export type Outbox = { outbox: Message[]; tries: number; triedAt: number };

export type AlarmState = Outbox & {
  /** Looks with trouble, less the good ones in between. */
  bad: number;
  /** Good looks in a row. */
  good: number;
  since: number | null;
  alarmed: boolean;
  /** The backup has written a status. Before that there is nothing to watch. */
  started: boolean;
  /** The backup has been fine for a while, not just not yet found at fault. */
  worked: boolean;
  seen: number | null;
};

const BROKEN = "Minsky: the database backup is not working";

export const FRESH: AlarmState = {
  bad: 0,
  good: 0,
  since: null,
  alarmed: false,
  started: false,
  worked: false,
  seen: null,
  outbox: [],
  tries: 0,
  triedAt: 0,
};

export const clock = (ms: number) =>
  new Date(ms).toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZoneName: "short",
  });

/** What is wrong with the backup, in words, or null. */
export function trouble(status: unknown, nowMs: number): string | null {
  const { at, warnings } = (status ?? {}) as { at?: unknown; warnings?: unknown };
  if (typeof at !== "number" || !Array.isArray(warnings))
    return "The backup's status file cannot be read, so nobody knows whether anything is backed up. Docker or the backup may not be running.";
  if (nowMs - at > STALE)
    return `The backup check has written nothing since ${clock(at)}. Docker or the backup may be down, so later changes may not be backed up.`;
  if (!warnings.length) return null;
  // The backup writes its times in UTC. A message uses one kind of time, the Mac's.
  const text = warnings
    .join(" ")
    .replace(/(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) UTC/g, (_, day, time) =>
      clock(Date.parse(`${day}T${time}Z`))
    );
  return text.length > LONGEST ? `${safeTruncate(text, LONGEST - 3, "head")}...` : text;
}

/** Take one look into account. A message that becomes due is put into the outbox. */
export function note(before: AlarmState, wrong: string | null, nowMs: number): AlarmState {
  const state = { ...before, outbox: [...before.outbox], seen: nowMs };
  // Looks from before a sleep say nothing about now. A reported problem stays reported.
  if (before.seen !== null && nowMs - before.seen > SLEPT) {
    state.good = 0;
    if (!state.alarmed) Object.assign(state, { bad: 0, since: null });
  }
  const queue = (message: Message) => {
    state.outbox.push(message);
    // A whole episode goes. A recovery whose alarm has already left stays.
    if (state.outbox.length > WAITING)
      state.outbox.splice(state.outbox[0]?.title === BROKEN ? 0 : 1, 2);
  };

  if (wrong !== null) {
    state.good = 0;
    state.bad += 1;
    state.since ??= nowMs;
    if (!state.alarmed && state.bad >= (state.worked ? LOOKS : FIRST)) {
      state.alarmed = true;
      queue({
        title: BROKEN,
        message: `Since ${clock(state.since)}. ${wrong}\n\nThis warning is about the backup. A backup problem alone does not stop the database.`,
      });
    }
    return state;
  }

  state.good += 1;
  // A new backup warns only after some looks of its own. One quiet status proves nothing.
  if (state.good >= LOOKS) state.worked = true;
  state.bad = Math.max(0, state.bad - 1);
  if (state.alarmed && state.good >= LOOKS) {
    queue({
      title: "Minsky: the database backup works again",
      message: `It was not working from ${clock(state.since ?? nowMs)} to ${clock(nowMs)}.`,
    });
    Object.assign(state, { alarmed: false, bad: 0 });
  }
  if (!state.alarmed && state.bad === 0) state.since = null;
  return state;
}

/**
 * Send the oldest waiting message, if it is time. The attempt is written down first: a message
 * that cannot be recorded is not sent, because it would be sent again every minute. A send that
 * is not confirmed is repeated, so a message can arrive twice.
 */
export async function deliver<State extends Outbox>(
  state: State,
  nowMs: number,
  send: (message: Message) => Promise<boolean>,
  keep: (state: State) => Promise<boolean>
): Promise<State> {
  const [next, ...rest] = state.outbox;
  const pause = state.tries ? Math.min(MINUTE * 2 ** (state.tries - 1), RETRY) : 0;
  if (!next || nowMs - state.triedAt < pause) return state;
  const trying = { ...state, tries: state.tries + 1, triedAt: nowMs };
  if (!(await keep(trying))) return state;
  if (!(await send(next))) return trying;
  const sent = { ...trying, outbox: rest, tries: 0, triedAt: 0 };
  await keep(sent);
  return sent;
}

/**
 * A Mac job that runs `look` of `script` once a minute, in the shape `jobs.ts` installs. Only
 * the production cluster reaches the phone. A rehearsal writes its messages into its log folder.
 */
export const lookJob = (
  label: string,
  script: string,
  s: { home: string; profile: string },
  args: string[] = [],
  needs: string[] = []
) => {
  const tools = [process.execPath, Bun.which("pulumi"), ...needs.map((tool) => Bun.which(tool))];
  const folders = tools.flatMap((tool) => (tool ? [dirname(tool)] : []));
  const standIn = join(s.home, "logs", "phone-stand-in.jsonl");
  return {
    label,
    program: [
      process.execPath,
      "--no-env-file",
      script,
      "look",
      s.home,
      ...args,
      ...(s.profile === PRODUCTION ? [] : ["--stand-in", standIn]),
    ],
    everySeconds: INTERVAL,
    environment: {
      PATH: [...new Set([...folders, "/usr/bin", "/bin"])].join(":"),
      HOME: homedir(),
    },
  };
};

export const backupAlarmJob = (s: { home: string; profile: string }) =>
  lookJob("dev.minsky.backup-alarm", import.meta.path, s);

/** One line into the job's log. */
export const say = (line: string) => process.stdout.write(`${new Date().toISOString()} ${line}\n`);

export const readJson = (path: string): Promise<unknown> =>
  Bun.file(path)
    .json()
    .catch(() => undefined);

/** Writes a job's state. The new file is written beside the old one first. */
export const keeper =
  <State>(stateFile: string) =>
  async (state: State) => {
    try {
      await writeFile(`${stateFile}.new`, JSON.stringify(state));
      await rename(`${stateFile}.new`, stateFile);
      return true;
    } catch (error) {
      say(`The state could not be written: ${error instanceof Error ? error.message : error}`);
      return false;
    }
  };

/** Sends one message: into the stand-in file, or to the phone in a process of its own. */
export const sender = (standIn: string | undefined) => async (message: Message) => {
  let delivered: boolean;
  if (standIn) {
    await appendFile(standIn, `${JSON.stringify(message)}\n`);
    delivered = true;
  } else {
    const child = Bun.spawn([process.execPath, "--no-env-file", import.meta.path, "send"], {
      stdin: new Blob([JSON.stringify(message)]),
      stdout: "inherit",
      stderr: "ignore",
      timeout: SEND_TIMEOUT,
      killSignal: "SIGKILL",
    });
    delivered = (await child.exited) === 0;
  }
  say(`${delivered ? "Sent" : "Not sent, will try again"}: ${message.title}`);
  return delivered;
};

// Everything below only runs as a program.

/** The path `principal.notify` takes, with a time limit on the connection. */
async function channel() {
  // The token is read through the checkout's `infra/` folder, and a job starts in `/`.
  process.chdir(resolve(import.meta.dir, "../.."));
  const notify = await import("../../packages/domain/src/notify/principal-channel");
  const real = notify.createRealPrincipalChannelDeps();
  const deps: typeof real = {
    ...real,
    fetchFn: (url, init) =>
      real.fetchFn(url, { ...init, signal: AbortSignal.timeout(20 * SECOND) }),
  };
  return { ...notify, deps };
}

async function sendToPhone(): Promise<number> {
  const { notifyPrincipal, deps } = await channel();
  const message = (await Bun.stdin.json()) as Message;
  const result = await notifyPrincipal({ ...message, deps });
  if (result.delivered) return 0;
  // Only the kind of failure. The detail of a failed request can name its address.
  process.stdout.write(`${result.reason}\n`);
  return 1;
}

async function check(): Promise<number> {
  const { resolvePrincipalChannel, deps } = await channel();
  const resolution = await resolvePrincipalChannel(deps);
  process.stdout.write(`${resolution.configured ? "ready" : "not ready"}\n`);
  return resolution.configured ? 0 : 1;
}

async function look(home: string, standIn: string | undefined) {
  const statusFile = join(home, "backup", "state", "status.json");
  const directory = join(home, "alarm");
  const stateFile = join(directory, "state.json");
  const keep = keeper<AlarmState>(stateFile);
  const send = sender(standIn);

  const stored = (await readJson(stateFile)) as Partial<AlarmState> | undefined;
  const before = { ...FRESH, ...stored };
  // Before the backup has ever run, the job does nothing.
  if (!before.started && !existsSync(statusFile)) return;
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const now = Date.now();
  const state = note({ ...before, started: true }, trouble(await readJson(statusFile), now), now);
  await keep(state);
  await deliver(state, now, send, keep);
}

if (import.meta.main) {
  const [command, ...args] = Bun.argv.slice(2);
  if (command === "look" && args[0])
    await look(args[0], args[1] === "--stand-in" ? args[2] : undefined);
  else if (command === "send") process.exit(await sendToPhone());
  else if (command === "check") process.exit(await check());
  else throw Error("Use look <home>, send or check");
}
