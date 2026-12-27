import { describe, expect, test } from "bun:test";
import { untilTrue } from "../../packages/shared/src/test-support/fake-clock";
import {
  CLEAR_DISPLAY,
  LAUNCH_WAIT_MS,
  LINK_COMMAND,
  LINK_URL,
  READY_MS,
  WINDOW_MS,
  browserArgv,
  challengeArgv,
  createLauncher,
  createLoginProbe,
  createPortCheck,
  createStatusChannel,
  currentContextArgv,
  forwardArgv,
  forwardReady,
  helperCommand,
  inspectPodArgv,
  kubectlArgv,
  loginReady,
  parseChallenge,
  parsePod,
  runHelper,
  spawnForward,
  terminalScript,
  writeStatus,
  type Forward,
  type HelperAdapters,
  type HelperStatus,
  type LauncherAdapters,
  type LinkTarget,
  type PodState,
} from "./reviewer-link";

const SECRET = "aabbccddeeff";
const TRY_OVER = "This try is over";
const NOW = Date.parse("2026-01-01T00:10:00Z");
const target: LinkTarget = {
  kubeconfig: "/Users/operator/.private/minsky-trial.kubeconfig",
  context: "minsky-trial",
  namespace: "minsky-trial",
  pod: "reviewer-link-abc",
  uid: "uid-1",
};
const freshPod: PodState = {
  uid: "uid-1",
  phase: "Running",
  startedAtMs: NOW - 60_000,
  deleting: false,
  containerRunning: true,
  command: [...LINK_COMMAND],
};
const readyProbe = { status: 302, hasLocation: true };
const STATUS_PATH = "/private/tmp/reviewer-link-x/status";

function launcherFixture(overrides: Partial<LauncherAdapters> = {}) {
  const calls: string[] = [];
  const timeouts: number[] = [];
  const bound = (name: string, ms: number) => {
    calls.push(name);
    timeouts.push(ms);
  };
  const adapters: LauncherAdapters = {
    checkKubeconfig: async () => {
      calls.push("kubeconfig");
      return true;
    },
    currentContext: async (_t, ms) => {
      bound("context", ms);
      return target.context;
    },
    inspectPod: async (_t, ms) => {
      bound("pod", ms);
      return freshPod;
    },
    portFree: async () => {
      calls.push("port");
      return true;
    },
    openChannel: () => {
      calls.push("channel");
      return STATUS_PATH;
    },
    closeChannel: () => {
      calls.push("close");
    },
    openTerminal: async (_t, statusPath, ms) => {
      bound(`terminal:${statusPath}`, ms);
    },
    awaitStatus: async (ms) => {
      bound("status", ms);
      return "opened";
    },
    now: () => NOW,
    ...overrides,
  };
  return { calls, timeouts, adapters };
}

describe("launcher", () => {
  test("preview has no effect", async () => {
    const { adapters, calls } = launcherFixture();
    const result = await createLauncher(adapters).run(target, { execute: false });
    expect(result.status).toBe("preview");
    expect(calls).toEqual([]);
    expect(result.plan.join("\n")).toContain(LINK_URL);
  });

  test("execute checks first, then opens the helper terminal, then waits for its report", async () => {
    const { adapters, calls } = launcherFixture();
    const result = await createLauncher(adapters).run(target, { execute: true });
    expect(result.status).toBe("launched");
    expect(calls).toEqual([
      "kubeconfig",
      "context",
      "pod",
      "port",
      "channel",
      `terminal:${STATUS_PATH}`,
      "status",
      "close",
    ]);
  });

  test("the launcher itself has no browser adapter: only the helper opens the login page", () => {
    const { adapters } = launcherFixture();
    expect(Object.keys(adapters).some((key) => /browser|probe|forward/i.test(key))).toBe(false);
  });

  const cancellations: [string, Partial<LauncherAdapters>][] = [
    ["kubeconfig not private", { checkKubeconfig: async () => false }],
    ["changed context", { currentContext: async () => "other-cluster" }],
    ["changed pod identity", { inspectPod: async () => ({ ...freshPod, uid: "uid-2" }) }],
    ["missing pod", { inspectPod: async () => undefined }],
    ["terminating pod", { inspectPod: async () => ({ ...freshPod, deleting: true }) }],
    ["finished pod", { inspectPod: async () => ({ ...freshPod, phase: "Succeeded" }) }],
    [
      "container not running",
      { inspectPod: async () => ({ ...freshPod, containerRunning: false }) },
    ],
    [
      "enroll command in the container",
      {
        inspectPod: async () => ({
          ...freshPod,
          command: [...LINK_COMMAND.slice(0, -1), "enroll"],
        }),
      },
    ],
    [
      "extra container argument",
      { inspectPod: async () => ({ ...freshPod, command: [...LINK_COMMAND, "--extra"] }) },
    ],
    [
      "missing container command",
      { inspectPod: async () => ({ ...freshPod, command: undefined }) },
    ],
    ["invalid start time", { inspectPod: async () => ({ ...freshPod, startedAtMs: Number.NaN }) }],
    [
      "start time in the future",
      { inspectPod: async () => ({ ...freshPod, startedAtMs: NOW + 10 * 60_000 }) },
    ],
    [
      "expired pod",
      { inspectPod: async () => ({ ...freshPod, startedAtMs: NOW - WINDOW_MS - 1 }) },
    ],
    [
      "cluster check failure",
      {
        inspectPod: async () => {
          throw new Error("kubectl failed");
        },
      },
    ],
    ["an occupied port (existing forward or listener)", { portFree: async () => false }],
  ];
  for (const [name, change] of cancellations) {
    test(`aborts before opening any terminal for ${name}`, async () => {
      const { adapters, calls } = launcherFixture(change);
      const result = await createLauncher(adapters).run(target, { execute: true });
      expect(result.status).toBe("aborted");
      expect(calls.some((c) => c.startsWith("terminal"))).toBe(false);
      expect(calls).not.toContain("channel");
    });
  }

  test("a started terminal is not readiness: no report means abort and a closed channel", async () => {
    const { adapters, calls } = launcherFixture({ awaitStatus: async () => undefined });
    const result = await createLauncher(adapters).run(target, { execute: true });
    expect(result.status).toBe("aborted");
    expect(result.message).toContain("did not report");
    expect(calls.at(-1)).toBe("close");
  });

  test("a helper that reports failure aborts", async () => {
    const { adapters } = launcherFixture({ awaitStatus: async () => "failed" });
    const result = await createLauncher(adapters).run(target, { execute: true });
    expect(result.status).toBe("aborted");
    expect(result.message).toContain("could not open the login page");
  });

  test("a failed status wait aborts instead of throwing", async () => {
    const { adapters } = launcherFixture({
      awaitStatus: async () => {
        throw new Error("channel gone");
      },
    });
    expect((await createLauncher(adapters).run(target, { execute: true })).status).toBe("aborted");
  });

  test("terminal failure aborts, never waits for a report, and closes the channel", async () => {
    const { adapters, calls } = launcherFixture({
      openTerminal: async () => {
        throw new Error("no terminal");
      },
    });
    const result = await createLauncher(adapters).run(target, { execute: true });
    expect(result.status).toBe("aborted");
    expect(calls).not.toContain("status");
    expect(calls.at(-1)).toBe("close");
  });

  test("a channel that cannot be created aborts before any terminal", async () => {
    const { adapters, calls } = launcherFixture({
      openChannel: () => {
        throw new Error("no tmp");
      },
    });
    expect((await createLauncher(adapters).run(target, { execute: true })).status).toBe("aborted");
    expect(calls.some((c) => c.startsWith("terminal"))).toBe(false);
  });

  const unsafeTargets: [string, Partial<LinkTarget>][] = [
    ["relative kubeconfig", { kubeconfig: "private/kubeconfig" }],
    ["non-normalized kubeconfig", { kubeconfig: "/Users/operator/../other/config" }],
    ["kubeconfig with a newline", { kubeconfig: "/Users/operator/a\nb" }],
    ["kubeconfig with an escape byte", { kubeconfig: "/Users/operator/\x1b[2J" }],
    ["empty kubeconfig", { kubeconfig: "" }],
    ["odd namespace", { namespace: "Bad Name" }],
    ["odd pod", { pod: "pod;rm" }],
  ];
  for (const [name, change] of unsafeTargets) {
    test(`rejects ${name} before any adapter call`, async () => {
      const { adapters, calls } = launcherFixture();
      const result = await createLauncher(adapters).run(
        { ...target, ...change },
        { execute: true }
      );
      expect(result.status).toBe("aborted");
      expect(calls).toEqual([]);
    });
  }

  test("the terminal start and the report wait never outlive the remaining window", async () => {
    const remaining = 2000;
    const { adapters, timeouts } = launcherFixture({
      inspectPod: async () => ({ ...freshPod, startedAtMs: NOW - WINDOW_MS + remaining }),
    });
    expect((await createLauncher(adapters).run(target, { execute: true })).status).toBe("launched");
    const [context, terminal, status] = [timeouts[0], timeouts[1], timeouts[2]];
    expect(context).toBeGreaterThan(0);
    for (const ms of [terminal, status]) {
      expect(ms).toBeGreaterThan(0);
      expect(ms).toBeLessThanOrEqual(remaining);
    }
  });

  test("with a full window the report wait is the helper readiness limit plus margin", async () => {
    const { adapters, timeouts } = launcherFixture();
    await createLauncher(adapters).run(target, { execute: true });
    expect(timeouts.at(-1)).toBe(LAUNCH_WAIT_MS);
    expect(LAUNCH_WAIT_MS).toBeGreaterThan(READY_MS);
  });
});

function helperFixture(overrides: Partial<HelperAdapters> = {}, pod: Partial<PodState> = {}) {
  const out: string[] = [];
  const events: string[] = [];
  const timeouts: number[] = [];
  let reads = 0;
  let dismissed = false;
  let stops = 0;
  let forwardAlive = true;
  let signal: (() => void) | undefined;
  const forward: Forward = {
    ready: async (ms) => {
      timeouts.push(ms);
      events.push("ready");
      return true;
    },
    alive: () => forwardAlive && stops === 0,
    stop: () => {
      stops += 1;
    },
  };
  const adapters: HelperAdapters = {
    isTty: () => true,
    checkKubeconfig: async () => true,
    currentContext: async (_t, ms) => {
      timeouts.push(ms);
      return target.context;
    },
    inspectPod: async (_t, ms) => {
      timeouts.push(ms);
      events.push("pod");
      return dismissed ? { ...freshPod, ...pod, phase: "Succeeded" } : { ...freshPod, ...pod };
    },
    portFree: async () => {
      events.push("port");
      return true;
    },
    startForward: () => {
      events.push("forward");
      return forward;
    },
    probeLogin: async (ms) => {
      timeouts.push(ms);
      events.push("login");
      return readyProbe;
    },
    launcherActive: () => true,
    openBrowser: async (url, ms) => {
      timeouts.push(ms);
      events.push(`browser:${url}`);
    },
    report: (status) => {
      events.push(`report:${status}`);
    },
    onSignal: (handler) => {
      signal = handler;
      events.push("signals-on");
      return () => {
        signal = undefined;
        events.push("signals-off");
      };
    },
    readChallenge: async (_t, ms) => {
      timeouts.push(ms);
      reads += 1;
      return reads < 3 ? undefined : `${SECRET}\n`;
    },
    write: (text) => out.push(text),
    waitForDismiss: async (ms) => {
      timeouts.push(ms);
      dismissed = true;
      events.push("dismiss");
    },
    sleep: async (ms) => {
      timeouts.push(ms);
    },
    now: () => NOW,
    ...overrides,
  };
  return {
    adapters,
    out,
    events,
    timeouts,
    reads: () => reads,
    stops: () => stops,
    killForward: () => {
      forwardAlive = false;
    },
    fire: () => signal?.(),
  };
}

const reported = (events: string[]): HelperStatus[] =>
  events.filter((e) => e.startsWith("report:")).map((e) => e.slice(7) as HelperStatus);

describe("private helper", () => {
  test("owns the forward: port, forward, ready, pod, login, then the browser, then reports opened", async () => {
    const { adapters, events } = helperFixture();
    expect(await runHelper(target, adapters)).toBe("shown");
    const order = events.filter((e) => !["signals-on", "signals-off", "dismiss"].includes(e));
    const at = (name: string) => order.indexOf(name);
    expect(order.slice(0, 5)).toEqual(["pod", "port", "forward", "ready", "pod"]);
    expect(at("login")).toBeGreaterThan(at("ready"));
    expect(at(`browser:${LINK_URL}`)).toBeGreaterThan(at("login"));
    expect(at("report:opened")).toBeGreaterThan(at(`browser:${LINK_URL}`));
    expect(reported(events)).toEqual(["opened"]);
  });

  test("waits for delayed readiness, shows the code once, then clears the display", async () => {
    const { adapters, out } = helperFixture();
    expect(await runHelper(target, adapters)).toBe("shown");
    expect(out.filter((t) => t.includes(SECRET))).toHaveLength(1);
    expect(out.findLastIndex((t) => t === CLEAR_DISPLAY)).toBeGreaterThan(
      out.findIndex((t) => t.includes(SECRET))
    );
  });

  test("dismissing the code does not stop the forward; the pod ending does", async () => {
    let stopsAtDismissal = -1;
    let stopsAfterDismissal = -1;
    const f = helperFixture({
      waitForDismiss: async () => {
        stopsAtDismissal = f.stops();
        f.events.push("dismiss");
      },
    });
    // The pod keeps running for two more polls after dismissal, then ends.
    let polls = 0;
    const base = f.adapters.inspectPod;
    f.adapters.inspectPod = async (t, ms) => {
      if (f.events.includes("dismiss")) {
        polls += 1;
        stopsAfterDismissal = f.stops();
        return polls < 3 ? freshPod : { ...freshPod, phase: "Succeeded" };
      }
      return base(t, ms);
    };
    expect(await runHelper(target, f.adapters)).toBe("shown");
    expect(stopsAtDismissal).toBe(0);
    expect(polls).toBe(3);
    expect(stopsAfterDismissal).toBe(0);
    expect(f.stops()).toBeGreaterThan(0);
  });

  test("keeps the forward until the window closes, then stops it", async () => {
    let clock = NOW;
    let polledAfterDismissal = 0;
    const f = helperFixture({
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    });
    f.adapters.inspectPod = async () => {
      if (f.events.includes("dismiss")) polledAfterDismissal += 1;
      return freshPod;
    };
    expect(await runHelper(target, f.adapters)).toBe("shown");
    expect(polledAfterDismissal).toBeGreaterThan(1);
    expect(clock).toBeGreaterThanOrEqual(freshPod.startedAtMs + WINDOW_MS);
    expect(f.stops()).toBeGreaterThan(0);
  });

  test("the forward dying after dismissal ends the confirmation wait", async () => {
    const f = helperFixture();
    f.adapters.waitForDismiss = async () => {
      f.events.push("dismiss");
      f.killForward();
    };
    expect(await runHelper(target, f.adapters)).toBe("shown");
  });

  test("the forward dying while the code is shown ends the try without Enter", async () => {
    const f = helperFixture();
    f.adapters.waitForDismiss = () => {
      f.killForward();
      return new Promise<void>(() => undefined);
    };
    expect(await runHelper(target, f.adapters)).toBe("shown");
    expect(f.out.join("")).toContain(TRY_OVER);
    expect(f.stops()).toBeGreaterThan(0);
  });

  /** Answers like `helperFixture`, but after the code was read, each check gets the next answer. */
  function watched(...answers: (PodState | undefined)[]) {
    let checks = 0;
    let pressEnter: () => void = () => undefined;
    let shown = false;
    const f = helperFixture({
      waitForDismiss: () =>
        new Promise<void>((resolve) => {
          shown = true;
          pressEnter = resolve;
        }),
    });
    f.adapters.inspectPod = async () => {
      if (!shown) return freshPod;
      const answer = checks < answers.length ? answers[checks] : freshPod;
      checks += 1;
      // The person presses Enter after several checks, if nothing ended the try before.
      if (checks === answers.length + 2) pressEnter();
      if (checks > answers.length + 4) return { ...freshPod, phase: "Succeeded" };
      return answer;
    };
    return f;
  }

  test("one check that gets no answer does not end a try while the code is typed", async () => {
    const f = watched(undefined, freshPod, undefined, undefined);
    expect(await runHelper(target, f.adapters)).toBe("shown");
    expect(f.out.join("")).not.toContain(TRY_OVER);
    expect(f.out.join("")).toContain("Code cleared.");
  });

  test("a pod that gives no answer several times in a row ends the try", async () => {
    const f = watched(undefined, undefined, undefined);
    expect(await runHelper(target, f.adapters)).toBe("shown");
    expect(f.out.join("")).toContain(TRY_OVER);
  });

  test("allows the remaining link window for typing the code", async () => {
    let dismissMs = -1;
    const f = helperFixture();
    const dismiss = f.adapters.waitForDismiss;
    f.adapters.waitForDismiss = async (ms) => {
      dismissMs = ms;
      await dismiss(ms);
    };
    expect(await runHelper(target, f.adapters)).toBe("shown");
    expect(dismissMs).toBe(freshPod.startedAtMs + WINDOW_MS - NOW);
  });

  test("withholds a code if the pod changed during the read", async () => {
    let replaced = false;
    const { adapters, out, events } = helperFixture({
      inspectPod: async () => (replaced ? { ...freshPod, uid: "uid-9" } : freshPod),
      readChallenge: async () => {
        replaced = true;
        return SECRET;
      },
    });
    expect(await runHelper(target, adapters)).toBe("aborted");
    expect(out.join("")).not.toContain(SECRET);
    expect(events).not.toContain("dismiss");
  });

  test("clears the display and stops the forward even if dismissal fails", async () => {
    const f = helperFixture({
      waitForDismiss: async () => {
        throw new Error("closed");
      },
    });
    await expect(runHelper(target, f.adapters)).rejects.toThrow("closed");
    expect(f.out.at(-1)).toBe(CLEAR_DISPLAY);
    expect(f.stops()).toBeGreaterThan(0);
  });

  test("refuses a non-interactive terminal without starting anything", async () => {
    const { adapters, events, reads, out } = helperFixture({ isTty: () => false });
    expect(await runHelper(target, adapters)).toBe("aborted");
    expect(reads()).toBe(0);
    expect(events).not.toContain("forward");
    expect(reported(events)).toEqual(["failed"]);
    expect(out.join("")).not.toContain(SECRET);
  });

  test("refuses a kubeconfig that is not private without starting anything", async () => {
    const { adapters, reads, events } = helperFixture({ checkKubeconfig: async () => false });
    expect(await runHelper(target, adapters)).toBe("aborted");
    expect(reads()).toBe(0);
    expect(events).not.toContain("forward");
  });

  const drift: [string, Partial<HelperAdapters>][] = [
    ["context drift", { currentContext: async () => "other" }],
    ["pod replacement", { inspectPod: async () => ({ ...freshPod, uid: "uid-9" }) }],
    ["pod gone", { inspectPod: async () => undefined }],
    ["expiry", { inspectPod: async () => ({ ...freshPod, startedAtMs: NOW - 9 * 60_000 }) }],
    ["invalid start time", { inspectPod: async () => ({ ...freshPod, startedAtMs: Number.NaN }) }],
    [
      "a different container command",
      { inspectPod: async () => ({ ...freshPod, command: ["bun", "run", "other.ts", "link"] }) },
    ],
    ["a stopped container", { inspectPod: async () => ({ ...freshPod, containerRunning: false }) }],
  ];
  for (const [name, change] of drift) {
    test(`aborts on ${name} before any forward, browser or challenge read`, async () => {
      const { adapters, out, reads, events } = helperFixture(change);
      expect(await runHelper(target, adapters)).toBe("aborted");
      expect(reads()).toBe(0);
      expect(events).not.toContain("forward");
      expect(events.some((e) => e.startsWith("browser"))).toBe(false);
      expect(reported(events)).toEqual(["failed"]);
      expect(out.join("")).not.toContain(SECRET);
    });
  }

  test("an occupied port is refused: no forward is started and no browser opens", async () => {
    const { adapters, events, stops } = helperFixture({ portFree: async () => false });
    expect(await runHelper(target, adapters)).toBe("aborted");
    expect(events).not.toContain("forward");
    expect(events).not.toContain("login");
    expect(events.some((e) => e.startsWith("browser"))).toBe(false);
    expect(reported(events)).toEqual(["failed"]);
    expect(stops()).toBe(0);
  });

  test("a forward that never reports ready (lost the bind) never opens the browser", async () => {
    const f = helperFixture();
    f.adapters.startForward = () => ({
      ready: async () => false,
      alive: () => false,
      stop: () => {
        f.events.push("stopped");
      },
    });
    expect(await runHelper(target, f.adapters)).toBe("aborted");
    expect(f.events).not.toContain("login");
    expect(f.events.some((e) => e.startsWith("browser"))).toBe(false);
    expect(f.events).toContain("stopped");
  });

  test("a forward that announces ready but is already dead never opens the browser", async () => {
    const f = helperFixture();
    f.adapters.startForward = () => ({
      ready: async () => true,
      alive: () => false,
      stop: () => undefined,
    });
    expect(await runHelper(target, f.adapters)).toBe("aborted");
    expect(f.events.some((e) => e.startsWith("browser"))).toBe(false);
  });

  test("the forward dying during the login probe never opens the browser", async () => {
    const f = helperFixture();
    f.adapters.probeLogin = async () => {
      f.killForward();
      return readyProbe;
    };
    expect(await runHelper(target, f.adapters)).toBe("aborted");
    expect(f.events.some((e) => e.startsWith("browser"))).toBe(false);
    expect(f.stops()).toBeGreaterThan(0);
  });

  test("any redirect from a listener that is not this forward is not enough: the pod UID is rechecked after ready", async () => {
    let inspections = 0;
    const f = helperFixture({
      inspectPod: async () => {
        inspections += 1;
        return inspections === 1 ? freshPod : { ...freshPod, uid: "uid-9" };
      },
    });
    expect(await runHelper(target, f.adapters)).toBe("aborted");
    expect(f.events).not.toContain("login");
    expect(f.events.some((e) => e.startsWith("browser"))).toBe(false);
    expect(f.stops()).toBeGreaterThan(0);
  });

  const loginFailures: [string, Awaited<ReturnType<HelperAdapters["probeLogin"]>>][] = [
    ["unreachable login", undefined],
    ["login answering 200", { status: 200, hasLocation: false }],
    ["redirect without location", { status: 302, hasLocation: false }],
    ["login rejecting the request", { status: 400, hasLocation: false }],
  ];
  for (const [name, probe] of loginFailures) {
    test(`aborts without the browser for ${name}`, async () => {
      const f = helperFixture({ probeLogin: async () => probe });
      expect(await runHelper(target, f.adapters)).toBe("aborted");
      expect(f.events.some((e) => e.startsWith("browser"))).toBe(false);
      expect(f.stops()).toBeGreaterThan(0);
      expect(reported(f.events)).toEqual(["failed"]);
    });
  }

  test("a late Terminal start after launcher cancellation cannot open a browser", async () => {
    const f = helperFixture({ launcherActive: () => false });
    expect(await runHelper(target, f.adapters)).toBe("aborted");
    expect(f.events).not.toContain(`browser:${LINK_URL}`);
    expect(f.reads()).toBe(0);
  });

  test("a browser failure reports failed, stops the forward and shows no code", async () => {
    const f = helperFixture({
      openBrowser: async () => {
        throw new Error("no browser");
      },
    });
    expect(await runHelper(target, f.adapters)).toBe("aborted");
    expect(reported(f.events)).toEqual(["failed"]);
    expect(f.stops()).toBeGreaterThan(0);
    expect(f.reads()).toBe(0);
  });

  test("a readiness timeout aborts and stops the forward", async () => {
    let clock = NOW;
    const f = helperFixture({ now: () => clock });
    f.adapters.startForward = () => ({
      ready: async () => {
        clock += READY_MS + 1;
        return true;
      },
      alive: () => true,
      stop: () => {
        f.events.push("stopped");
      },
    });
    expect(await runHelper(target, f.adapters)).toBe("aborted");
    expect(f.events.some((e) => e.startsWith("browser"))).toBe(false);
    expect(f.events).toContain("stopped");
    expect(reported(f.events)).toEqual(["failed"]);
  });

  test("the code wait may outlast the readiness limit once the browser is open", async () => {
    let clock = NOW;
    let reads = 0;
    const f = helperFixture({
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      readChallenge: async () => {
        reads += 1;
        clock += READY_MS;
        return reads < 3 ? undefined : SECRET;
      },
    });
    expect(await runHelper(target, f.adapters)).toBe("shown");
    expect(f.out.filter((t) => t.includes(SECRET))).toHaveLength(1);
  });

  test("a status report failure does not break the helper", async () => {
    const f = helperFixture({
      report: () => {
        throw new Error("channel gone");
      },
    });
    expect(await runHelper(target, f.adapters)).toBe("shown");
  });

  describe("signals", () => {
    test("handlers are registered before the forward starts and removed afterwards", async () => {
      const { adapters, events } = helperFixture();
      await runHelper(target, adapters);
      expect(events.indexOf("signals-on")).toBeLessThan(events.indexOf("forward"));
      expect(events.at(-1)).toBe("signals-off");
    });

    test("a signal while the code is shown clears the display and stops the forward synchronously", async () => {
      let atSignal: { cleared: boolean; stops: number } | undefined;
      const f = helperFixture();
      f.adapters.waitForDismiss = async () => {
        f.fire();
        atSignal = { cleared: f.out.at(-1) === CLEAR_DISPLAY, stops: f.stops() };
        f.events.push("dismiss");
      };
      await runHelper(target, f.adapters);
      expect(atSignal).toEqual({ cleared: true, stops: 1 });
      expect(f.out.some((t) => t.includes(SECRET))).toBe(true);
    });

    test("a signal before the code stops the forward and writes a clear", async () => {
      const f = helperFixture();
      let seen: { cleared: boolean; stops: number } | undefined;
      let reads = 0;
      f.adapters.readChallenge = async () => {
        reads += 1;
        if (reads > 1) return `${SECRET}\n`;
        f.fire();
        seen = { cleared: f.out.at(-1) === CLEAR_DISPLAY, stops: f.stops() };
        return undefined;
      };
      await runHelper(target, f.adapters);
      expect(seen).toEqual({ cleared: true, stops: 1 });
    });

    test("a signal after the code was dismissed cannot reprint it", async () => {
      const f = helperFixture();
      const sleep = f.adapters.sleep;
      let fired = 0;
      // The pod is watched while the code is still shown too, so wait for the message.
      const cleared = () => f.out.some((t) => t.startsWith("Code cleared."));
      f.adapters.sleep = async (ms) => {
        if (cleared()) {
          fired += 1;
          f.fire();
        }
        await sleep(ms);
      };
      let polls = 0;
      const inspect = f.adapters.inspectPod;
      f.adapters.inspectPod = async (t, ms) => {
        if (f.events.includes("dismiss")) {
          if (cleared()) polls += 1;
          return polls > 2 ? { ...freshPod, phase: "Succeeded" } : freshPod;
        }
        return inspect(t, ms);
      };
      await runHelper(target, f.adapters);
      expect(fired).toBeGreaterThan(0);
      expect(f.out.filter((t) => t.includes(SECRET))).toHaveLength(1);
      expect(f.out.at(-1)).toBe(CLEAR_DISPLAY);
    });
  });

  const malformed = [
    "ZZZZZZZZZZZZ",
    "aabbccdd",
    "aabbccddeeff00",
    `${SECRET}\nsecond line`,
    `\x1b[2J${SECRET}`,
    `${SECRET.toUpperCase()}`,
    "aabbccddeeff aabbccddeeff",
  ];
  for (const text of malformed) {
    test(`aborts on a malformed challenge ${JSON.stringify(text).slice(0, 24)} and never prints it`, async () => {
      const f = helperFixture({ readChallenge: async () => text });
      expect(await runHelper(target, f.adapters)).toBe("aborted");
      const shown = f.out.join("");
      expect(shown).not.toContain(`\x1b[2J${SECRET}`);
      expect(shown).not.toContain("second line");
      expect(shown).not.toContain(SECRET);
      expect(f.stops()).toBeGreaterThan(0);
    });
  }

  test("times out when no challenge appears", async () => {
    let clock = NOW;
    const f = helperFixture({
      readChallenge: async () => undefined,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      inspectPod: async () => ({ ...freshPod, startedAtMs: clock - 1000 }),
    });
    expect(await runHelper(target, f.adapters)).toBe("aborted");
    expect(f.out.join("")).not.toContain(SECRET);
    expect(f.stops()).toBeGreaterThan(0);
  });

  test("a read failure aborts and never prints the error text", async () => {
    const f = helperFixture({
      readChallenge: async () => {
        throw new Error(`boom ${SECRET}`);
      },
    });
    expect(await runHelper(target, f.adapters)).toBe("aborted");
    expect(f.out.join("")).not.toContain(SECRET);
  });

  test("every subprocess and the wait for dismissal are bounded by the remaining window", async () => {
    const remaining = 3000;
    const f = helperFixture({}, { startedAtMs: NOW - WINDOW_MS + remaining });
    expect(await runHelper(target, f.adapters)).toBe("shown");
    expect(f.timeouts.length).toBeGreaterThan(5);
    // The context check and the first pod read precede any knowledge of the window.
    for (const ms of f.timeouts.slice(0, 2)) expect(ms).toBeGreaterThan(0);
    for (const ms of f.timeouts.slice(2)) {
      expect(ms).toBeGreaterThan(0);
      expect(ms).toBeLessThanOrEqual(remaining);
    }
  });
});

describe("kubectl and process construction", () => {
  test("every kubectl call carries the explicit private kubeconfig, context and namespace", () => {
    const argv = kubectlArgv(target, "get", "pod", target.pod);
    expect(argv.slice(0, 7)).toEqual([
      "kubectl",
      "--kubeconfig",
      target.kubeconfig,
      "--context",
      target.context,
      "--namespace",
      target.namespace,
    ]);
    for (const built of [challengeArgv(target), inspectPodArgv(target), forwardArgv(target)]) {
      expect(built[built.indexOf("--kubeconfig") + 1]).toBe(target.kubeconfig);
      expect(built[built.indexOf("--context") + 1]).toBe(target.context);
      expect(built[built.indexOf("--namespace") + 1]).toBe(target.namespace);
    }
  });

  test("the forward is pinned: exact pod, loopback address, one port pair, nothing else", () => {
    expect(forwardArgv(target).slice(7)).toEqual([
      "port-forward",
      `pod/${target.pod}`,
      "1455:1455",
      "--address=127.0.0.1",
    ]);
  });

  test("only the forward's own exact loopback announcement counts as ready", () => {
    expect(forwardReady("Forwarding from 127.0.0.1:1455 -> 1455")).toBe(true);
    expect(forwardReady("Forwarding from 127.0.0.1:1455 -> 1455\r")).toBe(true);
    for (const other of [
      "Forwarding from [::1]:1455 -> 1455",
      "Forwarding from 127.0.0.1:1456 -> 1455",
      "Forwarding from 127.0.0.1:1455 -> 8080",
      "Handling connection for 1455",
      "Unable to listen on port 1455",
      "",
    ]) {
      expect(forwardReady(other)).toBe(false);
    }
  });

  test("the drift check reads the current context of the explicit private kubeconfig only", () => {
    // `config current-context` reports the file's own current context, so it takes the
    // kubeconfig but no --context or --namespace override.
    expect(currentContextArgv(target)).toEqual([
      "kubectl",
      "--kubeconfig",
      target.kubeconfig,
      "config",
      "current-context",
    ]);
  });

  test("the challenge is read from the named subscription container only", () => {
    const argv = challengeArgv(target);
    const container = argv.indexOf("-c");
    expect(argv[container + 1]).toBe("subscription");
    expect(argv.slice(argv.indexOf("--") + 1)).toEqual(["cat", "/tmp/reviewer-confirmation"]);
    expect(argv).toContain(target.pod);
  });

  test("the browser is opened with a plain visible open of the login URL", () => {
    expect(browserArgv(LINK_URL)).toEqual(["open", LINK_URL]);
  });

  const trickyTarget: LinkTarget = {
    ...target,
    kubeconfig: `/Users/o'brien/my "kube" \\ $HOME \`x\`; (y)/config file.yaml`,
  };
  const paths = {
    bun: "/opt/my bun/bin/bun",
    script: "/tmp/it's here/reviewer-link.ts",
    status: "/private/tmp/it's/status $x",
  };

  test("the terminal command round-trips quotes and special paths through a real shell", () => {
    const command = helperCommand(trickyTarget, paths);
    expect(command.startsWith("exec ")).toBe(true);
    const run = Bun.spawnSync(["/bin/sh", "-c", `printf '%s\\0' ${command.slice("exec ".length)}`]);
    const words = new TextDecoder().decode(run.stdout).split("\0").slice(0, -1);
    expect(words).toEqual([
      paths.bun,
      paths.script,
      "helper",
      "--kubeconfig",
      trickyTarget.kubeconfig,
      "--context",
      target.context,
      "--namespace",
      target.namespace,
      "--pod",
      target.pod,
      "--uid",
      target.uid,
      "--status",
      paths.status,
    ]);
  });

  test("the AppleScript string escapes quotes and backslashes and stays on one line", () => {
    const command = helperCommand(trickyTarget, paths);
    const script = terminalScript(command);
    const line = script.split("\n").find((l) => l.startsWith("do script"));
    expect(line).toBeDefined();
    const literal = (line ?? "").slice('do script "'.length, -1);
    expect(literal).not.toMatch(/(^|[^\\])"/);
    expect(literal.replace(/\\(["\\])/g, "$1")).toBe(command);
    expect(script).toContain('tell application "Terminal"');
    expect(script).not.toContain(SECRET);
  });

  test("control characters in any path are refused rather than quoted", () => {
    for (const bad of ["\n", "\r", "\0", "\x1b", "\x7f"]) {
      expect(() => helperCommand({ ...target, kubeconfig: `/a${bad}b` }, paths)).toThrow();
      expect(() => helperCommand(target, { ...paths, script: `/a${bad}b` })).toThrow();
      expect(() => helperCommand(target, { ...paths, status: `/a${bad}b` })).toThrow();
    }
  });
});

describe("real forward and port check (synthetic processes and loopback only)", () => {
  const announce = "echo 'Forwarding from 127.0.0.1:1455 -> 1455'";

  test("a forward process that announces itself is ready, alive, and stoppable", async () => {
    const forward = spawnForward(["/bin/sh", "-c", `${announce}; sleep 30`]);
    try {
      expect(await forward.ready(5000)).toBe(true);
      expect(forward.alive()).toBe(true);
    } finally {
      forward.stop();
    }
    await untilTrue(() => !forward.alive());
  });

  test("a forward that exits without announcing is never ready", async () => {
    const forward = spawnForward(["/bin/sh", "-c", "echo 'Unable to listen on port 1455'; exit 1"]);
    expect(await forward.ready(5000)).toBe(false);
    await untilTrue(() => !forward.alive());
  });

  test("a forward that stays silent times out as not ready", async () => {
    const forward = spawnForward(["/bin/sh", "-c", "sleep 30"]);
    try {
      expect(await forward.ready(200)).toBe(false);
    } finally {
      forward.stop();
    }
  });

  // What `kubectl port-forward` does: it goes on holding the port after its pod is gone.
  test("a pod that ends while the code is shown frees the port without Enter", async () => {
    const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    const port = probe.port;
    probe.stop(true);
    const child = [
      `Bun.listen({ hostname: "127.0.0.1", port: ${port}, socket: { data() {} } });`,
      `console.log("Forwarding from 127.0.0.1:1455 -> 1455");`,
    ].join(" ");
    let forward: Forward | undefined;
    let shown = false;
    let pressEnter: () => void = () => undefined;
    const f = helperFixture({
      portFree: createPortCheck(port),
      startForward: () => (forward = spawnForward([process.execPath, "-e", child])),
      inspectPod: async () => (shown ? { ...freshPod, phase: "Failed" } : freshPod),
      waitForDismiss: () =>
        new Promise<void>((resolve) => {
          shown = true;
          pressEnter = resolve;
        }),
      sleep: (ms) => Bun.sleep(Math.min(ms, 5)),
    });
    const run = runHelper(target, f.adapters);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<string>((resolve) => {
      timer = setTimeout(() => resolve("still waiting"), 3000);
    });
    try {
      expect(await Promise.race([run, timeout])).toBe("shown");
      await untilTrue(() => forward?.alive() === false);
      expect(await createPortCheck(port)()).toBe(true);
      expect(f.out.findLastIndex((t) => t === CLEAR_DISPLAY)).toBeGreaterThan(
        f.out.findIndex((t) => t.includes(SECRET))
      );
    } finally {
      clearTimeout(timer);
      pressEnter();
      forward?.stop();
      await run;
    }
  });

  test("the port check refuses a port with an existing listener and accepts a free one", async () => {
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("x") });
    const port = server.port;
    try {
      expect(await createPortCheck(port)()).toBe(false);
    } finally {
      await server.stop(true);
    }
    expect(await createPortCheck(port)()).toBe(true);
  });
});

describe("status channel", () => {
  test("carries only the status, from a private directory, and is removed on close", async () => {
    const channel = createStatusChannel();
    try {
      expect(await channel.wait(50)).toBeUndefined();
      writeStatus(channel.path, "opened");
      expect(await channel.wait(1000)).toBe("opened");
      expect(() => writeStatus(channel.path, "failed")).toThrow();
    } finally {
      channel.close();
    }
    expect(await Bun.file(channel.path).exists()).toBe(false);
  });

  test("refuses to write into a directory that is not private", () => {
    const channel = createStatusChannel();
    try {
      Bun.spawnSync(["/bin/chmod", "755", channel.path.slice(0, channel.path.lastIndexOf("/"))]);
      expect(() => writeStatus(channel.path, "opened")).toThrow();
    } finally {
      channel.close();
    }
  });
});

describe("pod parsing", () => {
  const raw = {
    metadata: { uid: "uid-1" },
    status: {
      phase: "Running",
      startTime: "2026-01-01T00:09:00Z",
      containerStatuses: [{ name: "subscription", state: { running: { startedAt: "x" } } }],
    },
    spec: { containers: [{ name: "subscription", command: [...LINK_COMMAND] }] },
  };

  test("reads identity, phase, time, command and running state of the subscription container", () => {
    expect(parsePod(raw)).toEqual({
      uid: "uid-1",
      phase: "Running",
      startedAtMs: Date.parse("2026-01-01T00:09:00Z"),
      deleting: false,
      containerRunning: true,
      command: [...LINK_COMMAND],
    });
  });

  test("does not take the command from a differently named container", () => {
    const other = {
      ...raw,
      spec: { containers: [{ name: "sidecar", command: [...LINK_COMMAND] }] },
    };
    expect(parsePod(other).command).toBeUndefined();
  });

  test("malformed fields fail closed", () => {
    const bad = parsePod({
      metadata: { uid: 5, deletionTimestamp: "2026-01-01T00:00:00Z" },
      status: { startTime: "yesterday", containerStatuses: "no" },
      spec: { containers: [{ name: "subscription", command: ["bun", 3] }] },
    });
    expect(bad.uid).toBe("");
    expect(Number.isNaN(bad.startedAtMs)).toBe(true);
    expect(bad.deleting).toBe(true);
    expect(bad.containerRunning).toBe(false);
    expect(bad.command).toBeUndefined();
    expect(parsePod(null).uid).toBe("");
  });
});

describe("challenge parsing", () => {
  test("accepts exactly one lowercase twelve-digit hex code with an optional newline", () => {
    expect(parseChallenge(`${SECRET}\n`)).toEqual({ state: "code", code: SECRET });
    expect(parseChallenge(SECRET)).toEqual({ state: "code", code: SECRET });
  });
  test("treats empty output as not ready and anything else as malformed", () => {
    expect(parseChallenge("")).toEqual({ state: "pending" });
    expect(parseChallenge("\n")).toEqual({ state: "pending" });
    expect(parseChallenge("not a code").state).toBe("malformed");
    expect(JSON.stringify(parseChallenge("zz\x1b[2J"))).not.toContain("zz");
  });
});

describe("login readiness", () => {
  test("only a redirect that carries a location counts", () => {
    expect(loginReady(readyProbe)).toBe(true);
    expect(loginReady({ status: 302, hasLocation: false })).toBe(false);
    expect(loginReady({ status: 200, hasLocation: true })).toBe(false);
    expect(loginReady({ status: 400, hasLocation: false })).toBe(false);
    expect(loginReady(undefined)).toBe(false);
  });

  test("the real probe does not follow the redirect or expose its location", async () => {
    const hits: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => {
        hits.push(new URL(request.url).pathname);
        return new Response(null, {
          status: 302,
          headers: { location: "http://127.0.0.1:9/followed?state=SECRETSTATE" },
        });
      },
    });
    try {
      const probe = await createLoginProbe(`http://127.0.0.1:${server.port}/login`)(2000);
      expect(probe).toEqual({ status: 302, hasLocation: true });
      expect(JSON.stringify(probe)).not.toContain("SECRETSTATE");
      expect(hits).toEqual(["/login"]);
    } finally {
      await server.stop(true);
    }
  });

  test("the real probe reports an unreachable listener as absent", async () => {
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("x") });
    const port = server.port;
    await server.stop(true);
    expect(await createLoginProbe(`http://127.0.0.1:${port}/login`)(1000)).toBeUndefined();
  });
});
