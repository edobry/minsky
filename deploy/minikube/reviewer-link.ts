#!/usr/bin/env bun
// Mac operator launcher for the first Reviewer link. It opens the local login page
// and a private Terminal.app window that waits for the one-time confirmation code.
// The code is read only inside that window, held in memory, shown once and cleared.
import { lstatSync } from "node:fs";
import { posix } from "node:path";

export const LINK_URL = "http://127.0.0.1:1455/login";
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
const CALL_CAP_MS = 10_000;
const POLL_MS = 1000;
const CLOCK_SKEW_MS = 60_000;
const SAFE_NAME = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/;
const hasControl = (text: string) =>
  [...text].some((char) => {
    const code = char.codePointAt(0) ?? 0;
    return code < 0x20 || code === 0x7f;
  });
const CHALLENGE = /^[0-9a-f]{12}\n?$/;
export const CLEAR_DISPLAY = "\x1b[2J\x1b[3J\x1b[H";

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

function validTarget(target: LinkTarget) {
  const config = target.kubeconfig;
  return (
    typeof config === "string" &&
    config.length > 1 &&
    config.length < 4096 &&
    posix.isAbsolute(config) &&
    posix.normalize(config) === config &&
    !hasControl(config) &&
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

export type LauncherAdapters = {
  checkKubeconfig(path: string): Promise<boolean>;
  currentContext(target: LinkTarget, timeoutMs: number): Promise<string>;
  inspectPod(target: LinkTarget, timeoutMs: number): Promise<PodState | undefined>;
  probeLogin(timeoutMs: number): Promise<LoginProbe | undefined>;
  openTerminal(target: LinkTarget, timeoutMs: number): Promise<void>;
  openBrowser(url: string, timeoutMs: number): Promise<void>;
  now(): number;
};
export type LaunchResult = {
  status: "preview" | "launched" | "aborted";
  message: string;
  plan: string[];
};

export function createLauncher(adapters: LauncherAdapters) {
  const launched = new Set<string>();
  async function run(target: LinkTarget, options: { execute: boolean }): Promise<LaunchResult> {
    const plan = [
      `check the private kubeconfig, context ${target.context} and pod ${target.pod} (uid ${target.uid})`,
      `check the pod's ${CONTAINER} container runs the link command`,
      `check ${LINK_URL} answers with a redirect`,
      "open a private Terminal.app window that waits for the one-time code",
      `open ${LINK_URL} in the browser`,
    ];
    const abort = (message: string): LaunchResult => ({ status: "aborted", message, plan });
    if (!validTarget(target)) return abort("the target is not a link pod identity");
    if (!options.execute) {
      return { status: "preview", message: "Preview only. Re-run with --execute.", plan };
    }
    if (launched.has(target.uid)) return abort("this pod was already launched");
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
      const wait = budget(expiry, adapters.now());
      if (wait <= 0) return abort("the link window has expired");
      if (!loginReady(await adapters.probeLogin(wait))) {
        return abort("the local login page is not answering with a redirect");
      }
    } catch {
      return abort("the cluster could not be checked");
    }
    launched.add(target.uid);
    try {
      const wait = budget(expiry, adapters.now());
      if (wait <= 0) return abort("the link window has expired");
      await adapters.openTerminal(target, wait);
    } catch {
      return abort("the private terminal could not be opened");
    }
    try {
      const wait = budget(expiry, adapters.now());
      if (wait <= 0) return abort("the link window has expired; close the private terminal");
      await adapters.openBrowser(LINK_URL, wait);
    } catch {
      return abort("the browser could not be opened; close the private terminal and retry");
    }
    return { status: "launched", message: "Opened the login page and private terminal.", plan };
  }
  return { run };
}

export type HelperAdapters = {
  isTty(): boolean;
  checkKubeconfig(path: string): Promise<boolean>;
  currentContext(target: LinkTarget, timeoutMs: number): Promise<string>;
  inspectPod(target: LinkTarget, timeoutMs: number): Promise<PodState | undefined>;
  readChallenge(target: LinkTarget, timeoutMs: number): Promise<string | undefined>;
  write(text: string): void;
  waitForDismiss(timeoutMs: number): Promise<void>;
  sleep(ms: number): Promise<void>;
  now(): number;
};

export async function runHelper(
  target: LinkTarget,
  adapters: HelperAdapters
): Promise<"shown" | "aborted"> {
  const stop = (reason: string) => {
    adapters.write(`Stopped: ${reason}. Cancel the browser confirmation.\n`);
    return "aborted" as const;
  };
  if (!validTarget(target) || !adapters.isTty()) return stop("no private terminal");
  let expiry = adapters.now() + WINDOW_MS;
  let code: string | undefined;
  try {
    if (!(await adapters.checkKubeconfig(target.kubeconfig))) return stop("kubeconfig not private");
    if ((await adapters.currentContext(target, CALL_CAP_MS)) !== target.context) {
      return stop("context changed");
    }
    adapters.write(`Waiting for the one-time code from ${target.pod}...\n`);
    while (code === undefined) {
      let wait = budget(expiry, adapters.now());
      if (wait <= 0) return stop("timed out");
      const pod = await adapters.inspectPod(target, wait);
      const problem = podProblem(target, pod, adapters.now());
      if (problem || !pod) return stop(problem ?? "the link pod is not present");
      expiry = Math.min(expiry, pod.startedAtMs + WINDOW_MS);
      wait = budget(expiry, adapters.now());
      if (wait <= 0) return stop("timed out");
      const challenge = parseChallenge((await adapters.readChallenge(target, wait)) ?? "");
      if (challenge.state === "malformed") return stop("the challenge was malformed");
      if (challenge.state === "code") {
        // kubectl exec addresses the pod by name. Recheck its UID after reading.
        const remaining = budget(expiry, adapters.now());
        if (remaining <= 0) return stop("timed out");
        const current = await adapters.inspectPod(target, remaining);
        const changed = podProblem(target, current, adapters.now());
        if (changed || adapters.now() >= expiry) return stop(changed ?? "timed out");
        code = challenge.code;
      } else {
        await adapters.sleep(Math.min(POLL_MS, Math.max(budget(expiry, adapters.now()), 1)));
      }
    }
  } catch {
    return stop("the code could not be read");
  }
  try {
    adapters.write(
      `One-time code: ${code}\nType it into the Reviewer confirmation page, then press Enter here to clear it.\n`
    );
    await adapters.waitForDismiss(Math.max(expiry - adapters.now(), 1));
  } finally {
    code = undefined;
    adapters.write(CLEAR_DISPLAY);
  }
  return "shown";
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
// A plain open brings the browser to the front. No background or hidden flags.
export const browserArgv = (url: string) => ["open", url];

function shellQuote(value: string) {
  if (hasControl(value)) throw new Error("unsafe path");
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

export function helperCommand(t: LinkTarget, paths: { bun: string; script: string }) {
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
  now: () => Date.now(),
};

const launcherAdapters: LauncherAdapters = {
  ...kubeAdapters,
  probeLogin: (timeoutMs) => createLoginProbe()(timeoutMs),
  async openTerminal(t, timeoutMs) {
    const command = helperCommand(t, { bun: process.execPath, script: import.meta.path });
    if (!(await capture(["osascript", "-e", terminalScript(command)], timeoutMs)).ok) {
      throw new Error("osascript failed");
    }
  },
  async openBrowser(url, timeoutMs) {
    if (!(await capture(browserArgv(url), timeoutMs)).ok) throw new Error("open failed");
  },
};

const helperAdapters: HelperAdapters = {
  ...kubeAdapters,
  isTty: () => Boolean(process.stdin.isTTY && process.stdout.isTTY),
  async readChallenge(t, timeoutMs) {
    const result = await capture(challengeArgv(t), timeoutMs);
    return result.ok ? result.text : undefined;
  },
  write: (text) => void process.stdout.write(text),
  async waitForDismiss(timeoutMs) {
    const entered = (async () => {
      for await (const _line of console) return;
    })();
    await Promise.race([entered, Bun.sleep(timeoutMs)]);
  },
  sleep: (ms) => Bun.sleep(ms),
};

function parseTarget(argv: string[]): LinkTarget {
  const read = (name: string) => {
    const at = argv.indexOf(`--${name}`);
    return at >= 0 ? (argv[at + 1] ?? "") : "";
  };
  return {
    kubeconfig: read("kubeconfig"),
    context: read("context"),
    namespace: read("namespace"),
    pod: read("pod"),
    uid: read("uid"),
  };
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const target = parseTarget(argv);
  if (argv[0] === "helper") {
    process.exit((await runHelper(target, helperAdapters)) === "shown" ? 0 : 1);
  }
  const result = await createLauncher(launcherAdapters).run(target, {
    execute: argv.includes("--execute"),
  });
  process.stdout.write(`${result.plan.map((step) => `- ${step}`).join("\n")}\n${result.message}\n`);
  process.exit(result.status === "aborted" ? 1 : 0);
}
