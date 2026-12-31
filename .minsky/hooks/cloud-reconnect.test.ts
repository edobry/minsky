import { describe, expect, test } from "bun:test";

import type { CommandResult, TailnetDeps } from "../../scripts/cloud-workspace/claude-tailnet";
import {
  isJoinLockFresh,
  isTailnetRunning,
  JOIN_LOCK_STALE_MS,
  joinTailnet,
  toldNotePath,
} from "../../scripts/cloud-workspace/claude-tailnet";
import { readStatus } from "../../scripts/cloud-workspace/claude-tailnet-wait";
import {
  callTheKeyTool,
  canaryReconnectDeps,
  type ReconnectDeps,
  reconnectContext,
  STATUS_LIMIT_MS,
} from "./cloud-reconnect";
import { GUARD_REGISTRY } from "./registry";
import { ACTION_REQUEST_PRIORITY } from "./registry-effects";

const ID = "cse_invented01";
const NOTE = "/state/told-to-connect";
const LOCK = "/state/join.lock";
const STATUS = "/state/wait-status.json";
const NOW = 10_000_000;
const CLOUD = { CLAUDE_CODE_REMOTE: "true", CLAUDE_CODE_REMOTE_SESSION_ID: ID };

/** A machine in memory, whose network program answers with `state`. */
function machine() {
  const files = new Map<string, string>();
  const limits: number[] = [];
  const box = {
    state: "none" as "none" | "Running" | "NeedsLogin" | "timeout",
    clock: NOW,
    loads: 0,
    env: { ...CLOUD } as Record<string, string | undefined>,
  };
  /** A start of the machine `secondsAgo` before the present time. */
  const startedAgo = (secondsAgo: number) => files.set("/proc/uptime", `${secondsAgo}.00 1.00\n`);
  const reply = (stdout: string, exitCode = 0, timedOut = false): CommandResult => ({
    exitCode,
    stdout,
    stderr: "",
    timedOut,
  });
  const deps: TailnetDeps = {
    env: {},
    arch: "x64",
    stateDir: "/state",
    hostSuffix: "ab12cd34",
    now: () => box.clock,
    sleep: async () => {
      throw new Error("the check must not wait");
    },
    run: (_command, { timeoutMs }) => {
      limits.push(timeoutMs);
      if (box.state === "timeout") return reply("", 1, true);
      return box.state === "none"
        ? reply("", 1)
        : reply(JSON.stringify({ BackendState: box.state }));
    },
    startDaemon: () => {
      throw new Error("the check must start nothing");
    },
    files: {
      exists: (path) => files.has(path),
      read: (path) => files.get(path) ?? null,
      makePrivateDir: () => {},
      writePrivate: (path, text) => {
        if (files.has(path)) throw new Error("the file is already there");
        files.set(path, text);
      },
      rename: () => {},
      remove: (path) => void files.delete(path),
      sha256: () => "",
    },
  };
  const hook: ReconnectDeps = {
    env: box.env,
    tailnet: async () => {
      box.loads += 1;
      return {
        deps,
        isRunning: isTailnetRunning,
        isJoinLockFresh,
        notePath: toldNotePath,
        readStatus,
      };
    },
  };
  startedAgo(60);
  return { files, limits, box, deps, hook, startedAgo, say: () => reconnectContext(hook) };
}

// The spec's words. A change here is a change of what every cloud worker is told.
const CALL_THE_TOOL =
  "This machine is not connected to live Minsky. Before you work on the request (in plan " +
  "mode: once the plan is approved), call the Minsky connector's tool `session_tailnet_key` " +
  `once, with \`cloudSession\` set to \`${ID}\` (if it is not loaded, look for it among your ` +
  "tools by that name). Its answer says whether the machine is connected, which can take a " +
  "few minutes. If there is no such tool, or it fails, go on without it and try no other way.";

const waiting = (until: number) =>
  JSON.stringify({ state: "waiting", blockedHosts: [], sentence: "waits", until });

describe("a cloud machine that is not connected", () => {
  test("is asked in these words", () => {
    expect(callTheKeyTool(ID)).toBe(CALL_THE_TOOL);
  });

  test("gets the request once, and nothing at the second message", async () => {
    const m = machine();
    expect(await m.say()).toBe(callTheKeyTool(ID));
    expect(m.files.get(NOTE)).toBe(String(NOW));
    m.box.clock += 1000;
    expect(await m.say()).toBeNull();
  });

  test("asks the network program with a limit of 2 seconds", async () => {
    const m = machine();
    await m.say();
    expect(STATUS_LIMIT_MS).toBe(2000);
    expect(m.limits).toEqual([STATUS_LIMIT_MS]);
  });

  test("gets it where the program runs but is no longer signed in", async () => {
    const m = machine();
    m.box.state = "NeedsLogin";
    expect(await m.say()).toBe(callTheKeyTool(ID));
  });

  // Seen on real machines after a wake: the program's client took more than 2 seconds.
  test("gets it where the program is gone and its client would not answer in time", async () => {
    const m = machine();
    m.box.state = "timeout";
    m.files.set("/proc/net/unix", "Num RefCount Protocol Flags Type St Inode Path\n");
    expect(await m.say()).toBe(callTheKeyTool(ID));
    expect(m.limits).toEqual([]);
  });

  test("gets it again after a new start of the machine", async () => {
    const m = machine();
    await m.say();
    m.box.clock += 3_600_000;
    m.startedAgo(10);
    expect(await m.say()).toBe(callTheKeyTool(ID));
    expect(m.files.get(NOTE)).toBe(String(NOW + 3_600_000));
  });

  test("gets nothing where it was told since the machine started", async () => {
    const m = machine();
    m.files.set(NOTE, String(NOW - 30_000));
    expect(await m.say()).toBeNull();
  });

  test("counts a note that is there where the start cannot be read", async () => {
    const m = machine();
    m.files.delete("/proc/uptime");
    m.files.set(NOTE, "1");
    expect(await m.say()).toBeNull();
  });

  test("gets it once more when a connection has been lost", async () => {
    const m = machine();
    await m.say();
    m.box.state = "Running";
    expect(await m.say()).toBeNull();
    expect(m.files.has(NOTE)).toBe(false);
    m.box.state = "none";
    expect(await m.say()).toBe(callTheKeyTool(ID));
  });

  test("gets it once more when a connection came and went between two messages", async () => {
    const m = machine();
    m.box.state = "NeedsLogin";
    await m.say();
    // The join that the key tool makes while Claude works. No message comes meanwhile.
    const { run } = m.deps;
    const joining: TailnetDeps = {
      ...m.deps,
      env: { TS_AUTHKEY: "tskey-auth-invented-for-this-test" },
      run: (command, options) =>
        command.includes("up")
          ? { exitCode: 0, stdout: "", stderr: "", timedOut: false }
          : run(command, options),
    };
    expect((await joinTailnet(joining, { checkMinsky: false })).steps).toContain("join");
    expect(await m.say()).toBe(callTheKeyTool(ID));
  });

  test("gets it where an abandoned lock and a wait that is over are left", async () => {
    const m = machine();
    m.files.set(LOCK, String(NOW - JOIN_LOCK_STALE_MS));
    m.files.set(STATUS, waiting(NOW));
    expect(await m.say()).toBe(callTheKeyTool(ID));
  });
});

describe("nothing is said", () => {
  test.each([
    ["outside a cloud session", { CLAUDE_CODE_REMOTE: undefined }],
    ["without the session's id", { CLAUDE_CODE_REMOTE_SESSION_ID: undefined }],
  ])("%s, and the network code is not loaded", async (_name, env) => {
    const m = machine();
    Object.assign(m.box.env, env);
    expect(await m.say()).toBeNull();
    expect(m.box.loads).toBe(0);
  });

  test.each<[string, (m: ReturnType<typeof machine>) => unknown]>([
    ["on a connected machine", (m) => (m.box.state = "Running")],
    ["while another join holds the lock", (m) => m.files.set(LOCK, String(NOW - 1000))],
    ["while a key is kept for a card", (m) => m.files.set(STATUS, waiting(NOW + 1000))],
    ["when the check reaches its limit", (m) => (m.box.state = "timeout")],
    [
      "when the check throws",
      (m) =>
        (m.deps.run = () => {
          throw new Error("broken");
        }),
    ],
    [
      "when the note cannot be written",
      (m) =>
        (m.deps.files.writePrivate = () => {
          throw new Error("read-only");
        }),
    ],
    [
      "when the network code does not load",
      (m) =>
        (m.hook.tailnet = async () => {
          throw new Error("missing");
        }),
    ],
  ])("%s", async (_name, arrange) => {
    const m = machine();
    arrange(m);
    expect(await m.say()).toBeNull();
  });
});

describe("the registry entry", () => {
  const entry = GUARD_REGISTRY.find((guard) => guard.name === "cloud-reconnect");

  test("is a request on the message hook that cannot refuse", () => {
    expect(entry).toMatchObject({
      event: "UserPromptSubmit",
      denyCapable: false,
      timeoutMs: 5000,
      contextPriority: ACTION_REQUEST_PRIORITY,
    });
  });

  test("declares the longest text, at most 600 characters", () => {
    const longest = callTheKeyTool("c".repeat(40)).length;
    expect(longest).toBeLessThanOrEqual(600);
    expect(entry?.attentionCost?.denialMessageSizeChars).toBe(longest);
  });

  test("has a canary that fires on a machine in memory", async () => {
    expect(await reconnectContext(canaryReconnectDeps())).toContain("session_tailnet_key");
  });
});
