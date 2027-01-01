import { describe, expect, test } from "bun:test";

import {
  bootstrapCloudMachine,
  CLOUD_BUN,
  type CloudBootstrapDeps,
  startContext,
} from "../../.minsky/hooks/session-start";
import { TEXT_LIMIT } from "../../packages/domain/src/compact-note/after-compaction";
import { JOIN_WAIT_MS } from "../../src/adapters/shared/commands/session/claude-tailnet-connect";
import { GENERATED_FILES_CURRENT } from "../../src/hooks/compile-after-move";
import {
  type CommandResult,
  isJoinLockFresh,
  isTailnetRunning,
  JOIN_LOCK_STALE_MS,
  joinTailnet,
  type TailnetDeps,
  type TailnetResult,
  TAILSCALE_SHA256,
} from "./claude-tailnet";

const KEY = "tskey-auth-invented-for-this-test";
const LOCK = "/state/join.lock";
const USED_KEY = "invalid key: already used";
const URL_VALUE = "https://cockpit.example.invalid";
const HEALTHY = JSON.stringify({ status: "ok", service: "minsky-cockpit" });

const ok = (stdout = ""): CommandResult => ({ exitCode: 0, stdout, stderr: "", timedOut: false });
const failed = (exitCode: number, stderr = ""): CommandResult => ({
  exitCode,
  stdout: "",
  stderr,
  timedOut: false,
});
const expired: CommandResult = { exitCode: 1, stdout: "", stderr: "", timedOut: true };

interface Faults {
  download?: CommandResult;
  checksum?: string;
  unpack?: CommandResult;
  daemonSilent?: boolean;
  join?: CommandResult;
  minsky?: CommandResult[];
  writeThrows?: boolean;
  /** What the call that asks the proxy about the hosts prints and how it ends. */
  hosts?: CommandResult;
}

/** One line for each host of the call, as curl prints it: the proxy's status of `CONNECT`. */
const proxyLines = (command: string[], refused: string[] = [], status = "200"): string =>
  command
    .filter((part) => part.startsWith("https://"))
    .map((url) => `${refused.some((host) => url === `https://${host}/`) ? "403" : status} ${url}`)
    .join("\n");

const SIGN_IN = "controlplane.tailscale.com";
const DOWNLOAD = "pkgs.tailscale.com";
const RELAY = "derp1f.tailscale.com";
const HOSTS = [SIGN_IN, DOWNLOAD, RELAY];
/** The exit code says nothing: seen as 0 with two hosts refused. */
const answered = (refused: string[], status = "200", exitCode = 0): CommandResult => ({
  exitCode,
  stdout: proxyLines(["curl", ...HOSTS.map((host) => `https://${host}/`)], refused, status),
  stderr: "curl: (56) CONNECT tunnel failed, response 403",
  timedOut: false,
});

/** A machine in memory: its files, its daemon and every command that it was asked to run. */
function machine(options: {
  env?: Record<string, string | undefined>;
  daemon?: "none" | "stopped" | "running";
  installed?: boolean;
  arch?: string;
  faults?: Faults;
  /** Every command takes all the time it is given. */
  slow?: boolean;
}) {
  const faults = options.faults ?? {};
  const files = new Map<string, string>();
  const commands: string[][] = [];
  const environments: Record<string, string | undefined>[] = [];
  const keyFileDuringJoin: (string | undefined)[] = [];
  const daemons: string[][] = [];
  let daemon = options.daemon ?? "none";
  let clock = 0;
  const minskyReplies = [...(faults.minsky ?? [ok(HEALTHY)])];
  if (options.installed) {
    files.set("/state/bin/tailscale", "verified");
    files.set("/state/bin/tailscaled", "verified");
  }

  const deps: TailnetDeps = {
    env: options.env ?? { TS_AUTHKEY: KEY, MINSKY_CLOUD_COCKPIT_URL: URL_VALUE },
    arch: options.arch ?? "x64",
    stateDir: "/state",
    hostSuffix: "ab12cd34",
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    run: (command, { env, timeoutMs }) => {
      if (options.slow) clock += timeoutMs;
      commands.push(command);
      environments.push(env);
      const line = command.join(" ");
      if (line.includes(" status ")) {
        if (daemon === "none") return failed(1, "no daemon");
        return ok(
          JSON.stringify({ BackendState: daemon === "running" ? "Running" : "NeedsLogin" })
        );
      }
      if (line.includes(" up ")) {
        const path = /--auth-key=file:(\S+)/.exec(line)?.[1] ?? "";
        keyFileDuringJoin.push(files.get(path));
        const result = faults.join ?? ok();
        if (result.exitCode === 0) daemon = "running";
        return result;
      }
      if (line.includes("%{http_connect}")) return faults.hosts ?? ok(proxyLines(command));
      if (line.includes("pkgs.tailscale.com")) {
        const result = faults.download ?? ok();
        if (result.exitCode === 0) files.set(command[command.indexOf("-o") + 1] ?? "", "archive");
        return result;
      }
      if (command[0] === "tar") {
        const result = faults.unpack ?? ok();
        if (result.exitCode === 0) {
          const target = command[command.indexOf("-C") + 1] ?? "";
          files.set(`${target}/tailscale`, "verified");
          files.set(`${target}/tailscaled`, "verified");
        }
        return result;
      }
      if (line.includes("/api/health")) {
        return (minskyReplies.length > 1 ? minskyReplies.shift() : minskyReplies[0]) ?? failed(7);
      }
      throw new Error(`unexpected command: ${command[0]}`);
    },
    startDaemon: (command, env) => {
      daemons.push(command);
      environments.push(env);
      if (!faults.daemonSilent) daemon = "stopped";
    },
    files: {
      exists: (path) => files.has(path),
      read: (path) => files.get(path) ?? null,
      makePrivateDir: () => {},
      writePrivate: (path, text) => {
        if (path === LOCK && files.has(path)) throw new Error("the file is already there");
        files.set(path, text);
        if (faults.writeThrows && path !== LOCK) throw new Error(`disk full while writing ${text}`);
      },
      rename: (from, to) => {
        for (const [path, text] of [...files]) {
          if (!path.startsWith(`${from}/`)) continue;
          files.delete(path);
          files.set(to + path.slice(from.length), text);
        }
      },
      remove: (path) => {
        for (const known of [...files.keys()]) {
          if (known === path || known.startsWith(`${path}/`)) files.delete(known);
        }
      },
      sha256: () => faults.checksum ?? TAILSCALE_SHA256.amd64,
    },
  };
  return { deps, files, commands, environments, keyFileDuringJoin, daemons };
}

/** The key may be in one private file while the join runs, and nowhere else at any time. */
function expectKeyNowhere(m: ReturnType<typeof machine>, result: TailnetResult): void {
  expect(JSON.stringify(result)).not.toContain(KEY);
  expect(JSON.stringify(m.commands)).not.toContain(KEY);
  expect(JSON.stringify(m.daemons)).not.toContain(KEY);
  expect(JSON.stringify(m.environments)).not.toContain(KEY);
  expect(JSON.stringify([...m.files])).not.toContain(KEY);
}

const failures: [string, Faults, string, string][] = [
  // The exact host is enough, as the documentation says; the pattern "*.tailscale.com" is not needed.
  [
    "a blocked host",
    { download: failed(56, "CONNECT 403") },
    "download",
    "allow pkgs.tailscale.com",
  ],
  ["a download that takes too long", { download: expired }, "download", "time limit"],
  ["a wrong checksum", { checksum: "0".repeat(64) }, "checksum", "checksum"],
  ["an archive that does not open", { unpack: failed(2) }, "checksum", "unpack"],
  ["a daemon that does not answer", { daemonSilent: true }, "daemon", "daemon"],
  [
    "a certificate that is not accepted",
    { join: failed(1, "x509: certificate has expired or is not yet valid") },
    "join",
    "certificate",
  ],
  [
    "a refused key",
    { join: failed(1, `invalid key: API key ${KEY} does not exist`) },
    "join",
    "refused the key",
  ],
  ["a join that takes too long", { join: expired }, "join", "time limit"],
  ["another join error", { join: failed(3, `odd error ${KEY}`) }, "join", "exit code 3"],
  ["a key file that cannot be written", { writeThrows: true }, "join", "key file"],
  ["a silent Minsky", { minsky: [failed(28)] }, "minsky", "did not answer"],
  [
    "a reply from something else",
    { minsky: [ok(JSON.stringify({ service: "other" }))] },
    "minsky",
    "did not answer",
  ],
  ["a reply that is not JSON", { minsky: [ok("minsky-cockpit")] }, "minsky", "did not answer"],
];

describe("joinTailnet", () => {
  test("a fresh machine installs, starts, joins and hears from Minsky", async () => {
    const m = machine({});
    const result = await joinTailnet(m.deps);

    expect(result.status).toBe("ready");
    expect(result.steps).toEqual(["key", "download", "checksum", "daemon", "join", "minsky"]);
    expect(result.message).toContain("Minsky answered");
    expect(m.keyFileDuringJoin).toEqual([KEY]);
    expectKeyNowhere(m, result);
    expect(JSON.stringify(result)).not.toContain(URL_VALUE);

    const daemon = m.daemons[0]?.join(" ") ?? "";
    expect(daemon).toContain("--tun=userspace-networking");
    expect(daemon).toContain("--state=mem:");
    expect(daemon).toContain("--socks5-server=127.0.0.1:1055");
    expect(daemon).toContain("--outbound-http-proxy-listen=127.0.0.1:1055");
    const join = m.commands.find((command) => command.includes("up"))?.join(" ") ?? "";
    expect(join).toContain("--accept-dns=false");
    expect(join).toContain("--hostname=claude-cloud-ab12cd34");
    const check = m.commands.at(-1) ?? [];
    expect(check).toContain("http://127.0.0.1:1055");
    expect(check).toContain(`${URL_VALUE}/api/health`);
  });

  test("a joined machine is told the command for Minsky's tools", async () => {
    const set = await joinTailnet(machine({}).deps);
    expect(set.message).toContain("bun scripts/cloud-workspace/minsky.ts <tool> '<json>'");
    expect(set.message).not.toContain("--cockpit");

    const unset = await joinTailnet(machine({ env: { TS_AUTHKEY: KEY } }).deps, {
      cockpitUrl: URL_VALUE,
    });
    expect(unset.message).toContain(`--cockpit ${URL_VALUE}`);
  });

  test("a running connection is reused without a key, a download or a second daemon", async () => {
    const m = machine({ daemon: "running", env: { MINSKY_CLOUD_COCKPIT_URL: URL_VALUE } });
    const result = await joinTailnet(m.deps);
    expect(result.status).toBe("ready");
    expect(result.steps).toEqual(["running", "minsky"]);
    expect(m.daemons).toEqual([]);
    expect(m.commands).toHaveLength(2);
  });

  test("a resumed machine whose processes are gone uses the verified programs again", async () => {
    const m = machine({ installed: true });
    const result = await joinTailnet(m.deps);
    expect(result.status).toBe("ready");
    expect(result.steps).toEqual(["key", "daemon", "join", "minsky"]);
    // The host check names pkgs.tailscale.com too; the download is the call with -fsSL.
    expect(m.commands.some((command) => command.includes("-fsSL"))).toBe(false);
  });

  test("a daemon that never joined is joined, not started twice", async () => {
    const m = machine({ installed: true, daemon: "stopped" });
    const result = await joinTailnet(m.deps);
    expect(result.status).toBe("ready");
    expect(m.daemons).toEqual([]);
  });

  test.each<[string, Faults, boolean]>([
    ["a join removes the note that Claude was told to connect", {}, false],
    ["a join that Tailscale refused keeps it", { join: failed(1, USED_KEY) }, true],
  ])("%s", async (_name, faults, kept) => {
    const m = machine({ installed: true, faults });
    m.files.set("/state/told-to-connect", "0");
    await joinTailnet(m.deps);
    expect(m.files.has("/state/told-to-connect")).toBe(kept);
  });

  test("without a key the worker is told that live Minsky is not available", async () => {
    for (const TS_AUTHKEY of [undefined, "", "  "]) {
      const m = machine({ env: { TS_AUTHKEY, MINSKY_CLOUD_COCKPIT_URL: URL_VALUE } });
      const result = await joinTailnet(m.deps);
      expect(result.status).toBe("no-key");
      expect(result.message).toContain("TS_AUTHKEY");
      expect(result.message).toContain("not available");
      expect(m.daemons).toEqual([]);
    }
  });

  for (const [name, faults, step, words] of failures) {
    test(`${name} is reported as the first failed step`, async () => {
      const m = machine({ faults });
      const result = await joinTailnet(m.deps);
      expect(result.status).toBe("failed");
      expect(String(result.failedStep)).toBe(step);
      expect(result.message).toContain(words);
      expect(result.message).toContain("not available");
      expectKeyNowhere(m, result);
    });
  }

  test("a refused key is not blamed on TS_AUTHKEY alone, since Minsky hands out keys too", async () => {
    const m = machine({ faults: { join: failed(1, USED_KEY) } });
    const { message } = await joinTailnet(m.deps);
    expect(message).toContain("TS_AUTHKEY");
    expect(message).toContain("Minsky (");
  });

  test("certificate trouble never tells the operator to replace the key", async () => {
    for (const stderr of [
      "tls: failed to verify certificate: x509: certificate signed by unknown authority",
      "x509: certificate has expired or is not yet valid",
    ]) {
      const m = machine({ faults: { join: failed(1, stderr) } });
      expect((await joinTailnet(m.deps)).message).not.toContain("refused the key");
    }
  });

  test("nothing from a wrong archive is unpacked or kept", async () => {
    const m = machine({ faults: { checksum: "0".repeat(64) } });
    await joinTailnet(m.deps);
    expect(m.commands.some((command) => command[0] === "tar")).toBe(false);
    expect([...m.files.keys()]).toEqual([]);
  });

  test("an unknown processor stops before the download", async () => {
    const m = machine({ arch: "riscv64" });
    const result = await joinTailnet(m.deps);
    expect(result.failedStep).toBe("download");
    // curl also asks the proxy about the hosts; the download is the call with -fsSL.
    expect(m.commands.some((command) => command.includes("-fsSL"))).toBe(false);
  });

  test("a missing or malformed address is named by its setting, never by its value", async () => {
    for (const MINSKY_CLOUD_COCKPIT_URL of [undefined, "not an address", "file:///etc/passwd"]) {
      const m = machine({ env: { TS_AUTHKEY: KEY, MINSKY_CLOUD_COCKPIT_URL } });
      const result = await joinTailnet(m.deps);
      expect(result.failedStep).toBe("minsky");
      expect(result.message).toContain("MINSKY_CLOUD_COCKPIT_URL");
      if (MINSKY_CLOUD_COCKPIT_URL) expect(result.message).not.toContain(MINSKY_CLOUD_COCKPIT_URL);
    }
  });

  test("a first silence is tried again, within a limit", async () => {
    const m = machine({ faults: { minsky: [failed(28), failed(28), ok(HEALTHY)] } });
    expect((await joinTailnet(m.deps)).status).toBe("ready");

    const silent = machine({ faults: { minsky: [failed(28)] } });
    await joinTailnet(silent.deps);
    expect(silent.deps.now()).toBeLessThanOrEqual(60_000);
  });
});

describe("a short look at the machine", () => {
  test.each([
    ["running", true],
    ["stopped", false],
    ["none", false],
  ] as const)("a daemon that is %s counts as connected: %p", (daemon, connected) => {
    // "stopped" answers `NeedsLogin`: it runs, but it is no longer signed in.
    expect(isTailnetRunning(machine({ daemon }).deps)).toBe(connected);
  });

  test("asks with the time limit that it is given", () => {
    const m = machine({ slow: true });
    isTailnetRunning(m.deps, 2000);
    expect(m.deps.now()).toBe(2000);
    isTailnetRunning(m.deps);
    expect(m.deps.now()).toBe(12_000);
  });

  test.each([
    ["no lock", undefined, false],
    ["a lock just taken", "0", true],
    ["a lock without a time", "", false],
  ])("with %s, a join is under way: %p", (_name, text, under) => {
    const m = machine({});
    if (text !== undefined) m.files.set(LOCK, text);
    const before = [...m.files];
    expect(isJoinLockFresh(m.deps)).toBe(under);
    expect([...m.files]).toEqual(before);
    expect(m.deps.now()).toBe(0);
  });

  // As the system prints it. The socket's file is still there after a sleep, its line is not.
  const sockets = (...paths: string[]) =>
    ["Num       RefCount Protocol Flags    Type St Inode Path", ...paths]
      .map((path, i) =>
        i === 0 ? path : `000000001feff894: 00000002 00000000 0001 01 4071 ${path}`
      )
      .join("\n");

  test("a machine whose daemon is gone is not connected, and its client is not asked", () => {
    const m = machine({ daemon: "running" });
    m.files.set("/state/tailscaled.sock", "");
    m.files.set("/proc/net/unix", sockets("/run/other.sock", "/state/tailscaled.sock.old"));
    expect(isTailnetRunning(m.deps)).toBe(false);
    expect(m.commands).toEqual([]);
  });

  test("a daemon that listens is asked", () => {
    const m = machine({ daemon: "running" });
    m.files.set("/proc/net/unix", sockets("/run/other.sock", "/state/tailscaled.sock"));
    expect(isTailnetRunning(m.deps)).toBe(true);
    expect(m.commands).toHaveLength(1);
  });

  test("an abandoned lock is no join", async () => {
    const m = machine({});
    m.files.set(LOCK, "0");
    await m.deps.sleep(JOIN_LOCK_STALE_MS);
    expect(isJoinLockFresh(m.deps)).toBe(false);
  });
});

describe("one join at a time, the hook's own too", () => {
  const BUSY = { [LOCK]: "0" };
  const held = (m: ReturnType<typeof machine>) => {
    for (const [path, text] of Object.entries(BUSY)) m.files.set(path, text);
    m.files.set("/state/join-key", "the key of the join under way");
    return [...m.files];
  };

  test.each([
    ["with a key", { TS_AUTHKEY: KEY }],
    ["without a key", {}],
  ])("a start %s leaves a join under way alone and does not wait", async (_name, env) => {
    const m = machine({ env: { ...env, MINSKY_CLOUD_COCKPIT_URL: URL_VALUE } });
    const before = held(m);
    const result = await joinTailnet(m.deps);

    expect(result.status).toBe("joining");
    expect([...m.files]).toEqual(before);
    expect(m.deps.now()).toBe(0);
    expect(m.commands.some((command) => command.includes("up"))).toBe(false);
  });

  test("without a key and with nobody joining, nothing is removed", async () => {
    const m = machine({ env: {} });
    m.files.set("/state/join-key", "left behind");
    expect((await joinTailnet(m.deps)).status).toBe("no-key");
    expect([...m.files]).toEqual([["/state/join-key", "left behind"]]);
  });

  test("two starts that overlap join once, and neither loses its key file", async () => {
    const m = machine({ installed: true });
    let second: Promise<TailnetResult> | undefined;
    const { sleep, startDaemon } = m.deps;
    m.deps.startDaemon = (command, env) => {
      startDaemon(command, env);
      // The other start comes while the first holds the lock.
      second = joinTailnet({ ...m.deps, sleep });
    };
    const first = await joinTailnet(m.deps);

    expect(first.status).toBe("ready");
    expect((await second)?.status).toBe("joining");
    expect(m.keyFileDuringJoin).toEqual([KEY]);
    expect(m.files.has(LOCK)).toBe(false);
  });

  test("a waiting caller joins after the lock is released", async () => {
    const m = machine({ installed: true });
    m.files.set(LOCK, "0");
    const { sleep } = m.deps;
    m.deps.sleep = async (ms) => {
      await sleep(ms);
      m.files.delete(LOCK);
    };
    const result = await joinTailnet(m.deps, { waitForLock: true });
    expect(result.status).toBe("ready");
    expect(result.steps).toContain("join");
  });

  test("a waiting caller takes over a lock that is never released, once it is old", async () => {
    const m = machine({ installed: true });
    m.files.set(LOCK, "0");
    expect((await joinTailnet(m.deps, { waitForLock: true })).status).toBe("ready");
    expect(m.deps.now()).toBeGreaterThanOrEqual(JOIN_LOCK_STALE_MS);
    expect(m.files.has(LOCK)).toBe(false);
  });

  test("a caller with a bound on its wait gives up and leaves the join alone", async () => {
    const m = machine({ installed: true });
    m.files.set(LOCK, "0");
    const result = await joinTailnet(m.deps, { waitForLock: true, lockWaitMs: 3_000 });

    expect(result.status).toBe("joining");
    expect(m.deps.now()).toBeGreaterThanOrEqual(3_000);
    expect(m.deps.now()).toBeLessThan(4_000);
    expect(m.files.get(LOCK)).toBe("0");
    expect(m.commands.some((command) => command.includes("up"))).toBe(false);
  });

  test("without the check of Minsky a join ends at the join, and does not claim a reply", async () => {
    const m = machine({ installed: true });
    const result = await joinTailnet(m.deps, { checkMinsky: false });

    expect(result).toMatchObject({ status: "ready", steps: ["key", "daemon", "join"] });
    expect(result.message).not.toContain("Minsky answered");
    expect(m.commands.some((command) => command.join(" ").includes("/api/health"))).toBe(false);
  });

  test.each([
    ["old", "0"],
    ["without a time", ""],
  ])("a lock %s was abandoned and is taken over", async (_name, text) => {
    const m = machine({ installed: true });
    if (text !== "") await m.deps.sleep(JOIN_LOCK_STALE_MS);
    m.files.set(LOCK, text);
    expect((await joinTailnet(m.deps)).status).toBe("ready");
    expect(m.files.has(LOCK)).toBe(false);
  });
});

test("an older lock than any join takes is abandoned", () => {
  expect(JOIN_LOCK_STALE_MS).toBeGreaterThanOrEqual(JOIN_WAIT_MS);
});

test("Minsky on the Mac waits longer for a join than the longest join takes", async () => {
  const slowest = machine({ slow: true, faults: { minsky: [failed(28)] } });
  expect((await joinTailnet(slowest.deps)).failedStep).toBe("minsky");
  expect(slowest.deps.now()).toBeLessThan(JOIN_WAIT_MS);
});

describe("the start hook in the cloud", () => {
  const ready: TailnetResult = { status: "ready", steps: ["running", "minsky"], message: "JOINED" };

  function cloud(options: {
    present?: string[];
    /** The version of the machine's Bun, where it is not the right one. */
    bun?: string;
    fail?: string;
    tailnet?: () => Promise<TailnetResult>;
  }) {
    const present = new Set(options.present ?? []);
    const commands: string[] = [];
    const limits: number[] = [];
    const deps: CloudBootstrapDeps = {
      exec: (command, timeoutMs) => {
        limits.push(timeoutMs);
        const line = command.join(" ");
        commands.push(line);
        if (line === "bun --version") return ok(options.bun ?? CLOUD_BUN.version);
        if (line === "which bun") return ok("/root/.bun/bin/bun");
        if (line.endsWith("/bun --version")) return ok(CLOUD_BUN.version);
        if (line.startsWith("sha256sum ")) return ok(`${CLOUD_BUN.sha256}  bun.zip`);
        if (line === "which gitleaks") return present.has("gitleaks") ? ok() : failed(1);
        if (options.fail && line.startsWith(options.fail)) return failed(9, "secret detail");
        return line === "bun install" ? { ...ok(), stderr: GENERATED_FILES_CURRENT } : ok();
      },
      joinTailnet: options.tailnet ?? (async () => ready),
      env: {},
    };
    return { deps, commands, limits };
  }

  test("a prepared machine downloads nothing and passes the Tailnet result on", async () => {
    const c = cloud({ present: ["gitleaks"] });
    expect(await bootstrapCloudMachine(c.deps)).toBe("JOINED");
    // mt#7127: before, only `which gitleaks`. Now the start also looks at Bun's version and brings
    // the packages up to the checkout, which takes about a second when they are.
    expect(c.commands).toEqual(["bun --version", "bun install", "which gitleaks"]);
  });

  test("a fresh machine installs both before it joins", async () => {
    const c = cloud({});
    expect(await bootstrapCloudMachine(c.deps)).toBe("JOINED");
    expect(c.commands).toContain("bun install");
    expect(c.commands.some((line) => line.startsWith("mv "))).toBe(true);
  });

  test("a failed bun install is reported and the rest still runs", async () => {
    const text = await bootstrapCloudMachine(cloud({ fail: "bun install" }).deps);
    expect(text).toContain("`bun install` failed (exit code 9)");
    expect(text).toContain("JOINED");
    expect(text).not.toContain("secret detail");
  });

  test("a failed Gitleaks install names its step and stops there", async () => {
    for (const [fail, step] of [
      ["curl", "download"],
      ["tar", "unpack"],
      ["mv", "install"],
    ] as const) {
      const c = cloud({ fail });
      const text = await bootstrapCloudMachine(c.deps);
      expect(text).toContain(`Gitleaks could not be installed (${step}, exit code 9)`);
      expect(text).toContain("JOINED");
      if (fail !== "mv") expect(c.commands.some((line) => line.startsWith("mv "))).toBe(false);
    }
  });

  test("a helper that breaks is reported, never thrown", async () => {
    const c = cloud({
      present: ["gitleaks"],
      tailnet: async () => {
        throw new Error("secret detail");
      },
    });
    const text = await bootstrapCloudMachine(c.deps);
    expect(text).toContain("live Minsky is not available");
    expect(text).not.toContain("secret detail");
  });

  test("a local start does nothing more, and a cloud start gives one message", async () => {
    let calls = 0;
    const bootstrap = async () => {
      calls += 1;
      return "CLOUD";
    };
    expect(await startContext({}, async () => null, bootstrap)).toBeNull();
    expect(await startContext({}, async () => "NOTE", bootstrap)).toBe("NOTE");
    expect(calls).toBe(0);
    const remote = { CLAUDE_CODE_REMOTE: "true" };
    expect(await startContext(remote, async () => "NOTE", bootstrap)).toBe("NOTE\n\nCLOUD");
    expect(calls).toBe(1);
  });

  test("the longest start stays within the 600 seconds Claude Code gives a start hook", async () => {
    const installs = cloud({ bun: "1.4.5" });
    await bootstrapCloudMachine(installs.deps);
    // mt#7127: before, 6. Bun: version, which, curl, sha256sum, unzip, first run, mv, rm. Then the
    // packages and Gitleaks: which, curl, tar, mv, rm.
    expect(installs.limits).toHaveLength(8 + 1 + 5);

    const silent = machine({ slow: true, faults: { minsky: [failed(28)] } });
    expect((await joinTailnet(silent.deps)).failedStep).toBe("minsky");

    // The rest of the 600 is for the compaction text, which has a five-second lookup, and for
    // starting the programs themselves.
    const seconds = (installs.limits.reduce((sum, ms) => sum + ms, 0) + silent.deps.now()) / 1000;
    expect(seconds).toBeLessThan(560);
  });

  test("a bootstrap that breaks costs the chat neither its text nor the start", async () => {
    const broken = async (): Promise<string> => {
      throw new Error("secret detail");
    };
    const remote = { CLAUDE_CODE_REMOTE: "true" };
    const text = await startContext(remote, async () => "NOTE", broken);
    expect(text).toStartWith("NOTE\n\n");
    expect(text).toContain("could not be prepared");
    expect(text).not.toContain("secret detail");
  });

  test("both texts together stay within what Claude Code passes on, the compaction text whole", async () => {
    const remote = { CLAUDE_CODE_REMOTE: "true" };
    const longest = "n".repeat(TEXT_LIMIT);
    const text = await startContext(
      remote,
      async () => longest,
      async () => "c".repeat(5000)
    );
    expect(text?.length).toBeLessThanOrEqual(10_000);
    expect(text).toStartWith(`${longest}\n\nc`);
    expect(
      await startContext(
        remote,
        async () => null,
        async () => "c".repeat(20_000)
      )
    ).toHaveLength(10_000);
  });

  test("no real cloud message has to be cut beside the longest compaction text", async () => {
    const remote = { CLAUDE_CODE_REMOTE: "true" };
    const longest = "n".repeat(TEXT_LIMIT);
    const all: Faults[] = [{}, ...failures.map(([, faults]) => faults), { minsky: [expired] }];
    for (const faults of all) {
      const { deps } = cloud({
        bun: "1.4.5",
        tailnet: () => joinTailnet(machine({ faults }).deps),
      });
      // All three installs reach their time limit.
      const exec: CloudBootstrapDeps["exec"] = (command, limit) => {
        const looks = ["bun --version", "which bun"].includes(command.join(" "));
        return looks || command[0] === "rm" ? deps.exec(command, limit) : expired;
      };
      const message = await bootstrapCloudMachine({ ...deps, exec });
      expect(message.split("\n")).toHaveLength(4); // mt#7127: before, 3; now a line for Bun too
      const text = await startContext(
        remote,
        async () => longest,
        async () => message
      );
      expect(text).toBe(`${longest}\n\n${message}`);
      expect(text?.length).toBeLessThanOrEqual(10_000);
    }
  });
});

describe("the hosts that the environment has to allow", () => {
  const joinWith = async (hosts: CommandResult, options: { installed?: boolean } = {}) => {
    const m = machine({ ...options, faults: { hosts } });
    return { m, result: await joinTailnet(m.deps, { hosts: HOSTS }) };
  };

  test("one call asks for all of them, before the download", async () => {
    const m = machine({});
    await joinTailnet(m.deps, { hosts: HOSTS });
    const asked = m.commands.findIndex((command) => command.includes("--parallel"));
    const download = m.commands.findIndex((command) => command.includes("-fsSL"));

    expect(m.commands[asked]).toEqual([
      "curl",
      "-sS",
      "--parallel",
      "--max-time",
      "8",
      "-w",
      "%{http_connect} %{url_effective}\\n",
      ...HOSTS.flatMap((host) => ["-o", "/dev/null", `https://${host}/`]),
    ]);
    expect(asked).toBeLessThan(download);
  });

  test("without a list the two fixed hosts are asked for", async () => {
    const m = machine({});
    await joinTailnet(m.deps);
    const asked = m.commands.find((command) => command.includes("--parallel")) ?? [];
    expect(asked.filter((part) => part.startsWith("https://"))).toEqual([
      `https://${SIGN_IN}/`,
      `https://${DOWNLOAD}/`,
    ]);
  });

  test("a proxy's 403 is named as a blocked host, and nothing is downloaded or used", async () => {
    const { m, result } = await joinWith(answered([SIGN_IN]));

    expect(result).toMatchObject({
      status: "blocked",
      failedStep: "hosts",
      blockedHosts: [SIGN_IN],
      steps: [],
    });
    expect(result.message).toContain(`This cloud environment blocks ${SIGN_IN}`);
    expect(result.message).not.toContain("refused the key");
    expect(m.commands.some((command) => command.includes("-fsSL"))).toBe(false);
    expect(m.commands.some((command) => command.includes("up"))).toBe(false);
    expect(m.keyFileDuringJoin).toEqual([]);
    expect(m.files.has(LOCK)).toBe(false);
    expectKeyNowhere(m, result);
  });

  test("every blocked host is named, on a machine with the programs too", async () => {
    const { result } = await joinWith(answered([SIGN_IN, RELAY]), { installed: true });
    expect(result.blockedHosts).toEqual([SIGN_IN, RELAY]);
  });

  test.each([
    ["a proxy that cannot be reached", answered([], "000", 7)],
    ["no line at all", failed(2, "curl: option --parallel: is unknown")],
    ["a call that takes too long", expired],
    ["a 403 for a host that was not asked", ok("403 https://evil.example/")],
    ["another status", answered([], "502", 56)],
  ])("%s is not a blocked host: the join goes on", async (_name, hosts) => {
    const { result } = await joinWith(hosts);
    expect(result.status).toBe("ready");
    expect(result.blockedHosts).toBeUndefined();
  });

  test("a refused key is not reported as a blocked host", async () => {
    const m = machine({ faults: { join: failed(1, USED_KEY) } });
    const result = await joinTailnet(m.deps);
    expect(result).toMatchObject({ status: "failed", failedStep: "join" });
    expect(result.blockedHosts).toBeUndefined();
  });

  test("a connected machine asks for no host", async () => {
    const m = machine({ daemon: "running" });
    await joinTailnet(m.deps, { hosts: HOSTS });
    expect(m.commands.some((command) => command.includes("--parallel"))).toBe(false);
  });
});

describe("what a join's result says about the hosts and the key", () => {
  test.each<[string, Parameters<typeof machine>[0]]>([
    ["every host answered", {}],
    ["the machine was connected", { daemon: "running" }],
    ["the machine joined although no host answered", { faults: { hosts: ok() } }],
  ])("the hosts count as allowed when %s", async (_name, options) => {
    expect((await joinTailnet(machine(options).deps)).hostsAllowed).toBe(true);
  });

  test.each<[string, Faults]>([
    ["a host is blocked", { hosts: ok(`403 https://${SIGN_IN}/`) }],
    ["no host answered and the join failed", { hosts: ok(), join: failed(3, "odd") }],
  ])("they do not when %s", async (_name, faults) => {
    expect((await joinTailnet(machine({ faults }).deps)).hostsAllowed).toBeUndefined();
  });

  test("they do when the check passed and the join failed", async () => {
    const result = await joinTailnet(machine({ faults: { join: failed(3, "odd") } }).deps);
    expect(result).toMatchObject({ status: "failed", hostsAllowed: true });
    expect(result.keyRefused).toBeUndefined();
  });

  test.each([USED_KEY, "key expired", "key revoked"])("%p is a refused key", async (stderr) => {
    const m = machine({ faults: { join: failed(1, stderr) } });
    expect((await joinTailnet(m.deps)).keyRefused).toBe(true);
  });
});
