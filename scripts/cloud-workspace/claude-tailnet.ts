/**
 * Join a Claude cloud machine to the private Tailnet, so that the worker on it
 * reaches live Minsky.
 *
 * Before it joins, it asks whether the environment lets the hosts of
 * `environment-hosts.ts` through, because a blocked one shows badly later: as a
 * time limit at the join, or for a relay as no failure at all.
 *
 * The repository's SessionStart hook (`.minsky/hooks/session-start.ts`) calls
 * `joinTailnet` in cloud sessions only, on every start and resume. When Minsky
 * sends this machine a one-time key in a message, `cloud-join-message.ts` calls
 * it, and when the worker asks for one through the key tool, `cloud-key-tool.ts`
 * does. `cloud-reconnect.ts` only looks, at the person's messages. The settings it
 * needs are described in `docs/claude-cloud-environment.md`.
 *
 * One lock in the state folder covers every join, because they share the key file.
 * The start hook does not wait for it; the other two do.
 *
 * The key is a secret. It is written to one file that only its owner can read,
 * for the time of the join. It is in no command argument, no environment of a
 * child process and no message. Every message here is fixed text plus an exit
 * code: the output of a failed command is read to classify it, never repeated.
 */

import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import {
  cockpitAddress,
  neededHosts,
} from "../../packages/domain/src/session/cloud/environment-hosts";

const TAILSCALE_VERSION = "1.104.5";

/** Read from pkgs.tailscale.com for exactly the version above. Change them together. */
export const TAILSCALE_SHA256 = {
  amd64: "720cbbccbfc03d8b55df72afc19e5a72e31b0f65934700aa6fa38074d4ad7bf7",
  arm64: "e900b0e6e25023a1e504b2c237ce2a32ea0535e006f8c1a1097a490886493b6c",
} as const;

/** Where ordinary programs on the machine reach the Tailnet: SOCKS5 and HTTP on one port. */
export const LOCAL_PROXY = "127.0.0.1:1055";
const MINSKY_SERVICE = "minsky-cockpit";

// Together with the installs that run before, these stay below the 600 seconds
// that Claude Code gives a SessionStart hook. The test adds them up.
const DOWNLOAD_LIMIT_MS = 90_000;
const COMMAND_LIMIT_MS = 10_000;
const DAEMON_LIMIT_MS = 15_000;
const JOIN_LIMIT_SECONDS = 60;
/** Of the call that asks the proxy about the hosts, and of each host in it. */
const HOSTS_LIMIT_MS = 10_000;
const HOST_REPLY_SECONDS = 8;
const MINSKY_LIMIT_MS = 45_000;
const MINSKY_REPLY_SECONDS = 10;
const LOCK_POLL_MS = 500;
/** Above the longest a join may take, so an older lock was left behind by a killed process. */
export const JOIN_LOCK_STALE_MS = 10 * 60_000;

type Environment = Record<string, string | undefined>;

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface TailnetDeps {
  env: Environment;
  /** The processor, as `process.arch` names it. */
  arch: string;
  /** A folder of our own that outlives the chat's start but not the machine. */
  stateDir: string;
  /** Tells this machine's name on the Tailnet apart from the others. */
  hostSuffix: string;
  now(): number;
  sleep(ms: number): Promise<void>;
  /** Never throws: a program that is not there is a failed result. */
  run(command: string[], options: { env: Environment; timeoutMs: number }): CommandResult;
  /** Start a program that goes on after the hook ends. */
  startDaemon(command: string[], env: Environment): void;
  files: {
    exists(path: string): boolean;
    /** Null when the file is not there or cannot be read. */
    read(path: string): string | null;
    makePrivateDir(path: string): void;
    writePrivate(path: string, text: string): void;
    rename(from: string, to: string): void;
    /** A path that is not there is fine. */
    remove(path: string): void;
    sha256(path: string): string;
  };
}

export type TailnetStep =
  | "running"
  | "hosts"
  | "key"
  | "download"
  | "checksum"
  | "daemon"
  | "join"
  | "minsky";

export interface TailnetResult {
  /** "joining": another join holds the lock, and this call changed nothing. */
  status: "ready" | "no-key" | "joining" | "blocked" | "failed";
  /** With "blocked": the hosts that the environment does not let through. */
  blockedHosts?: string[];
  /**
   * True when the environment is shown to let the hosts through: every one answered the
   * check, or the machine is or was found connected.
   */
  hostsAllowed?: true;
  /** True when Tailscale refused the key as invalid, used or expired. */
  keyRefused?: true;
  /** The steps that were done, in order. */
  steps: TailnetStep[];
  failedStep?: TailnetStep;
  /** For the worker. */
  message: string;
}

/** The first step that failed, with a fixed text for the worker. */
class StepFailure extends Error {
  constructor(
    readonly step: TailnetStep,
    message: string,
    readonly keyRefused = false
  ) {
    super(message);
  }
}

const UNAVAILABLE = "so live Minsky is not available over the private Tailnet.";

function outcome(result: CommandResult): string {
  return result.timedOut ? "it reached its time limit" : `exit code ${result.exitCode}`;
}

/** No child process gets the key, so none can print it or keep it. */
function childEnvironment(deps: TailnetDeps): Environment {
  const env: Environment = { ...deps.env };
  delete env["TS_AUTHKEY"];
  return env;
}

const socketPath = (deps: TailnetDeps) => join(deps.stateDir, "tailscaled.sock");

/** The installed client, talking to our own daemon. */
function tailscaleCommand(deps: TailnetDeps): string[] {
  return [join(deps.stateDir, "bin", "tailscale"), `--socket=${socketPath(deps)}`];
}

const machineName = (suffix: string) => `claude-cloud-${suffix}`;

/**
 * False only when the system lists its open sockets and the daemon's is not among them.
 * The socket's file says nothing: it is still there after a sleep has ended the daemon.
 */
function mayDaemonListen(deps: TailnetDeps): boolean {
  const sockets = deps.files.read("/proc/net/unix");
  return sockets?.split("\n").some((line) => line.endsWith(` ${socketPath(deps)}`)) ?? true;
}

/**
 * True when this machine's daemon is on the Tailnet. The client is asked only where a
 * daemon may listen: without one it was seen to take more than 2 seconds after a wake.
 */
export function isTailnetRunning(deps: TailnetDeps, timeoutMs?: number): boolean {
  if (!mayDaemonListen(deps)) return false;
  const env = childEnvironment(deps);
  return daemonState(deps, tailscaleCommand(deps), env, timeoutMs) === "running";
}

/**
 * Give a machine that is on the Tailnet the name for `suffix`, if it has another: it may
 * have joined by itself before Minsky's message came. False when the name could not be set.
 */
export function nameTailnetMachine(deps: TailnetDeps, suffix: string): boolean {
  const env = childEnvironment(deps);
  const run = (args: string[]) =>
    deps.run([...tailscaleCommand(deps), ...args], { env, timeoutMs: COMMAND_LIMIT_MS });
  let current: unknown;
  try {
    current = (JSON.parse(run(["status", "--json"]).stdout) as { Self?: { HostName?: unknown } })
      .Self?.HostName;
  } catch {
    // intentional-swallow: without a readable status the name is set, which does no harm.
  }
  if (current === machineName(suffix)) return true;
  return run(["set", `--hostname=${machineName(suffix)}`]).exitCode === 0;
}

/** "running", "waiting" (a daemon that has not joined) or "none". */
function daemonState(
  deps: TailnetDeps,
  tailscale: string[],
  env: Environment,
  timeoutMs: number = COMMAND_LIMIT_MS
) {
  const result = deps.run([...tailscale, "status", "--json"], { env, timeoutMs });
  try {
    const state = (JSON.parse(result.stdout) as { BackendState?: unknown }).BackendState;
    if (typeof state !== "string") return "none";
    return state === "Running" ? "running" : "waiting";
  } catch {
    // intentional-swallow: without a daemon `tailscale status` prints no JSON.
    return "none";
  }
}

/**
 * What the proxy says of `hosts`. All are asked in one call, and only its lines are
 * read: the exit code says nothing, seen as 0 with two hosts refused. A 403 on
 * `CONNECT` is the proxy's refusal. Anything else, no answer included, is not, and
 * shows at its own step; only a 200 for every host shows that they are allowed.
 */
function askHosts(deps: TailnetDeps, hosts: readonly string[]) {
  const { stdout } = deps.run(
    [
      "curl",
      "-sS",
      "--parallel",
      "--max-time",
      String(HOST_REPLY_SECONDS),
      "-w",
      "%{http_connect} %{url_effective}\\n",
      ...hosts.flatMap((host) => ["-o", "/dev/null", `https://${host}/`]),
    ],
    { env: childEnvironment(deps), timeoutMs: HOSTS_LIMIT_MS }
  );
  const lines = new Set(stdout.split("\n").map((line) => line.trim()));
  return {
    blocked: hosts.filter((host) => lines.has(`403 https://${host}/`)),
    allAnswered: hosts.every((host) => lines.has(`200 https://${host}/`)),
  };
}

/** The hosts among `hosts` that the environment blocks. */
export const blockedHostsOf = (deps: TailnetDeps, hosts: readonly string[]): string[] =>
  askHosts(deps, hosts).blocked;

const blockedResult = (steps: TailnetStep[], blockedHosts: string[]): TailnetResult => ({
  status: "blocked",
  steps,
  failedStep: "hosts",
  blockedHosts,
  message:
    `This cloud environment blocks ${blockedHosts.join(", ")} (its web proxy answered 403), ` +
    `${UNAVAILABLE}`,
});

function install(deps: TailnetDeps, binDir: string, env: Environment, steps: TailnetStep[]): void {
  const { files, stateDir } = deps;
  const arch = deps.arch === "x64" ? "amd64" : deps.arch === "arm64" ? "arm64" : null;
  if (arch === null) {
    throw new StepFailure("download", "There is no pinned Tailscale for this processor");
  }

  const name = `tailscale_${TAILSCALE_VERSION}_${arch}`;
  const archive = join(stateDir, "tailscale.tgz");
  const unpacked = join(stateDir, "unpacked");
  try {
    const download = deps.run(
      ["curl", "-fsSL", "-o", archive, `https://pkgs.tailscale.com/stable/${name}.tgz`],
      { env, timeoutMs: DOWNLOAD_LIMIT_MS }
    );
    if (download.exitCode !== 0) {
      throw new StepFailure(
        "download",
        `Tailscale could not be downloaded (${outcome(download)}; the environment must allow pkgs.tailscale.com)`
      );
    }
    steps.push("download");

    if (files.sha256(archive) !== TAILSCALE_SHA256[arch]) {
      throw new StepFailure("checksum", "The downloaded Tailscale has the wrong checksum");
    }
    files.remove(unpacked);
    files.makePrivateDir(unpacked);
    const unpack = deps.run(
      [
        "tar",
        "-xzf",
        archive,
        "-C",
        unpacked,
        "--strip-components=1",
        `${name}/tailscale`,
        `${name}/tailscaled`,
      ],
      { env, timeoutMs: COMMAND_LIMIT_MS }
    );
    if (unpack.exitCode !== 0) {
      throw new StepFailure(
        "checksum",
        `The verified Tailscale did not unpack (${outcome(unpack)})`
      );
    }
    // Moved into place last, so programs in `binDir` always come from a verified archive.
    files.remove(binDir);
    files.rename(unpacked, binDir);
    steps.push("checksum");
  } finally {
    files.remove(archive);
    files.remove(unpacked);
  }
}

async function startDaemon(
  deps: TailnetDeps,
  binDir: string,
  socketArg: string,
  tailscale: string[],
  env: Environment
): Promise<void> {
  deps.startDaemon(
    [
      join(binDir, "tailscaled"),
      "--tun=userspace-networking",
      "--state=mem:",
      socketArg,
      `--socks5-server=${LOCAL_PROXY}`,
      `--outbound-http-proxy-listen=${LOCAL_PROXY}`,
    ],
    env
  );
  const deadline = deps.now() + DAEMON_LIMIT_MS;
  while (daemonState(deps, tailscale, env) === "none") {
    if (deps.now() >= deadline) {
      throw new StepFailure("daemon", "The Tailscale daemon did not start");
    }
    await deps.sleep(500);
  }
}

function joinWithKey(
  deps: TailnetDeps,
  tailscale: string[],
  env: Environment,
  key: string,
  keyFile: string
): void {
  let result: CommandResult;
  try {
    try {
      deps.files.writePrivate(keyFile, key);
    } catch {
      // The error is not passed on: only fixed text may leave a step that holds the key.
      throw new StepFailure("join", "The key file for the join could not be written");
    }
    result = deps.run(
      [
        ...tailscale,
        "up",
        `--auth-key=file:${keyFile}`,
        "--accept-dns=false",
        `--hostname=${machineName(deps.hostSuffix)}`,
        `--timeout=${JOIN_LIMIT_SECONDS}s`,
      ],
      { env, timeoutMs: (JOIN_LIMIT_SECONDS + 10) * 1000 }
    );
  } finally {
    deps.files.remove(keyFile);
  }
  if (result.exitCode === 0) return;

  // Before the key: "certificate has expired or is not yet valid" says nothing about it.
  if (/x509|certificate/i.test(result.stderr)) {
    throw new StepFailure(
      "join",
      "This machine did not accept the certificate of Tailscale's control service; the key is not the cause"
    );
  }
  if (/invalid key|not valid|expired|revoked/i.test(result.stderr)) {
    throw new StepFailure(
      "join",
      "Tailscale refused the key, from TS_AUTHKEY or from Minsky (invalid, expired, revoked or already used)",
      true
    );
  }
  const timedOut = result.timedOut || /timeout|timed out|deadline/i.test(result.stderr);
  throw new StepFailure(
    "join",
    `This machine could not join the Tailnet (${outcome({ ...result, timedOut })})`
  );
}

/** `<address>/api/health`, or null when the setting is no web address. */
function healthAddress(address: string | undefined): string | null {
  try {
    const url = new URL(address?.trim() ?? "");
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    return `${url.href.replace(/\/+$/, "")}/api/health`;
  } catch {
    // intentional-swallow: null is the answer for a text that is no address.
    return null;
  }
}

async function confirmMinsky(
  deps: TailnetDeps,
  env: Environment,
  cockpitUrl: string | undefined
): Promise<void> {
  const address = healthAddress(deps.env["MINSKY_CLOUD_COCKPIT_URL"] ?? cockpitUrl);
  if (address === null) {
    throw new StepFailure(
      "minsky",
      "This machine is on the Tailnet, but MINSKY_CLOUD_COCKPIT_URL is missing or is no web address"
    );
  }
  const command = [
    "curl",
    "-sS",
    "--noproxy",
    "",
    "--proxy",
    `http://${LOCAL_PROXY}`,
    "--max-time",
    String(MINSKY_REPLY_SECONDS),
    address,
  ];
  const deadline = deps.now() + MINSKY_LIMIT_MS;
  for (;;) {
    const reply = deps.run(command, { env, timeoutMs: (MINSKY_REPLY_SECONDS + 5) * 1000 });
    try {
      const body = JSON.parse(reply.stdout) as { service?: unknown } | null;
      if (reply.exitCode === 0 && body?.service === MINSKY_SERVICE) return;
    } catch {
      // intentional-swallow: no JSON is no reply from Minsky; tried again until the limit.
    }
    if (deps.now() >= deadline) {
      throw new StepFailure(
        "minsky",
        `This machine is on the Tailnet, but private Minsky did not answer (last try: ${outcome(reply)}). ` +
          "The Mac may be off, or this machine's web proxy may block Tailscale's relays"
      );
    }
    await deps.sleep(3000);
  }
}

/**
 * Where `cloud-reconnect.ts` notes that Claude was told to connect this machine. A join
 * removes it, so a connection that is lost after that join is told again.
 */
export const toldNotePath = (deps: TailnetDeps) => join(deps.stateDir, "told-to-connect");

const lockPath = (deps: TailnetDeps) => join(deps.stateDir, "join.lock");

/** When the lock was taken. NaN for one that is not there or has no time yet. */
const lockedAt = (deps: TailnetDeps) => Number.parseInt(deps.files.read(lockPath(deps)) ?? "", 10);

/**
 * Whether a join holds the lock, as far as one look shows: the lock is not taken,
 * changed or waited for. One without a time does not count.
 */
export const isJoinLockFresh = (deps: TailnetDeps): boolean =>
  deps.now() - lockedAt(deps) < JOIN_LOCK_STALE_MS;

/** A lock without a time is being written; one that stays so was abandoned. */
async function lockedAtSettled(deps: TailnetDeps): Promise<number> {
  const first = lockedAt(deps);
  if (!Number.isNaN(first) || !deps.files.exists(lockPath(deps))) return first;
  await deps.sleep(LOCK_POLL_MS);
  return lockedAt(deps);
}

/** Whether another process is joining, found without changing a file. */
async function isJoinUnderWay(deps: TailnetDeps): Promise<boolean> {
  return deps.now() - (await lockedAtSettled(deps)) < JOIN_LOCK_STALE_MS;
}

/**
 * Take the lock and return what releases it. Null when another join holds it and
 * the caller does not wait, or has waited `waitLimitMs`.
 */
async function takeJoinLock(
  deps: TailnetDeps,
  wait: boolean,
  waitLimitMs: number
): Promise<(() => void) | null> {
  const { files, now, sleep, stateDir } = deps;
  const path = lockPath(deps);
  files.makePrivateDir(stateDir);
  const started = now();
  for (let attempt = 1; ; attempt += 1) {
    try {
      // Fails when the file is there, so only one process can make it.
      files.writePrivate(path, String(now()));
      return () => files.remove(path);
    } catch {
      // intentional-swallow: the other join holds it; an abandoned one is removed below.
    }
    const taken = wait ? lockedAt(deps) : await lockedAtSettled(deps);
    if (!wait && now() - taken < JOIN_LOCK_STALE_MS) return null;
    // A waiter counts a lock without a time from when it began to wait.
    const since = Number.isNaN(taken) && wait ? started : taken;
    if (Number.isNaN(since) || now() - since >= JOIN_LOCK_STALE_MS) files.remove(path);
    else if (wait && now() - started >= waitLimitMs) return null;
    if (now() - started >= 2 * JOIN_LOCK_STALE_MS || (!wait && attempt >= 3)) {
      throw new StepFailure("join", "The lock on the join could not be taken");
    }
    if (wait) await sleep(LOCK_POLL_MS);
  }
}

const joiningElsewhere = (steps: TailnetStep[]): TailnetResult => ({
  status: "joining",
  steps,
  message: "Another join of the Tailnet is under way on this machine, so this one leaves it alone.",
});

export interface JoinOptions {
  /** Wait for a join that another process has under way. */
  waitForLock?: boolean;
  /** How long to wait for it. Without a bound, until its lock counts as abandoned. */
  lockWaitMs?: number;
  /** After a longer wait than this, a client that is not installed is not downloaded. */
  installAfterWaitMs?: number;
  /** False where the caller's time limit has no room for the check that Minsky answers. */
  checkMinsky?: boolean;
  /** The hosts that the environment has to allow. Without one, the two fixed hosts. */
  hosts?: readonly string[];
  /** The private Cockpit's address, used where MINSKY_CLOUD_COCKPIT_URL is not set. */
  cockpitUrl?: string;
}

export async function joinTailnet(
  deps: TailnetDeps = realTailnetDeps(),
  options: JoinOptions = {}
): Promise<TailnetResult> {
  const {
    waitForLock = false,
    lockWaitMs = Infinity,
    installAfterWaitMs = Infinity,
    checkMinsky = true,
    hosts = neededHosts().map((needed) => needed.host),
  } = options;
  const steps: TailnetStep[] = [];
  const binDir = join(deps.stateDir, "bin");
  const keyFile = join(deps.stateDir, "join-key");
  const tailscale = tailscaleCommand(deps);
  const [, socketArg = ""] = tailscale;
  const env = childEnvironment(deps);

  let current: TailnetStep = "running";
  let hostsAllowed = false;
  const allowed = () => (hostsAllowed ? { hostsAllowed: true as const } : {});
  try {
    if (daemonState(deps, tailscale, env) === "running") {
      hostsAllowed = true;
      steps.push("running");
    } else {
      current = "key";
      const key = deps.env["TS_AUTHKEY"]?.trim();
      if (!key) {
        if (!waitForLock && (await isJoinUnderWay(deps))) return joiningElsewhere(steps);
        return {
          status: "no-key",
          steps,
          failedStep: "key",
          message: `This machine has no Tailnet key (TS_AUTHKEY is not set), ${UNAVAILABLE}`,
        };
      }
      current = "join";
      const askedAt = deps.now();
      const release = await takeJoinLock(deps, waitForLock, lockWaitMs);
      if (release === null) return joiningElsewhere(steps);
      const waitedMs = deps.now() - askedAt;
      try {
        // Left behind only if an earlier join was killed in the middle.
        deps.files.remove(keyFile);
        // Another join may have finished while this one waited.
        const state = daemonState(deps, tailscale, env);
        if (state === "running") {
          hostsAllowed = true;
          steps.push("running");
        } else {
          current = "hosts";
          const { blocked, allAnswered } = askHosts(deps, hosts);
          if (blocked.length > 0) return blockedResult(steps, blocked);
          hostsAllowed = allAnswered;
          steps.push("key");
          if (state === "none") {
            current = "download";
            if (!deps.files.exists(join(binDir, "tailscaled"))) {
              if (waitedMs > installAfterWaitMs) {
                throw new StepFailure(
                  "download",
                  "After waiting for another join there is no time left to download Tailscale"
                );
              }
              install(deps, binDir, env, steps);
            }
            current = "daemon";
            await startDaemon(deps, binDir, socketArg, tailscale, env);
            steps.push("daemon");
          }
          current = "join";
          joinWithKey(deps, tailscale, env, key, keyFile);
          hostsAllowed = true;
          steps.push("join");
          deps.files.remove(toldNotePath(deps));
        }
      } finally {
        release();
      }
    }
    if (checkMinsky) {
      current = "minsky";
      await confirmMinsky(deps, env, cockpitAddress(options.cockpitUrl));
      steps.push("minsky");
    }
  } catch (error) {
    const known = error instanceof StepFailure;
    // An unknown error may quote what it worked on, so only its step is reported.
    const reason = known ? error.message : `The step "${current}" broke off with an error`;
    return {
      status: "failed",
      steps,
      failedStep: known ? error.step : current,
      ...allowed(),
      ...(known && error.keyRefused ? { keyRefused: true as const } : {}),
      message: `${reason}, ${UNAVAILABLE}`,
    };
  }
  const sent = deps.env["MINSKY_CLOUD_COCKPIT_URL"]
    ? undefined
    : cockpitAddress(options.cockpitUrl);
  const tools = `bun scripts/cloud-workspace/minsky.ts <tool> '<json>'`;
  return {
    status: "ready",
    ...allowed(),
    steps,
    // Short, because the start hook's whole text has little room (`session-start.ts`).
    message:
      `This machine is on the private Tailnet${checkMinsky ? " and Minsky answered" : ""}. ` +
      `Proxy: ${LOCAL_PROXY} (SOCKS5, HTTP); ${
        sent === undefined
          ? `Cockpit: MINSKY_CLOUD_COCKPIT_URL. Minsky's tools: \`${tools}\`.`
          : `MINSKY_CLOUD_COCKPIT_URL is not set here. Minsky's tools: \`${tools} --cockpit ${sent}\`.`
      }`,
  };
}

/** For this machine. Who has a key for it adds the key and the device's name to them. */
export function realTailnetDeps(): TailnetDeps {
  return {
    env: process.env,
    arch: process.arch,
    stateDir: join(homedir(), ".cache", "minsky-cloud-tailnet"),
    hostSuffix: randomBytes(4).toString("hex"),
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    run: (command, { env, timeoutMs }) => {
      try {
        const result = Bun.spawnSync(command, {
          env,
          timeout: timeoutMs,
          stdout: "pipe",
          stderr: "pipe",
        });
        return {
          exitCode: result.exitCode ?? 1,
          stdout: result.stdout.toString(),
          stderr: result.stderr.toString(),
          timedOut: result.exitedDueToTimeout === true,
        };
      } catch {
        // intentional-swallow: a program that is not there is a failed result, as in a shell.
        return { exitCode: 127, stdout: "", stderr: "", timedOut: false };
      }
    },
    startDaemon: (command, env) => {
      // In a session of its own, so the end of the hook does not end it.
      Bun.spawn(["setsid", ...command], {
        stdio: ["ignore", "ignore", "ignore"],
        env,
      }).unref();
    },
    files: {
      exists: existsSync,
      read: (path) => {
        try {
          return readFileSync(path, "utf8");
        } catch {
          // intentional-swallow: null is the answer for a file that cannot be read.
          return null;
        }
      },
      makePrivateDir: (path) => {
        mkdirSync(path, { recursive: true, mode: 0o700 });
        chmodSync(path, 0o700);
      },
      writePrivate: (path, text) => writeFileSync(path, text, { mode: 0o600, flag: "wx" }),
      rename: renameSync,
      remove: (path) => rmSync(path, { recursive: true, force: true }),
      sha256: (path) => createHash("sha256").update(readFileSync(path)).digest("hex"),
    },
  };
}
