#!/usr/bin/env bun
/**
 * Keep the one-time key while the cloud environment does not allow a host that
 * the join needs, and join as soon as it does.
 *
 *   claude-tailnet-wait.ts hold                 one JSON line on stdin
 *   claude-tailnet-wait.ts status --wait 100    one sentence about it
 *
 * The hooks of the machine start `hold` in a session of its own, so it does not
 * end with the hook or with Claude's turn. The key is in its memory: it arrives on
 * stdin and is in no argument and no child's environment. Only the join itself
 * writes it to a private file, for as long as the join runs, as every join does.
 *
 * In the state folder, and never with the key: `wait-status.json` (the state, the
 * blocked hosts and one sentence), `wait-holder` (which `hold` is the current one)
 * and `hosts-proposed.json` (the hosts that Claude was asked to propose).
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
/** From the start of `hold`. The key lives 15 minutes from when it was made. */
export const HOLD_LIMIT_MS = 14 * 60_000;
/** After this many joins that failed for another reason than a blocked host, it stops. */
export const JOIN_ATTEMPTS = 3;
const LOCK_WAIT_MS = 10_000;
const STATUS_POLL_MS = 2_000;
/** A `hold` that is this long past its end without a word was ended from outside. */
const SILENT_AFTER_MS = 5 * 60_000;
const STDIN_LIMIT_MS = 10_000;
export const MAX_STATUS_WAIT_SECONDS = 600;

export const NOTHING_WAITING =
  "Nothing on this machine is waiting for the environment to allow a host.";
export const ENDED_SENTENCE =
  "The key's time is over and this machine did not join, so live Minsky is not available. " +
  "A new key comes with `connect-claude.ts resume` on the Mac or from the tool session_tailnet_key.";
export const NOT_STARTED_SENTENCE =
  "The program that keeps the key could not be started, so this machine will not join by itself.";
const JOINING_SENTENCE = "This machine is joining the private Tailnet.";

export interface HoldRequest {
  key: string;
  suffix: string;
  /** Every host that the join needs. */
  hosts: string[];
  cockpitUrl?: string;
}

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

const waitingSentence = (blockedHosts: readonly string[]) =>
  blockedHosts.length > 0
    ? `This machine waits for its environment to allow ${blockedHosts.join(", ")}.`
    : JOINING_SENTENCE;

/** Forget what an earlier `hold` reported: a later join got past the check of the hosts. */
export function clearWaiting(deps: TailnetDeps): void {
  deps.files.remove(statusPath(deps));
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

/**
 * For the hook that found hosts blocked: put them on record, so that the message
 * which gives Claude a turn finds them, and start the program that keeps the key.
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
    until: deps.now() + HOLD_LIMIT_MS,
    cockpitUrl: cockpitAddress(request.cockpitUrl),
  };
  writeStatus(deps, status);
  const { key, suffix, hosts, cockpitUrl } = request;
  try {
    await startHold(JSON.stringify({ key, suffix, hosts, cockpitUrl }), deps.env);
  } catch {
    // intentional-swallow: fixed words, because the request holds the key.
    writeStatus(deps, { ...status, state: "failed", sentence: NOT_STARTED_SENTENCE });
  }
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
 * Look every 10 seconds whether the hosts are allowed, and join once they are.
 * Ends when the machine is connected, when a newer `hold` has taken over, when
 * joining failed for another reason, or when the key's time is over.
 */
export async function hold(
  deps: TailnetDeps,
  request: HoldRequest,
  joinMachine: typeof joinTailnet = joinTailnet
): Promise<void> {
  const { key, suffix, hosts, cockpitUrl } = request;
  const id = randomBytes(8).toString("hex");
  replaceFile(deps, holderPath(deps), id);
  const until = deps.now() + HOLD_LIMIT_MS;
  const machine = { ...deps, env: { ...deps.env, TS_AUTHKEY: key }, hostSuffix: suffix };
  const current = () => deps.files.read(holderPath(deps)) === id;
  const report = (state: WaitStatus["state"], sentence: string, blockedHosts: string[] = []) => {
    if (current()) writeStatus(deps, { state, sentence, blockedHosts, until, cockpitUrl });
  };

  let failures = 0;
  let lastFailure = "";
  while (current()) {
    let blocked = isTailnetRunning(deps) ? [] : blockedHostsOf(deps, hosts);
    if (blocked.length === 0) {
      report("waiting", JOINING_SENTENCE);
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
      } else if (result.status !== "joining") {
        failures += 1;
        lastFailure = result.message;
        // With "minsky" the machine has joined, and there is nothing left to join.
        if (result.failedStep === "minsky" || failures >= JOIN_ATTEMPTS) {
          report("failed", result.message);
          return;
        }
      }
    }
    if (deps.now() >= until) {
      report(
        "ended",
        `${ENDED_SENTENCE}${lastFailure && ` The last try: ${lastFailure}`}`,
        blocked
      );
      return;
    }
    report("waiting", waitingSentence(blocked), blocked);
    await deps.sleep(CHECK_EVERY_MS);
  }
}

/** How the waiting stands, after at most `waitSeconds` of it. */
export async function statusSentence(deps: TailnetDeps, waitSeconds: number): Promise<string> {
  const waitUntil = deps.now() + waitSeconds * 1000;
  for (;;) {
    const status = readStatus(deps);
    if (status === null) return NOTHING_WAITING;
    if (status.state !== "waiting") return status.sentence;
    if (deps.now() > status.until + SILENT_AFTER_MS) return ENDED_SENTENCE;
    const left = waitUntil - deps.now();
    if (left <= 0) return status.sentence;
    await deps.sleep(Math.min(STATUS_POLL_MS, left));
  }
}

/** The request of `hold`, or null for a line that is not one. */
export function readHoldRequest(line: string): HoldRequest | null {
  const { key, suffix, hosts, cockpitUrl } = jsonOf(line) ?? {};
  const known = knownHosts(hosts);
  if (known.length === 0) return null;
  try {
    // The join message's writer and reader hold the rules for a key and a suffix.
    const message = readCloudMessage(writeJoinMessage({ key, suffix, cockpitUrl }));
    if (message.kind !== "join") return null;
    return {
      key: message.key,
      suffix: message.suffix,
      hosts: known,
      cockpitUrl: message.cockpitUrl,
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
