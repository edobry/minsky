import { describe, expect, test } from "bun:test";
import { claudeSessionUrl } from "@minsky/domain/session/cloud/claude-session";
import { readCloudMessage } from "@minsky/domain/session/cloud/join-message";
import { WORKER_KEY_SECONDS, WorkerKeyError } from "@minsky/domain/tailscale/worker-keys";
import type { ClaudeCommand } from "./claude-cloud";
import {
  connectClaudeWorkspace,
  type ConnectDeps,
  type ConnectRequest,
  deviceSuffix,
  JOIN_WAIT_MS,
} from "./claude-tailnet-connect";

const SESSION = "session_01Hh2QNWtH5ZwwrBhULbpGxW";
const TAG = "tag:invented-worker";
const SECRET_PART = "InventedForThisTestOnly";
const SECRET = `tskey-auth-kMadeUp-${SECRET_PART}`;
/** What a failure says when the reply to a message was lost. */
const UNCONFIRMED = "not known whether";
const SUFFIX = deviceSuffix(SESSION);
const DEVICE = `claude-cloud-${SUFFIX}`;
const KEY = { id: "kMadeUp", authKey: SECRET, expiresAt: "2026-01-01T00:15:00.000Z" };
const REQUEST: ConnectRequest = { sessionId: SESSION, directory: "/project", workerTag: TAG };

const REPLIES = {
  accepted: {
    exit: 0,
    text: JSON.stringify({ ok: true, session_id: SESSION, url: claudeSessionUrl(SESSION) }),
  },
  lost: { exit: null, text: "" },
  refused: {
    exit: 1,
    text: JSON.stringify({
      ok: false,
      session_id: SESSION,
      error: `Session not found: ${SESSION}`,
    }),
  },
};
type Reply = keyof typeof REPLIES;

interface Device {
  HostName: string;
  Online: boolean;
  Tags?: string[];
  TailscaleIPs: string[];
}
const device = (address: string, over: Partial<Device> = {}): Device => ({
  HostName: DEVICE,
  Online: true,
  Tags: [TAG],
  TailscaleIPs: [address, "fd7a::1"],
  ...over,
});

interface Options {
  devices?: Device[];
  /** The addresses that answer a ping. */
  alive?: string[];
  send?: Reply;
  /** The machine never comes online. */
  silent?: boolean;
  /** The machine comes online only while the key is being deleted. */
  joinsLate?: boolean;
  create?: () => Promise<typeof KEY>;
  removeKey?: () => Promise<void>;
  noTailscale?: boolean;
  /** Every status and ping takes all the time it is given. */
  slow?: boolean;
}

/** A Mac, Tailscale and a cloud machine with its hook, all in memory. */
function world(options: Options = {}) {
  let clock = 0;
  const devices = [...(options.devices ?? [])];
  const alive = new Set(options.alive ?? []);
  const claudeCommands: ClaudeCommand[] = [];
  const tailscaleCommands: string[][] = [];
  /** When each status and ping before the key's deletion would end at the latest. */
  const latestEnds: number[] = [];
  const deletedKeys: string[] = [];
  const progress: string[] = [];
  const received: { key: string; suffix: string }[] = [];
  let created = 0;

  const join = (address: string) => {
    devices.push(device(address));
    alive.add(address);
  };

  /** What the hook of the machine does with the message. */
  const machine = (brief: string) => {
    const message = readCloudMessage(brief);
    if (message.kind !== "join") throw new Error("the machine does not know this message");
    received.push({ key: message.key, suffix: message.suffix });
    if (!options.silent && !options.joinsLate) join("100.64.0.9");
  };

  const deps: ConnectDeps = {
    claude: {
      now: () => clock,
      spawn: (command) => {
        claudeCommands.push(command);
        const reply = REPLIES[options.send ?? "accepted"];
        // A message whose reply was lost arrives too.
        if (reply !== REPLIES.refused) machine(command.stdin ?? "");
        return {
          output: (async function* () {
            yield new TextEncoder().encode(reply.text);
          })(),
          exited: Promise.resolve(reply.exit),
        };
      },
    },
    keys: {
      create: async () => {
        created += 1;
        return options.create ? options.create() : KEY;
      },
      remove: async ({ id }) => {
        if (options.joinsLate) join("100.64.0.7");
        await options.removeKey?.();
        deletedKeys.push(id);
      },
    },
    tailscale: async (args, timeoutMs) => {
      tailscaleCommands.push(args);
      if (deletedKeys.length === 0) latestEnds.push(clock + timeoutMs);
      if (options.slow) clock += timeoutMs;
      if (options.noTailscale) return { exitCode: 127, stdout: "" };
      if (args[0] === "status") {
        const Peer = Object.fromEntries(devices.map((peer, index) => [`key${index}`, peer]));
        return { exitCode: 0, stdout: JSON.stringify({ BackendState: "Running", Peer }) };
      }
      const address = args.at(-1) ?? "";
      const stdout = alive.has(address)
        ? `pong from ${DEVICE} (${address}) via DERP(nyc) in 54ms\n`
        : `ping "${address}" timed out\nno reply\n`;
      // Over a relay a ping that was answered ends with 1 too.
      return { exitCode: 1, stdout };
    },
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    onProgress: (text) => void progress.push(text),
  };
  return {
    deps,
    claudeCommands,
    tailscaleCommands,
    deletedKeys,
    progress,
    received,
    latestEnds,
    created: () => created,
    elapsed: () => clock,
    connect: () => connectClaudeWorkspace(REQUEST, deps),
  };
}

describe("connectClaudeWorkspace", () => {
  test("sends one key in one message and counts the device that answers a ping", async () => {
    const w = world();
    const result = await w.connect();
    expect(result).toEqual({
      status: "connected",
      address: "100.64.0.9",
      alreadyConnected: false,
      deviceName: DEVICE,
      notes: [],
    });
    expect(w.received).toEqual([{ key: SECRET, suffix: SUFFIX }]);
    expect(w.created()).toBe(1);
    expect(w.claudeCommands).toHaveLength(1);
    // Another join of the machine may have brought it online, so the key may be unused.
    expect(w.deletedKeys).toEqual([KEY.id]);
    expect(w.tailscaleCommands).toContainEqual([
      "ping",
      "--until-direct=false",
      "--c",
      "3",
      "100.64.0.9",
    ]);
  });

  test("the key goes over stdin, and into no argument, note, error or progress text", async () => {
    const outcomes: Options[] = [
      {},
      { silent: true },
      { send: "refused" },
      { send: "lost", silent: true },
      {
        silent: true,
        removeKey: async () => {
          throw new Error(`failed with ${SECRET}`);
        },
      },
    ];
    for (const options of outcomes) {
      const w = world(options);
      const result = await w.connect();
      expect(w.claudeCommands).toHaveLength(1);
      const [command] = w.claudeCommands;
      expect(command?.args).toEqual(["-p", "--cloud", SESSION, "--output-format", "json"]);
      expect(command?.stdin).toContain(SECRET);
      const seen = [command?.args, w.tailscaleCommands, w.progress, result];
      expect(JSON.stringify(seen)).not.toContain(SECRET_PART);
    }
  });

  test("a machine that is already connected gets no message and no key", async () => {
    const w = world({ devices: [device("100.64.0.1")], alive: ["100.64.0.1"] });
    expect(await w.connect()).toMatchObject({ status: "connected", alreadyConnected: true });
    expect(w.claudeCommands).toEqual([]);
    expect(w.created()).toBe(0);
  });

  test("of two devices with the same name the one that answers counts", async () => {
    const w = world({
      devices: [device("100.64.0.1"), device("100.64.0.2")],
      alive: ["100.64.0.2"],
    });
    expect(await w.connect()).toMatchObject({ status: "connected", address: "100.64.0.2" });
    expect(w.claudeCommands).toEqual([]);
  });

  test.each<[string, Partial<Device>]>([
    ["is offline", { Online: false }],
    ["has another tag", { Tags: ["tag:other"] }],
    ["has no tag", { Tags: undefined }],
    ["has another name", { HostName: "claude-cloud-00000000" }],
  ])("a device that %s does not count as this machine", async (_name, over) => {
    const w = world({ devices: [device("100.64.0.1", over)], alive: ["100.64.0.1"] });
    expect(await w.connect()).toMatchObject({ address: "100.64.0.9", alreadyConnected: false });
  });

  test("without a status from this Mac's Tailscale nothing is sent", async () => {
    const w = world({ noTailscale: true });
    expect(await w.connect()).toMatchObject({ status: "failed", failedStep: "device" });
    expect(w.claudeCommands).toEqual([]);
    expect(w.created()).toBe(0);
  });

  test("a text that is no session id is refused and not repeated", async () => {
    const w = world();
    const result = await connectClaudeWorkspace({ ...REQUEST, sessionId: SECRET }, w.deps);
    expect(result).toMatchObject({ status: "failed", failedStep: "session" });
    expect(JSON.stringify(result)).not.toContain(SECRET_PART);
    expect(w.claudeCommands).toEqual([]);
  });

  test.each<[string, Error, string]>([
    [
      "a refused creation",
      new WorkerKeyError("create", "Tailscale created no key (HTTP 403)"),
      "HTTP 403",
    ],
    [
      "a key with a wrong expiry or tag",
      new WorkerKeyError("check", "Tailscale returned a key that is not as ordered"),
      "not as ordered",
    ],
    ["an unknown error", new Error(`failed with ${SECRET}`), "unexpected error"],
  ])("%s names the key step and sends nothing", async (_name, error, words) => {
    const w = world({
      create: async () => {
        throw error;
      },
    });
    const result = await w.connect();
    expect(result).toMatchObject({ status: "failed", failedStep: "key" });
    expect(result.status === "failed" && result.message).toContain(words);
    expect(JSON.stringify(result)).not.toContain(SECRET_PART);
    expect(w.claudeCommands).toEqual([]);
  });

  describe("once a key exists", () => {
    test("a refused message ends at once, and the key is deleted", async () => {
      const w = world({ send: "refused" });
      const result = await w.connect();
      expect(result).toMatchObject({ status: "failed", failedStep: "send" });
      expect(result.status === "failed" && result.message).toContain("session_not_found");
      expect(w.deletedKeys).toEqual([KEY.id]);
      expect(result.notes).toEqual([`Key ${KEY.id} was deleted`]);
      expect(w.claudeCommands).toHaveLength(1);
      expect(w.elapsed()).toBe(0);
    });

    test("an unconfirmed message is waited for and not sent again", async () => {
      const w = world({ send: "lost" });
      expect(await w.connect()).toMatchObject({ status: "connected", alreadyConnected: false });
      expect(w.claudeCommands).toHaveLength(1);
      expect(w.progress.at(-1)).toContain(UNCONFIRMED);
    });

    test("an unconfirmed message and no device name the send step", async () => {
      const w = world({ send: "lost", silent: true });
      const result = await w.connect();
      expect(result).toMatchObject({ status: "failed", failedStep: "send" });
      expect(result.status === "failed" && result.message).toContain(UNCONFIRMED);
      expect(w.claudeCommands).toHaveLength(1);
      expect(w.deletedKeys).toEqual([KEY.id]);
    });

    test("no device in time names the likely causes and the session, after 10 minutes", async () => {
      const w = world({ silent: true });
      const result = await w.connect();
      expect(result).toMatchObject({ status: "failed", failedStep: "join" });
      const message = result.status === "failed" ? result.message : "";
      for (const words of [
        "10 minutes",
        "older than the hook",
        "blocks Tailscale",
        "did not start",
        claudeSessionUrl(SESSION),
      ]) {
        expect(message).toContain(words);
      }
      expect(w.elapsed()).toBe(JOIN_WAIT_MS);
      expect(w.claudeCommands).toHaveLength(1);
      expect(w.deletedKeys).toEqual([KEY.id]);
    });

    test("a device that appears while the key is deleted counts as connected", async () => {
      const w = world({ joinsLate: true });
      expect(await w.connect()).toMatchObject({
        status: "connected",
        address: "100.64.0.7",
        alreadyConnected: true,
      });
      expect(w.deletedKeys).toEqual([KEY.id]);
    });

    test("a key that cannot be deleted is reported with its id and expiry", async () => {
      const left = new WorkerKeyError("delete", `Key ${KEY.id} expires ${KEY.expiresAt}`);
      for (const error of [left, new Error(`failed with ${SECRET}`)]) {
        const w = world({
          silent: true,
          removeKey: async () => {
            throw error;
          },
        });
        const notes = (await w.connect()).notes.join("\n");
        expect(notes).toContain(KEY.id);
        expect(notes).toContain(KEY.expiresAt);
        expect(notes).not.toContain(SECRET_PART);
      }
    });
  });

  test("a key that cannot be deleted after a success is reported, and it stays a success", async () => {
    const w = world({
      removeKey: async () => {
        throw new WorkerKeyError("delete", `Key ${KEY.id} expires ${KEY.expiresAt}`);
      },
    });
    const result = await w.connect();
    expect(result).toMatchObject({ status: "connected", alreadyConnected: false });
    expect(result.notes).toEqual([`Key ${KEY.id} expires ${KEY.expiresAt}`]);
  });

  test("no status or ping in the wait may run past its end", async () => {
    const stale = [1, 2, 3, 4].map((n) => device(`100.64.0.${n}`));
    const w = world({ devices: stale, silent: true, slow: true });
    expect(await w.connect()).toMatchObject({ status: "failed", failedStep: "join" });
    // The look before the key was made comes before the wait, and takes its own time.
    const beforeTheWait = 10_000 + stale.length * 20_000;
    expect(Math.max(...w.latestEnds)).toBeLessThanOrEqual(beforeTheWait + JOIN_WAIT_MS);
  });

  test("the key lives longer than the wait for the join", () => {
    expect(JOIN_WAIT_MS).toBe(10 * 60_000);
    expect(JOIN_WAIT_MS).toBeLessThan(WORKER_KEY_SECONDS * 1000);
  });
});
