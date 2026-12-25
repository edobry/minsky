#!/usr/bin/env bun
// Mac operator launcher for the first Reviewer link. A visible, private Terminal.app
// helper owns the local port forward to the exact link pod, opens the login page
// only once its own forward is up, and shows the one-time confirmation code.
// The code is read only inside that window, held in memory, shown once and cleared.
import { lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";

export const LINK_PORT = 1455;
export const LINK_URL = `http://127.0.0.1:${LINK_PORT}/login`;
const CHALLENGE_PATH = "/tmp/reviewer-confirmation";
const CONTAINER = "subscription";
// The exact command the enrollment PodTemplate gives the link pod. The pod is
// accepted only if its container runs this, never a caller-supplied operation.
export const LINK_COMMAND = [
  "bun",
  "run",
  "services/reviewer/src/subscription-enrollment.ts",
  "link",
] as const;
// The link pod accepts a login for eight minutes (services/reviewer/README.md).
export const WINDOW_MS = 8 * 60_000;
// The helper must have its forward up and the browser open within this time.
export const READY_MS = 30_000;
// The launcher waits slightly longer than the helper's own readiness limit.
export const LAUNCH_WAIT_MS = READY_MS + 5000;
const CALL_CAP_MS = 10_000;
const POLL_MS = 1000;
const MISSED_CHECKS = 3;
const CLOCK_SKEW_MS = 60_000;
const SAFE_NAME = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/;
const hasControl = (text: string) =>
  [...text].some((char) => {
    const code = char.codePointAt(0) ?? 0;
    return code < 0x20 || code === 0x7f;
  });
const CHALLENGE = /^[0-9a-f]{12}\n?$/;
export const CLEAR_DISPLAY = "\x1b[2J\x1b[3J\x1b[H";
const FORWARD_READY = `Forwarding from 127.0.0.1:${LINK_PORT} -> ${LINK_PORT}`;

export type LinkTarget = {
  kubeconfig: string;
  context: string;
  namespace: string;
  pod: string;
  uid: string;
};
export type PodState = {
  uid: string;
  phase: string;
  startedAtMs: number;
  deleting: boolean;
  containerRunning: boolean;
  command: string[] | undefined;
};
export type LoginProbe = { status: number; hasLocation: boolean };
export type HelperStatus = "opened" | "failed";
export type Forward = {
  ready(timeoutMs: number): Promise<boolean>;
  alive(): boolean;
  stop(): void;
};

export function validPath(path: unknown): path is string {
  return (
    typeof path === "string" &&
    path.length > 1 &&
    path.length < 4096 &&
    posix.isAbsolute(path) &&
    posix.normalize(path) === path &&
    !hasControl(path)
  );
}

function validTarget(target: LinkTarget) {
  return (
    validPath(target.kubeconfig) &&
    [target.context, target.namespace, target.pod, target.uid].every((v) => SAFE_NAME.test(v))
  );
}

const sameCommand = (command: string[] | undefined) =>
  command?.length === LINK_COMMAND.length && command.every((part, at) => part === LINK_COMMAND[at]);

// Returns the reason the pod cannot take a confirmation, or undefined if it can.
function podProblem(target: LinkTarget, pod: PodState | undefined, now: number) {
  if (!pod) return "the link pod is not present";
  if (pod.uid !== target.uid) return "the pod is not the one that was approved";
  if (pod.deleting || pod.phase !== "Running") return "the link pod is not running";
  if (!pod.containerRunning) return "the link container is not running";
  if (!sameCommand(pod.command)) return "the container is not running the link command";
  if (!Number.isFinite(pod.startedAtMs) || pod.startedAtMs > now + CLOCK_SKEW_MS) {
    return "the pod start time is invalid";
  }
  if (now > pod.startedAtMs + WINDOW_MS) return "the link window has expired";
  return undefined;
}

// Every subprocess is limited to the time left in the window, and by a fixed cap.
const budget = (expiryMs: number, now: number) => Math.min(CALL_CAP_MS, expiryMs - now);

export function parsePod(raw: unknown): PodState {
  const record = (value: unknown): Record<string, unknown> =>
    typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  const named = (value: unknown) =>
    (Array.isArray(value) ? value : []).map(record).find((c) => c.name === CONTAINER);
  const pod = record(raw);
  const meta = record(pod.metadata);
  const status = record(pod.status);
  const spec = record(pod.spec);
  const command = named(spec.containers)?.command;
  return {
    uid: typeof meta.uid === "string" ? meta.uid : "",
    phase: typeof status.phase === "string" ? status.phase : "",
    startedAtMs: typeof status.startTime === "string" ? Date.parse(status.startTime) : Number.NaN,
    deleting: Boolean(meta.deletionTimestamp),
    containerRunning: Boolean(record(record(named(status.containerStatuses)).state).running),
    command:
      Array.isArray(command) && command.every((part) => typeof part === "string")
        ? (command as string[])
        : undefined,
  };
}

export function parseChallenge(text: string) {
  if (text.trim() === "") return { state: "pending" } as const;
  if (CHALLENGE.test(text)) return { state: "code", code: text.trim() } as const;
  return { state: "malformed" } as const;
}

export const loginReady = (probe: LoginProbe | undefined) =>
  probe?.status === 302 && probe.hasLocation;

// Only the forward's own exact loopback announcement counts as ready.
export const forwardReady = (line: string) => line.trim() === FORWARD_READY;

export type LauncherAdapters = {
  checkKubeconfig(path: string): Promise<boolean>;
  currentContext(target: LinkTarget, timeoutMs: number): Promise<string>;
  inspectPod(target: LinkTarget, timeoutMs: number): Promise<PodState | undefined>;
  portFree(): Promise<boolean>;
  openChannel(): string;
  closeChannel(): void;
  openTerminal(target: LinkTarget, statusPath: string, timeoutMs: number): Promise<void>;
  awaitStatus(timeoutMs: number): Promise<HelperStatus | undefined>;
  now(): number;
};
export type LaunchResult = {
  status: "preview" | "launched" | "aborted";
  message: string;
  plan: string[];
};

export function createLauncher(adapters: LauncherAdapters) {
  async function run(target: LinkTarget, options: { execute: boolean }): Promise<LaunchResult> {
    const plan = [
      `check the private kubeconfig, context ${target.context} and pod ${target.pod} (uid ${target.uid})`,
      `check the pod's ${CONTAINER} container runs the link command`,
      `check 127.0.0.1:${LINK_PORT} is free (no existing forward or listener is accepted)`,
      "open a private Terminal.app window that owns the port forward to that exact pod",
      `wait for that window to report that it opened ${LINK_URL}`,
    ];
    const abort = (message: string): LaunchResult => ({ status: "aborted", message, plan });
    if (!validTarget(target)) return abort("the target is not a link pod identity");
    if (!options.execute) {
      return { status: "preview", message: "Preview only. Re-run with --execute.", plan };
    }
    let expiry: number;
    try {
      if (!(await adapters.checkKubeconfig(target.kubeconfig))) {
        return abort("the kubeconfig is not a private regular file owned by you");
      }
      if ((await adapters.currentContext(target, CALL_CAP_MS)) !== target.context) {
        return abort("the kubeconfig context changed");
      }
      const pod = await adapters.inspectPod(target, CALL_CAP_MS);
      const problem = podProblem(target, pod, adapters.now());
      if (problem || !pod) return abort(problem ?? "the link pod is not present");
      expiry = pod.startedAtMs + WINDOW_MS;
      if (!(await adapters.portFree())) {
        return abort(`port ${LINK_PORT} is already in use; an existing forward is not accepted`);
      }
    } catch {
      return abort("the cluster could not be checked");
    }
    let channel: string;
    try {
      channel = adapters.openChannel();
    } catch {
      return abort("the private status channel could not be created");
    }
    try {
      const open = budget(expiry, adapters.now());
      if (open <= 0) return abort("the link window has expired");
      try {
        await adapters.openTerminal(target, channel, open);
      } catch {
        return abort("the private terminal could not be opened");
      }
      // Starting Terminal is not readiness: only the helper's own report is.
      const wait = Math.min(LAUNCH_WAIT_MS, expiry - adapters.now());
      if (wait <= 0) return abort("the link window has expired; close the private terminal");
      const status = await adapters.awaitStatus(wait).catch(() => undefined);
      if (status === "opened") {
        return { status: "launched", message: "The private terminal opened the login page.", plan };
      }
      if (status === "failed") {
        return abort("the private terminal could not open the login page; read it and retry");
      }
      return abort("the private terminal did not report; close it and retry");
    } finally {
      adapters.closeChannel();
    }
  }
  return { run };
}

export type HelperAdapters = {
  isTty(): boolean;
  checkKubeconfig(path: string): Promise<boolean>;
  currentContext(target: LinkTarget, timeoutMs: number): Promise<string>;
  inspectPod(target: LinkTarget, timeoutMs: number): Promise<PodState | undefined>;
  portFree(): Promise<boolean>;
  startForward(target: LinkTarget): Forward;
  probeLogin(timeoutMs: number): Promise<LoginProbe | undefined>;
  launcherActive(): boolean;
  openBrowser(url: string, timeoutMs: number): Promise<void>;
  report(status: HelperStatus): void;
  // Registers a synchronous handler for interrupt, terminate and hangup.
  onSignal(handler: () => void): () => void;
  readChallenge(target: LinkTarget, timeoutMs: number): Promise<string | undefined>;
  write(text: string): void;
  waitForDismiss(timeoutMs: number): Promise<void>;
  sleep(ms: number): Promise<void>;
  now(): number;
};

class Stop extends Error {}

export async function runHelper(
  target: LinkTarget,
  adapters: HelperAdapters
): Promise<"shown" | "aborted"> {
  let forward: Forward | undefined;
  let reported = false;
  const report = (status: HelperStatus) => {
    if (reported) return;
    reported = true;
    try {
      adapters.report(status);
    } catch {
      // intentional-swallow: the launcher times out on a missing report and says so.
    }
  };
  const stop = (reason: string) => {
    report("failed");
    adapters.write(`Stopped: ${reason}. Cancel the browser confirmation.\n`);
    return "aborted" as const;
  };
  if (!validTarget(target) || !adapters.isTty()) return stop("no private terminal");
  const started = adapters.now();
  let expiry = started + WINDOW_MS;
  let deadline = started + READY_MS;
  const slot = () => {
    const ms = budget(Math.min(deadline, expiry), adapters.now());
    if (ms <= 0) throw new Stop("timed out");
    return ms;
  };
  const fail = (reason: string): never => {
    throw new Stop(reason);
  };
  const checkPod = (pod: PodState | undefined) => {
    const problem = podProblem(target, pod, adapters.now());
    if (problem || !pod) throw new Stop(problem ?? "the link pod is not present");
    return pod;
  };
  // Interrupt, terminate and hangup clear the display and stop the forward at once.
  const off = adapters.onSignal(() => {
    adapters.write(CLEAR_DISPLAY);
    forward?.stop();
  });
  let code: string | undefined;
  try {
    try {
      if (!(await adapters.checkKubeconfig(target.kubeconfig))) fail("kubeconfig not private");
      if ((await adapters.currentContext(target, slot())) !== target.context) {
        fail("context changed");
      }
      const first = checkPod(await adapters.inspectPod(target, slot()));
      expiry = Math.min(expiry, first.startedAtMs + WINDOW_MS);
      // Only an exclusive bind by this helper's own forward is accepted.
      if (!(await adapters.portFree())) {
        fail(`port ${LINK_PORT} is already in use; an existing forward is not accepted`);
      }
      forward = adapters.startForward(target);
      if (!(await forward.ready(slot())) || !forward.alive()) fail("the private forward failed");
      checkPod(await adapters.inspectPod(target, slot()));
      if (!loginReady(await adapters.probeLogin(slot()))) {
        fail("the local login page is not answering with a redirect");
      }
      if (!forward.alive()) fail("the private forward ended");
      if (!adapters.launcherActive()) fail("the launcher stopped waiting");
      try {
        await adapters.openBrowser(LINK_URL, slot());
      } catch {
        fail("the browser could not be opened");
      }
      report("opened");
      deadline = expiry;
      adapters.write(`Waiting for the one-time code from ${target.pod}...\n`);
      while (code === undefined) {
        if (!forward.alive()) fail("the private forward ended");
        checkPod(await adapters.inspectPod(target, slot()));
        const challenge = parseChallenge((await adapters.readChallenge(target, slot())) ?? "");
        if (challenge.state === "malformed") fail("the challenge was malformed");
        if (challenge.state === "code") {
          // kubectl exec addresses the pod by name. Recheck its UID after reading.
          checkPod(await adapters.inspectPod(target, slot()));
          if (adapters.now() >= expiry) fail("timed out");
          code = challenge.code;
        } else {
          await adapters.sleep(Math.min(POLL_MS, Math.max(slot(), 1)));
        }
      }
    } catch (error) {
      return stop(error instanceof Stop ? error.message : "a check could not complete");
    }
    // Resolves when the pod ends, the forward dies or the window closes. A removed pod and a
    // cluster that does not answer for a moment look the same, so one missed check is not the end:
    // the person may be typing the code of a sign-in that is still good.
    const watch = async () => {
      let missed = 0;
      while (missed < MISSED_CHECKS && forward?.alive() && expiry - adapters.now() > 0) {
        const left = budget(expiry, adapters.now());
        const pod = await adapters.inspectPod(target, left).catch(() => undefined);
        if (pod && podProblem(target, pod, adapters.now())) break;
        missed = pod ? 0 : missed + 1;
        await adapters.sleep(Math.min(POLL_MS, Math.max(left, 1)));
      }
    };
    let over: Promise<void>;
    let entered = false;
    try {
      adapters.write(
        `One-time code: ${code}\nType it into the Reviewer confirmation page, then press Enter here to clear it.\n`
      );
      const dismissed = adapters.waitForDismiss(Math.max(expiry - adapters.now(), 1)).then(() => {
        entered = true;
      });
      // Watched already now: `kubectl port-forward` holds the port after its pod is gone, so a
      // try that failed would block a repeat for as long as nobody presses Enter here.
      over = watch();
      await Promise.race([dismissed, over]);
    } finally {
      code = undefined;
      adapters.write(CLEAR_DISPLAY);
    }
    if (entered) {
      adapters.write(
        "Code cleared. The private forward stays up until the confirmation ends. Ctrl-C cancels.\n"
      );
      // Dismissing the code does not end the confirmation: keep the forward until then.
      await over;
    } else {
      // A sign-in that succeeded ends here too, so this does not call it a failure.
      adapters.write(
        "This try is over. The code is cleared and the private forward is closed. The window in which you ran the command says whether it worked.\n"
      );
    }
    return "shown";
  } finally {
    forward?.stop();
    off();
  }
}

export const kubectlArgv = (t: LinkTarget, ...args: string[]) => [
  "kubectl",
  "--kubeconfig",
  t.kubeconfig,
  "--context",
  t.context,
  "--namespace",
  t.namespace,
  ...args,
];
export const inspectPodArgv = (t: LinkTarget) => kubectlArgv(t, "get", "pod", t.pod, "-o", "json");
export const currentContextArgv = (t: LinkTarget) => [
  "kubectl",
  "--kubeconfig",
  t.kubeconfig,
  "config",
  "current-context",
];
export const challengeArgv = (t: LinkTarget) =>
  kubectlArgv(t, "exec", t.pod, "-c", CONTAINER, "--", "cat", CHALLENGE_PATH);
// Pinned: the exact pod, loopback only, the one login port on both sides.
export const forwardArgv = (t: LinkTarget) =>
  kubectlArgv(
    t,
    "port-forward",
    `pod/${t.pod}`,
    `${LINK_PORT}:${LINK_PORT}`,
    "--address=127.0.0.1"
  );
// A plain open brings the browser to the front. No background or hidden flags.
export const browserArgv = (url: string) => ["open", url];

function shellQuote(value: string) {
  if (hasControl(value)) throw new Error("unsafe path");
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

export function helperCommand(
  t: LinkTarget,
  paths: { bun: string; script: string; status: string }
) {
  const words = [
    paths.bun,
    paths.script,
    "helper",
    "--kubeconfig",
    t.kubeconfig,
    "--context",
    t.context,
    "--namespace",
    t.namespace,
    "--pod",
    t.pod,
    "--uid",
    t.uid,
    "--status",
    paths.status,
  ];
  return `exec ${words.map(shellQuote).join(" ")}`;
}

export function terminalScript(command: string) {
  const text = command.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
  return `tell application "Terminal"\nactivate\ndo script "${text}"\nend tell`;
}

export function createLoginProbe(url = LINK_URL) {
  return async (timeoutMs: number): Promise<LoginProbe | undefined> => {
    try {
      const response = await fetch(url, {
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
      // Only the status and whether a redirect target exists. The target itself
      // carries the sign-in state and is never read out.
      const probe = { status: response.status, hasLocation: response.headers.has("location") };
      await response.body?.cancel();
      return probe;
    } catch {
      return undefined;
    }
  };
}

// True only when nothing answers on the port and this process can bind it.
export function createPortCheck(port = LINK_PORT) {
  return async () => {
    const answered = await Bun.connect({
      hostname: "127.0.0.1",
      port,
      socket: {
        data() {},
        open(socket) {
          socket.end();
        },
      },
    }).then(
      () => true,
      () => false
    );
    if (answered) return false;
    try {
      Bun.listen({ hostname: "127.0.0.1", port, socket: { data() {} } }).stop(true);
      return true;
    } catch {
      return false;
    }
  };
}

// Starts a foreground forward process and reads only its own announcement line.
export function spawnForward(argv: string[]): Forward {
  const proc = Bun.spawn(argv, {
    stdout: "pipe",
    stderr: "ignore",
    stdin: "ignore",
    killSignal: "SIGKILL",
  });
  let exited = false;
  void proc.exited.then(() => {
    exited = true;
  });
  let markReady: (value: boolean) => void = () => undefined;
  const announced = new Promise<boolean>((resolve) => {
    markReady = resolve;
  });
  void (async () => {
    const decoder = new TextDecoder();
    let pending = "";
    try {
      for await (const chunk of proc.stdout) {
        pending += decoder.decode(chunk, { stream: true });
        const lines = pending.split("\n");
        pending = lines.pop() ?? "";
        if (lines.some(forwardReady)) markReady(true);
      }
    } catch {
      // intentional-swallow: a broken pipe means the process ended; ready stays false.
    }
    markReady(false);
  })();
  return {
    ready: (timeoutMs) => Promise.race([announced, Bun.sleep(timeoutMs).then(() => false)]),
    alive: () => !exited,
    stop: () => {
      try {
        proc.kill("SIGKILL");
      } catch {
        // intentional-swallow: the process is already gone.
      }
    },
  };
}

const isPrivateDir = (path: string) => {
  const info = lstatSync(path);
  return info.isDirectory() && (info.mode & 0o077) === 0 && info.uid === process.getuid?.();
};
const readStatus = (path: string): HelperStatus | undefined => {
  try {
    const text = readFileSync(path, "utf8").trim();
    return text === "opened" || text === "failed" ? text : undefined;
  } catch {
    return undefined;
  }
};

// A private status-only channel. It carries "opened" or "failed", never a code.
export function createStatusChannel() {
  const dir = mkdtempSync(join(tmpdir(), "reviewer-link-"));
  const path = join(dir, "status");
  return {
    path,
    async wait(timeoutMs: number) {
      const until = Date.now() + timeoutMs;
      while (Date.now() < until) {
        const status = readStatus(path);
        if (status) return status;
        await Bun.sleep(Math.max(1, Math.min(200, until - Date.now())));
      }
      return readStatus(path);
    },
    close: () => rmSync(dir, { recursive: true, force: true }),
  };
}

export function writeStatus(path: string, status: HelperStatus) {
  if (!isPrivateDir(dirname(path))) throw new Error("the status channel is not private");
  writeFileSync(path, status, { flag: "wx", mode: 0o600 });
}

async function capture(argv: string[], timeoutMs: number) {
  const proc = Bun.spawn(argv, {
    stdout: "pipe",
    stderr: "ignore",
    stdin: "ignore",
    timeout: timeoutMs,
    killSignal: "SIGKILL",
  });
  const [text, status] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  return { text, ok: status === 0 };
}

function kubeconfigIsPrivate(path: string) {
  try {
    const info = lstatSync(path);
    return info.isFile() && (info.mode & 0o077) === 0 && info.uid === process.getuid?.();
  } catch {
    return false;
  }
}

const kubeAdapters = {
  checkKubeconfig: async (path: string) => kubeconfigIsPrivate(path),
  async currentContext(t: LinkTarget, timeoutMs: number) {
    return (await capture(currentContextArgv(t), timeoutMs)).text.trim();
  },
  async inspectPod(t: LinkTarget, timeoutMs: number): Promise<PodState | undefined> {
    const result = await capture(inspectPodArgv(t), timeoutMs);
    return result.ok ? parsePod(JSON.parse(result.text)) : undefined;
  },
  portFree: createPortCheck(),
  now: () => Date.now(),
};

function createLauncherAdapters(): LauncherAdapters {
  let channel: ReturnType<typeof createStatusChannel> | undefined;
  return {
    ...kubeAdapters,
    openChannel() {
      channel = createStatusChannel();
      return channel.path;
    },
    closeChannel: () => channel?.close(),
    async openTerminal(t, statusPath, timeoutMs) {
      const command = helperCommand(t, {
        bun: process.execPath,
        script: import.meta.path,
        status: statusPath,
      });
      if (!(await capture(["osascript", "-e", terminalScript(command)], timeoutMs)).ok) {
        throw new Error("osascript failed");
      }
    },
    awaitStatus: async (timeoutMs) => channel?.wait(timeoutMs),
  };
}

function createHelperAdapters(statusPath: string): HelperAdapters {
  return {
    ...kubeAdapters,
    isTty: () => Boolean(process.stdin.isTTY && process.stdout.isTTY),
    startForward: (t) => spawnForward(forwardArgv(t)),
    probeLogin: (timeoutMs) => createLoginProbe()(timeoutMs),
    launcherActive: () => isPrivateDir(dirname(statusPath)),
    async openBrowser(url, timeoutMs) {
      if (!(await capture(browserArgv(url), timeoutMs)).ok) throw new Error("open failed");
    },
    report: (status) => writeStatus(statusPath, status),
    onSignal(handler) {
      const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
      let active = true;
      const onSignal = () => {
        if (!active) return;
        handler();
        process.exit(130);
      };
      for (const signal of signals) process.on(signal, onSignal);
      // The process exits right after the helper returns, so deactivating is enough.
      return () => {
        active = false;
      };
    },
    async readChallenge(t, timeoutMs) {
      const result = await capture(challengeArgv(t), timeoutMs);
      return result.ok ? result.text : undefined;
    },
    // A synchronous write, so a signal handler's clear reaches the terminal at once.
    write: (text) => void writeSync(1, text),
    async waitForDismiss(timeoutMs) {
      const entered = (async () => {
        for await (const _line of console) return;
      })();
      await Promise.race([entered, Bun.sleep(timeoutMs)]);
    },
    sleep: (ms) => Bun.sleep(ms),
  };
}

function parseArgs(argv: string[]) {
  const read = (name: string) => {
    const at = argv.indexOf(`--${name}`);
    return at >= 0 ? (argv[at + 1] ?? "") : "";
  };
  const target: LinkTarget = {
    kubeconfig: read("kubeconfig"),
    context: read("context"),
    namespace: read("namespace"),
    pod: read("pod"),
    uid: read("uid"),
  };
  return { target, status: read("status") };
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const { target, status } = parseArgs(argv);
  if (argv[0] === "helper") {
    if (!validPath(status)) process.exit(1);
    process.exit((await runHelper(target, createHelperAdapters(status))) === "shown" ? 0 : 1);
  }
  const result = await createLauncher(createLauncherAdapters()).run(target, {
    execute: argv.includes("--execute"),
  });
  process.stdout.write(`${result.plan.map((step) => `- ${step}`).join("\n")}\n${result.message}\n`);
  // Who calls this from a program gets the reason from there.
  if (result.status === "aborted") process.stderr.write(`${result.message}\n`);
  process.exit(result.status === "aborted" ? 1 : 0);
}
