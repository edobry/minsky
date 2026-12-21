import { describe, expect, test } from "bun:test";
import {
  CLEAR_DISPLAY,
  LINK_COMMAND,
  LINK_URL,
  WINDOW_MS,
  browserArgv,
  challengeArgv,
  createLauncher,
  createLoginProbe,
  currentContextArgv,
  helperCommand,
  inspectPodArgv,
  kubectlArgv,
  loginReady,
  parseChallenge,
  parsePod,
  runHelper,
  terminalScript,
  type HelperAdapters,
  type LauncherAdapters,
  type LinkTarget,
  type PodState,
} from "./reviewer-link";

const SECRET = "aabbccddeeff";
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
    probeLogin: async (ms) => {
      bound("login", ms);
      return readyProbe;
    },
    openTerminal: async (_t, ms) => {
      bound("terminal", ms);
    },
    openBrowser: async (url, ms) => {
      bound(`browser:${url}`, ms);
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

  test("execute checks everything in order, then terminal, then browser", async () => {
    const { adapters, calls } = launcherFixture();
    const result = await createLauncher(adapters).run(target, { execute: true });
    expect(result.status).toBe("launched");
    expect(calls).toEqual([
      "kubeconfig",
      "context",
      "pod",
      "login",
      "terminal",
      `browser:${LINK_URL}`,
    ]);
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
    ["unreachable login", { probeLogin: async () => undefined }],
    ["login answering 200", { probeLogin: async () => ({ status: 200, hasLocation: false }) }],
    [
      "login redirect without location",
      { probeLogin: async () => ({ status: 302, hasLocation: false }) },
    ],
    [
      "login rejecting the request",
      { probeLogin: async () => ({ status: 400, hasLocation: false }) },
    ],
    [
      "cluster check failure",
      {
        inspectPod: async () => {
          throw new Error("kubectl failed");
        },
      },
    ],
    [
      "terminal failure",
      {
        openTerminal: async () => {
          throw new Error("no terminal");
        },
      },
    ],
  ];
  for (const [name, change] of cancellations) {
    test(`aborts without opening the browser for ${name}`, async () => {
      const { adapters, calls } = launcherFixture(change);
      const result = await createLauncher(adapters).run(target, { execute: true });
      expect(result.status).toBe("aborted");
      expect(calls.filter((c) => c.startsWith("browser"))).toEqual([]);
      if (name !== "terminal failure") expect(calls).not.toContain("terminal");
    });
  }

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

  test("every subprocess is bounded and never outlives the remaining window", async () => {
    const remaining = 2000;
    const { adapters, timeouts } = launcherFixture({
      inspectPod: async (_t, ms) => {
        timeouts.push(ms);
        return { ...freshPod, startedAtMs: NOW - WINDOW_MS + remaining };
      },
    });
    const result = await createLauncher(adapters).run(target, { execute: true });
    expect(result.status).toBe("launched");
    // The first cluster calls precede any knowledge of the window and use the fixed cap.
    const afterWindowKnown = timeouts.slice(-3);
    expect(afterWindowKnown).toHaveLength(3);
    for (const ms of afterWindowKnown) {
      expect(ms).toBeGreaterThan(0);
      expect(ms).toBeLessThanOrEqual(remaining);
    }
    for (const ms of timeouts) expect(ms).toBeGreaterThan(0);
  });

  test("browser failure after the terminal reports the open terminal", async () => {
    const { adapters } = launcherFixture({
      openBrowser: async () => {
        throw new Error("no browser");
      },
    });
    const result = await createLauncher(adapters).run(target, { execute: true });
    expect(result.status).toBe("aborted");
    expect(result.message).toContain("close the private terminal");
  });

  test("duplicate execution of the same pod launches once", async () => {
    const { adapters, calls } = launcherFixture();
    const launcher = createLauncher(adapters);
    await launcher.run(target, { execute: true });
    const again = await launcher.run(target, { execute: true });
    expect(again.status).toBe("aborted");
    expect(calls.filter((c) => c === "terminal")).toHaveLength(1);
    expect(calls.filter((c) => c.startsWith("browser"))).toHaveLength(1);
  });
});

function helperFixture(overrides: Partial<HelperAdapters> = {}) {
  const out: string[] = [];
  const timeouts: number[] = [];
  let reads = 0;
  const adapters: HelperAdapters = {
    isTty: () => true,
    checkKubeconfig: async () => true,
    currentContext: async (_t, ms) => {
      timeouts.push(ms);
      return target.context;
    },
    inspectPod: async (_t, ms) => {
      timeouts.push(ms);
      return freshPod;
    },
    readChallenge: async (_t, ms) => {
      timeouts.push(ms);
      reads += 1;
      return reads < 3 ? undefined : `${SECRET}\n`;
    },
    write: (text) => out.push(text),
    waitForDismiss: async (ms) => {
      timeouts.push(ms);
    },
    sleep: async (ms) => {
      timeouts.push(ms);
    },
    now: () => NOW,
    ...overrides,
  };
  return { adapters, out, timeouts, reads: () => reads };
}

describe("private helper", () => {
  test("waits for delayed readiness, shows the code once, then clears the display", async () => {
    const { adapters, out } = helperFixture();
    const result = await runHelper(target, adapters);
    expect(result).toBe("shown");
    expect(out.filter((t) => t.includes(SECRET))).toHaveLength(1);
    expect(out.at(-1)).toBe(CLEAR_DISPLAY);
  });

  test("allows the remaining link window for typing the code", async () => {
    const { adapters, timeouts } = helperFixture();
    expect(await runHelper(target, adapters)).toBe("shown");
    expect(timeouts.at(-1)).toBe(freshPod.startedAtMs + WINDOW_MS - NOW);
  });

  test("withholds a code if the pod changed during the read", async () => {
    let replaced = false;
    const { adapters, out } = helperFixture({
      inspectPod: async () => (replaced ? { ...freshPod, uid: "uid-9" } : freshPod),
      readChallenge: async () => {
        replaced = true;
        return SECRET;
      },
    });
    expect(await runHelper(target, adapters)).toBe("aborted");
    expect(out.join("")).not.toContain(SECRET);
  });

  test("clears the display even if dismissal fails", async () => {
    const { adapters, out } = helperFixture({
      waitForDismiss: async () => {
        throw new Error("closed");
      },
    });
    await expect(runHelper(target, adapters)).rejects.toThrow("closed");
    expect(out.at(-1)).toBe(CLEAR_DISPLAY);
  });

  test("refuses a non-interactive terminal without reading", async () => {
    const { adapters, out, reads } = helperFixture({ isTty: () => false });
    expect(await runHelper(target, adapters)).toBe("aborted");
    expect(reads()).toBe(0);
    expect(out.join("")).not.toContain(SECRET);
  });

  test("refuses a kubeconfig that is not private without reading", async () => {
    const { adapters, reads } = helperFixture({ checkKubeconfig: async () => false });
    expect(await runHelper(target, adapters)).toBe("aborted");
    expect(reads()).toBe(0);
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
    test(`aborts on ${name} without reading the challenge`, async () => {
      const { adapters, out, reads } = helperFixture(change);
      expect(await runHelper(target, adapters)).toBe("aborted");
      expect(reads()).toBe(0);
      expect(out.join("")).not.toContain(SECRET);
    });
  }

  test("aborts if the pod drifts after waiting begins", async () => {
    let inspections = 0;
    const { adapters, out } = helperFixture({
      inspectPod: async () => {
        inspections += 1;
        return inspections < 3 ? freshPod : { ...freshPod, uid: "uid-9" };
      },
      readChallenge: async () => undefined,
    });
    expect(await runHelper(target, adapters)).toBe("aborted");
    expect(out.join("")).not.toContain(SECRET);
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
      const { adapters, out } = helperFixture({ readChallenge: async () => text });
      expect(await runHelper(target, adapters)).toBe("aborted");
      const shown = out.join("");
      expect(shown).not.toContain(`\x1b[2J${SECRET}`);
      expect(shown).not.toContain("second line");
      expect(shown).not.toContain(SECRET);
    });
  }

  test("times out when no challenge appears", async () => {
    let clock = NOW;
    const { adapters, out } = helperFixture({
      readChallenge: async () => undefined,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      inspectPod: async () => ({ ...freshPod, startedAtMs: clock - 1000 }),
    });
    expect(await runHelper(target, adapters)).toBe("aborted");
    expect(out.join("")).not.toContain(SECRET);
  });

  test("a read failure aborts and never prints the error text", async () => {
    const { adapters, out } = helperFixture({
      readChallenge: async () => {
        throw new Error(`boom ${SECRET}`);
      },
    });
    expect(await runHelper(target, adapters)).toBe("aborted");
    expect(out.join("")).not.toContain(SECRET);
  });

  test("every subprocess and the wait for dismissal are bounded by the remaining window", async () => {
    const remaining = 3000;
    const { adapters, timeouts } = helperFixture({
      inspectPod: async (_t, ms) => {
        timeouts.push(ms);
        return { ...freshPod, startedAtMs: NOW - WINDOW_MS + remaining };
      },
    });
    expect(await runHelper(target, adapters)).toBe("shown");
    expect(timeouts.length).toBeGreaterThan(5);
    // The context check and the first pod read precede any knowledge of the window.
    for (const ms of timeouts.slice(0, 2)) expect(ms).toBeGreaterThan(0);
    for (const ms of timeouts.slice(2)) {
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
    for (const built of [challengeArgv(target), inspectPodArgv(target)]) {
      expect(built[built.indexOf("--kubeconfig") + 1]).toBe(target.kubeconfig);
      expect(built[built.indexOf("--context") + 1]).toBe(target.context);
      expect(built[built.indexOf("--namespace") + 1]).toBe(target.namespace);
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
  const paths = { bun: "/opt/my bun/bin/bun", script: "/tmp/it's here/reviewer-link.ts" };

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
