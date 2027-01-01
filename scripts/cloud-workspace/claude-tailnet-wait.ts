#!/usr/bin/env bun
/**
 * Keep the one-time key while the cloud environment does not allow a host that
 * the join needs, and join as soon as it does.
 *
 *   claude-tailnet-wait.ts hold                 one JSON line on stdin
 *   claude-tailnet-wait.ts status --wait 100    one sentence about it
 *
 * The hooks of the machine start `hold` in a session of its own, so it does not
 * end with the hook or with Claude's turn. The key arrives on stdin and is in no
 * argument and no child's environment. A machine that sleeps loses the process, so
 * the request is also kept in `wait-request.json`, from which `status --wait` starts
 * it again; that is acceptable because the machine's own transcript already holds the
 * message with this key, for the same user and the same 15 minutes. The join itself
 * writes the key to a private file for as long as it runs, as every join does.
 *
 * In the state folder: `wait-request.json` (the request with the key, gone when no
 * `hold` has use for it), and without the key `wait-status.json` (the state, the
 * blocked hosts and one sentence), `wait-holder` (the mark and process id of the
 * current `hold`) and `hosts-proposed.json` (the hosts that Claude was asked to
 * propose).
 */

import { randomBytes } from "node:crypto";
import { join } from "node:path";

import {
  FIXED_HOSTS,
  cockpitAddress,
  isRelayHost,
  proposalText,
} from "../../packages/domain/src/session/cloud/environment-hosts";
import {
  readCloudMessage,
  usableExpiry,
  writeJoinMessage,
} from "../../packages/domain/src/session/cloud/join-message";
import {
  blockedHostsOf,
  isTailnetRunning,
  joinTailnet,
  nameTailnetMachine,
  realTailnetDeps,
  type TailnetDeps,
} from "./claude-tailnet";

export const CHECK_EVERY_MS = 10_000;
/** From the start of `hold`, where the request does not say when the key ends. */
export const HOLD_LIMIT_MS = 14 * 60_000;
/** How long a hook waits to see that the program it started runs. */
export const HOLD_START_LIMIT_MS = 5_000;
const HOLD_START_POLL_MS = 200;
const LOCK_WAIT_MS = 10_000;
const STATUS_POLL_MS = 2_000;
/** A `hold` that is this long past its end without a word was ended from outside. */
const SILENT_AFTER_MS = 5 * 60_000;
const STDIN_LIMIT_MS = 10_000;
export const MAX_STATUS_WAIT_SECONDS = 600;

export const NOTHING_WAITING =
  "Nothing on this machine is waiting for the environment to allow a host.";
export const ENDED_SENTENCE =
  "The key's time is over and this machine did not join, so live Minsky is not available yet. " +
  "If you have the tool session_tailnet_key, call it once more now: the hosts that the user " +
  "has allowed stay allowed. Without it, `connect-claude.ts resume` on the Mac brings a new key.";
export const NOT_STARTED_SENTENCE =
  "The program that keeps the key could not be started, so this machine will not join by itself.";
const JOINING_SENTENCE = "This machine is joining the private Tailnet.";

export interface HoldRequest {
  key: string;
  suffix: string;
  /** Every host that the join needs. */
  hosts: string[];
  cockpitUrl?: string;
  /** When the key ends, as Tailscale words it. */
  expires?: string;
  /** What `hold` writes to `wait-holder` to show that it runs. */
  mark?: string;
}

const MARK = /^[0-9a-f]{16}$/;

const WAIT_STATES = ["waiting", "connected", "failed", "ended"] as const;

export interface WaitStatus {
  state: (typeof WAIT_STATES)[number];
  blockedHosts: string[];
  sentence: string;
  /** When the `hold` behind this status gives up, in milliseconds. */
  until: number;
  cockpitUrl?: string;
}

const statusPath = (deps: TailnetDeps) => join(deps.stateDir, "wait-status.json");
const holderPath = (deps: TailnetDeps) => join(deps.stateDir, "wait-holder");
const proposedPath = (deps: TailnetDeps) => join(deps.stateDir, "hosts-proposed.json");
const requestPath = (deps: TailnetDeps) => join(deps.stateDir, "wait-request.json");

/** A reader sees the old text or the new one, never a half of either. */
function replaceFile(deps: TailnetDeps, path: string, text: string): void {
  deps.files.makePrivateDir(deps.stateDir);
  const next = `${path}.${randomBytes(4).toString("hex")}`;
  deps.files.writePrivate(next, text);
  deps.files.rename(next, path);
}

const isKnownHost = (value: unknown): value is string =>
  isRelayHost(value) || FIXED_HOSTS.some((fixed) => fixed.host === value);

const knownHosts = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter(isKnownHost) : [];

function jsonOf(text: string | null) {
  try {
    return JSON.parse(text ?? "");
  } catch {
    // intentional-swallow: a file that is not there or not JSON says nothing.
    return null;
  }
}

/** Null when there is no status, or one that is not in the form written here. */
export function readStatus(deps: TailnetDeps): WaitStatus | null {
  const { state, blockedHosts, sentence, until, cockpitUrl } =
    jsonOf(deps.files.read(statusPath(deps))) ?? {};
  const known = WAIT_STATES.find((name) => name === state);
  if (known === undefined || typeof sentence !== "string" || typeof until !== "number") return null;
  return {
    state: known,
    blockedHosts: knownHosts(blockedHosts),
    sentence,
    until,
    cockpitUrl: cockpitAddress(cockpitUrl),
  };
}

const writeStatus = (deps: TailnetDeps, status: WaitStatus): void =>
  replaceFile(deps, statusPath(deps), JSON.stringify(status));

/** When a wait that begins now gives up: at the key's end, if the request names it. */
function endOfWait(deps: TailnetDeps, request: HoldRequest): number {
  const expires = usableExpiry(request.expires, deps.now());
  return expires === undefined ? deps.now() + HOLD_LIMIT_MS : Date.parse(expires);
}

const waitingSentence = (blockedHosts: readonly string[]) =>
  blockedHosts.length > 0
    ? `This machine waits for its environment to allow ${blockedHosts.join(", ")}.`
    : JOINING_SENTENCE;

const readStoredRequest = (deps: TailnetDeps): HoldRequest | null =>
  readHoldRequest(deps.files.read(requestPath(deps)) ?? "", deps.now());

const removeRequest = (deps: TailnetDeps): void => deps.files.remove(requestPath(deps));

/** Forget what an earlier `hold` reported: a later join got past the check of the hosts. */
export function clearWaiting(deps: TailnetDeps): void {
  deps.files.remove(statusPath(deps));
  removeRequest(deps);
}

/** The words of a `hold` in `/proc/<pid>/cmdline`, each ended by a NUL. */
const HOLD_WORDS = /claude-tailnet-wait\.ts\0hold(?:\0|$)/;

/**
 * Whether the `hold` named in `wait-holder` runs. A sleeping machine loses the process
 * and keeps the file, and another program can have the process id by now.
 */
function isHoldRunning(deps: TailnetDeps): boolean {
  const [, pid = ""] = (deps.files.read(holderPath(deps)) ?? "").split(" ");
  return /^\d+$/.test(pid) && HOLD_WORDS.test(deps.files.read(`/proc/${pid}/cmdline`) ?? "");
}

/** Start `hold` with the request on its stdin. */
export type StartHold = (line: string, env: TailnetDeps["env"]) => unknown;

const HOLD_COMMAND = ["setsid", process.execPath, import.meta.path, "hold"];

/** In a session of its own, so the end of the hook does not end it. */
export async function spawnHold(
  line: string,
  env: TailnetDeps["env"],
  command: string[] = HOLD_COMMAND
) {
  const childEnv = { ...env };
  delete childEnv["TS_AUTHKEY"];
  const child = Bun.spawn(command, {
    stdin: "pipe",
    stdout: "ignore",
    stderr: "ignore",
    env: childEnv,
  });
  child.stdin.write(`${line}\n`);
  await child.stdin.end();
  child.unref();
  return child;
}

/** True once `hold` has written `mark`, waiting at most `HOLD_START_LIMIT_MS`. */
async function holdRuns(deps: TailnetDeps, mark: string): Promise<boolean> {
  const deadline = deps.now() + HOLD_START_LIMIT_MS;
  for (;;) {
    if (deps.files.read(holderPath(deps))?.split(" ")[0] === mark) return true;
    const left = deadline - deps.now();
    if (left <= 0) return false;
    await deps.sleep(Math.min(HOLD_START_POLL_MS, left));
  }
}

/** Start `hold` with `request` and see that it runs. Never throws. */
async function launch(
  deps: TailnetDeps,
  request: HoldRequest,
  startHold: StartHold
): Promise<boolean> {
  const mark = randomBytes(8).toString("hex");
  const { key, suffix, hosts, cockpitUrl, expires } = request;
  try {
    await startHold(JSON.stringify({ key, suffix, hosts, cockpitUrl, expires, mark }), deps.env);
    return await holdRuns(deps, mark);
  } catch {
    // intentional-swallow: the caller says it in fixed words, because the request holds the key.
    return false;
  }
}

/** Put on record that no `hold` could be started, and drop the request it would have had. */
function notStarted(deps: TailnetDeps, status: WaitStatus): void {
  removeRequest(deps);
  writeStatus(deps, { ...status, state: "failed", sentence: NOT_STARTED_SENTENCE });
}

/**
 * For the hook that found hosts blocked: put them on record, so that the message
 * which gives Claude a turn finds them, keep the request for a later start, start the
 * program that keeps the key, and see that it runs.
 */
export async function startWaiting(
  deps: TailnetDeps,
  request: HoldRequest,
  blockedHosts: string[],
  startHold: StartHold = spawnHold
): Promise<void> {
  const status: WaitStatus = {
    state: "waiting",
    blockedHosts,
    sentence: waitingSentence(blockedHosts),
    until: endOfWait(deps, request),
    cockpitUrl: cockpitAddress(request.cockpitUrl),
  };
  writeStatus(deps, status);
  // With the end of this wait, so that a later start does not count from its own time.
  const { key, suffix, hosts, cockpitUrl } = request;
  const expires = new Date(status.until).toISOString();
  replaceFile(deps, requestPath(deps), JSON.stringify({ key, suffix, hosts, cockpitUrl, expires }));
  if (!(await launch(deps, request, startHold))) notStarted(deps, status);
}

/**
 * The text that asks Claude to propose the blocked hosts on record, once. Null
 * when none are on record, or these same hosts were proposed before.
 */
export function takeProposal(deps: TailnetDeps): string | null {
  const status = readStatus(deps);
  if (status === null || status.state === "connected" || status.blockedHosts.length === 0) {
    return null;
  }
  const hosts = JSON.stringify([...status.blockedHosts].sort());
  if (deps.files.read(proposedPath(deps)) === hosts) return null;
  replaceFile(deps, proposedPath(deps), hosts);
  const variableSet = Boolean(deps.env["MINSKY_CLOUD_COCKPIT_URL"]?.trim());
  return proposalText(status.blockedHosts, variableSet ? undefined : status.cockpitUrl);
}

/**
 * Look every 10 seconds whether the hosts are allowed, and join once they are. It
 * ends early only when nothing can come of waiting: the machine is connected and
 * Minsky answers, a newer `hold` has taken over, or Tailscale refused the key. Else
 * it goes on until the key's time is over, and begins nothing after that.
 */
export async function hold(
  deps: TailnetDeps,
  request: HoldRequest,
  joinMachine: typeof joinTailnet = joinTailnet,
  pid: number = process.pid
): Promise<void> {
  const holder = `${request.mark ?? randomBytes(8).toString("hex")} ${pid}`;
  // The first act: who started this waits to see the mark.
  replaceFile(deps, holderPath(deps), holder);
  const current = () => deps.files.read(holderPath(deps)) === holder;
  try {
    await waitAndJoin(deps, request, current, joinMachine);
  } finally {
    // A newer `hold` has the request now, also one that has not come up yet.
    if (current() && readStoredRequest(deps)?.key === request.key) removeRequest(deps);
  }
}

async function waitAndJoin(
  deps: TailnetDeps,
  request: HoldRequest,
  current: () => boolean,
  joinMachine: typeof joinTailnet
): Promise<void> {
  const { key, suffix, hosts, cockpitUrl } = request;
  const until = endOfWait(deps, request);
  const over = () => deps.now() >= until;
  const machine = { ...deps, env: { ...deps.env, TS_AUTHKEY: key }, hostSuffix: suffix };
  const report = (state: WaitStatus["state"], sentence: string, blockedHosts: string[] = []) => {
    if (current()) writeStatus(deps, { state, sentence, blockedHosts, until, cockpitUrl });
  };

  let lastFailure = "";
  let blocked: string[] = [];
  while (current() && !over()) {
    blocked = isTailnetRunning(deps) ? [] : blockedHostsOf(deps, hosts);
    if (blocked.length === 0 && !over()) {
      report("waiting", lastFailure || JOINING_SENTENCE);
      const result = await joinMachine(machine, {
        hosts,
        cockpitUrl,
        waitForLock: true,
        lockWaitMs: LOCK_WAIT_MS,
      });
      if (result.status === "ready") {
        if (result.steps.includes("running")) nameTailnetMachine(deps, suffix);
        report("connected", result.message);
        return;
      }
      if (result.status === "blocked") {
        blocked = result.blockedHosts ?? [];
      } else if (result.status === "failed") {
        lastFailure = result.message;
        if (result.keyRefused) {
          report("failed", result.message);
          return;
        }
      }
    }
    if (over()) break;
    report("waiting", blocked.length > 0 ? waitingSentence(blocked) : lastFailure, blocked);
    await deps.sleep(Math.min(CHECK_EVERY_MS, until - deps.now()));
  }
  if (!current()) return;
  // A machine that is on the Tailnet did join; what failed is what came after.
  if (lastFailure && isTailnetRunning(deps)) report("failed", lastFailure);
  else {
    const lastTry = lastFailure && ` The last try: ${lastFailure}`;
    report("ended", `${ENDED_SENTENCE}${lastTry}`, blocked);
  }
}

/** What plain `status` says while a wait is on record and no program carries it out. */
const notRunningSentence = (blockedHosts: readonly string[]) =>
  `No program on this machine is waiting for ${blockedHosts.join(", ") || "the join"} now. ` +
  "While the key lives, `claude-tailnet-wait.ts status --wait 100` starts it again.";

/** The key is of no more use: remove the request and put the end on record. */
function endWait(deps: TailnetDeps, status: WaitStatus): string {
  removeRequest(deps);
  writeStatus(deps, { ...status, state: "ended", sentence: ENDED_SENTENCE });
  return ENDED_SENTENCE;
}

/**
 * How the waiting stands, after at most `waitSeconds` of it. With a time to wait, a
 * program that is gone while the key lives is started again, once per call; without
 * one nothing is started.
 */
export async function statusSentence(
  deps: TailnetDeps,
  waitSeconds: number,
  startHold: StartHold = spawnHold
): Promise<string> {
  const waitUntil = deps.now() + waitSeconds * 1000;
  let restarted = false;
  for (;;) {
    const running = isHoldRunning(deps);
    // Read after the look for the process: a `hold` reports before it ends.
    const status = readStatus(deps);
    const over = status !== null && deps.now() >= status.until;
    if (over) removeRequest(deps);
    if (status === null) return NOTHING_WAITING;
    if (status.state !== "waiting") return status.sentence;
    if (!running) {
      if (waitSeconds === 0) {
        return over ? ENDED_SENTENCE : notRunningSentence(status.blockedHosts);
      }
      const request = over ? null : readStoredRequest(deps);
      if (request === null) return endWait(deps, status);
      if (restarted) return notRunningSentence(status.blockedHosts);
      restarted = true;
      if (!(await launch(deps, request, startHold))) {
        notStarted(deps, status);
        return NOT_STARTED_SENTENCE;
      }
      continue;
    }
    if (deps.now() > status.until + SILENT_AFTER_MS) return ENDED_SENTENCE;
    const left = waitUntil - deps.now();
    if (left <= 0) return status.sentence;
    await deps.sleep(Math.min(STATUS_POLL_MS, left));
  }
}

/** The request of `hold`, or null for a line that is not one. */
export function readHoldRequest(line: string, nowMs: number = Date.now()): HoldRequest | null {
  const { key, suffix, hosts, cockpitUrl, expires, mark } = jsonOf(line) ?? {};
  const known = knownHosts(hosts);
  if (known.length === 0) return null;
  try {
    // The join message's writer and reader hold the rules for a key and a suffix.
    const written = writeJoinMessage({ key, suffix, cockpitUrl, expires });
    const message = readCloudMessage(written, nowMs);
    if (message.kind !== "join") return null;
    return {
      key: message.key,
      suffix: message.suffix,
      hosts: known,
      cockpitUrl: message.cockpitUrl,
      expires: message.expires,
      mark: typeof mark === "string" && MARK.test(mark) ? mark : undefined,
    };
  } catch {
    // intentional-swallow: the writer refuses a wrong key or suffix, and null says so.
    return null;
  }
}

async function stdinText(): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<string>((resolve) => {
    timer = setTimeout(() => resolve(""), STDIN_LIMIT_MS);
  });
  try {
    return await Promise.race([Bun.stdin.text(), limit]);
  } finally {
    clearTimeout(timer);
  }
}

/** The exit code. */
async function main([command, flag, value]: string[]): Promise<number> {
  if (command === "status") {
    const asked = flag === "--wait" ? Number(value) : 0;
    const seconds = Number.isFinite(asked)
      ? Math.min(Math.max(asked, 0), MAX_STATUS_WAIT_SECONDS)
      : 0;
    process.stdout.write(`${await statusSentence(realTailnetDeps(), seconds)}\n`);
    return 0;
  }
  if (command !== "hold") {
    process.stderr.write("Usage: claude-tailnet-wait.ts hold | status [--wait <seconds>]\n");
    return 2;
  }
  const request = readHoldRequest((await stdinText()).trim());
  if (request === null) {
    process.stderr.write("The request on stdin is not in the expected form.\n");
    return 1;
  }
  await hold(realTailnetDeps(), request);
  return 0;
}

if (import.meta.main) {
  try {
    process.exit(await main(process.argv.slice(2)));
  } catch {
    // intentional-swallow: an error's text can quote what it worked on, and that holds the key.
    process.stderr.write("The wait for the Tailnet broke off with an error.\n");
    process.exit(1);
  }
}
