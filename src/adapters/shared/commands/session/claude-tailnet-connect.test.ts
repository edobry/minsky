import { describe, expect, test } from "bun:test";
import {
  createExchangeId,
  createHandoverKeyPair,
  createOneTimeCode,
  type HandoverResult,
  openSecret,
  writeRequest,
  writeResult,
} from "@minsky/domain/session/cloud/key-handover";
import { WORKER_KEY_SECONDS, WorkerKeyError } from "@minsky/domain/tailscale/worker-keys";
import type { ClaudeCommand } from "./claude-cloud";
import {
  connectClaudeWorkspace,
  type ConnectDeps,
  type ConnectRequest,
  deviceSuffix,
  JOIN_WAIT_MS,
  REQUEST_WAIT_MS,
} from "./claude-tailnet-connect";

const SESSION = "session_01Hh2QNWtH5ZwwrBhULbpGxW";
const TAG = "tag:invented-worker";
const SECRET = "tskey-auth-kMadeUp-InventedForThisTestOnly";
/** What a failure says when the reply to a message was lost. */
const UNCONFIRMED = "not known whether";
const SECRET_PART = "InventedForThisTestOnly";
const SUFFIX = deviceSuffix(SESSION);
const PREFIX = `claude/tailnet-${SUFFIX}-`;
const DEVICE = `claude-cloud-${SUFFIX}`;
const KEY = { id: "kMadeUp", authKey: SECRET, expiresAt: "2026-01-01T00:15:00.000Z" };
const REQUEST: ConnectRequest = { sessionId: SESSION, directory: "/project", workerTag: TAG };
/** One pair for all tests: making one takes most of the time. */
const PAIR = createHandoverKeyPair();

const REPLIES = {
  accepted: {
    exit: 0,
    text: JSON.stringify({
      ok: true,
      session_id: SESSION,
      url: `https://claude.ai/code/${SESSION}?from=cli`,
    }),
  },
  lost: { exit: null, text: "" },
  missing: {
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
  branches?: Record<string, string>;
  ask?: Reply;
  send?: Reply;
  /** What the machine publishes when it is asked. Null: nothing. */
  offer?: (exchange: { exchangeId: string; code: string }) => string | null;
  /** What the machine reports instead of joining. */
  report?: HandoverResult;
  /** The machine takes the key and never comes online. */
  silent?: boolean;
  /** The machine joins by itself while it answers this message. */
  joinsByItself?: "ask" | "send";
  create?: () => Promise<typeof KEY>;
  removeKey?: () => Promise<void>;
  undeletable?: boolean;
  noTailscale?: boolean;
}

/** A Mac, GitHub, Tailscale and a cloud machine, all in memory. */
function world(options: Options = {}) {
  let clock = 0;
  const devices = [...(options.devices ?? [])];
  const alive = new Set(options.alive ?? []);
  const branches = new Map(Object.entries(options.branches ?? {}));
  const claudeCommands: ClaudeCommand[] = [];
  const tailscaleCommands: string[][] = [];
  const deletedKeys: string[] = [];
  const progress: string[] = [];
  const received: string[] = [];
  let created = 0;
  let exchange = { exchangeId: "", code: "" };

  const join = (address: string) => {
    devices.push(device(address));
    alive.add(address);
  };

  /** The machine does what the message asks for. */
  const machine = (brief: string) => {
    const asked = /request ([0-9a-f]{32}) ([0-9a-f]{8}) <<'CODE'\n([0-9a-f]{64})\n/.exec(brief);
    if (asked) {
      exchange = { exchangeId: asked[1] ?? "", code: asked[3] ?? "" };
      const offer = options.offer ?? ((made) => writeRequest(made, PAIR.publicKey));
      const text = offer(exchange);
      if (text !== null) branches.set(`${PREFIX}request-${exchange.exchangeId}`, text);
      if (options.joinsByItself === "ask") join("100.64.0.7");
      return;
    }
    const sent = /accept (\w+) \w+ ([0-9a-f]{64}) <<'BLOCK'\n([0-9a-f ]+)\n/.exec(brief);
    if (!sent) throw new Error("the machine does not know this message");
    const block = { block: sent[3] ?? "", sha256: sent[2] };
    received.push(openSecret(block, PAIR.privateKey, sent[1] ?? ""));
    if (options.joinsByItself === "send") join("100.64.0.7");
    if (options.report) {
      branches.set(`${PREFIX}result-${exchange.exchangeId}`, writeResult(exchange, options.report));
    } else if (!options.silent) {
      join("100.64.0.9");
    }
  };

  const deps: ConnectDeps = {
    claude: {
      now: () => clock,
      spawn: (command) => {
        claudeCommands.push(command);
        const isAsk = command.stdin?.includes(" request ") === true;
        const reply = REPLIES[(isAsk ? options.ask : options.send) ?? "accepted"];
        if (reply === REPLIES.accepted) machine(command.stdin ?? "");
        return {
          output: (async function* () {
            yield new TextEncoder().encode(reply.text);
          })(),
          exited: Promise.resolve(reply.exit),
        };
      },
    },
    branches: {
      read: async (branch) => branches.get(branch) ?? null,
      list: async (prefix) => [...branches.keys()].filter((name) => name.startsWith(prefix)),
      remove: async (branch) => {
        if (options.undeletable) throw new Error("refused");
        return branches.delete(branch) ? "service" : "already-gone";
      },
    },
    keys: {
      create: async () => {
        created += 1;
        return options.create ? options.create() : KEY;
      },
      remove: async ({ id }) => {
        await options.removeKey?.();
        deletedKeys.push(id);
      },
    },
    tailscale: async (args) => {
      tailscaleCommands.push(args);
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
    branches,
    claudeCommands,
    tailscaleCommands,
    deletedKeys,
    progress,
    received,
    created: () => created,
    elapsed: () => clock,
    connect: () => connectClaudeWorkspace(REQUEST, deps),
  };
}

describe("connectClaudeWorkspace", () => {
  test("hands the machine a key and counts it as connected when it answers a ping", async () => {
    const w = world();
    const result = await w.connect();
    expect(result).toMatchObject({
      status: "connected",
      address: "100.64.0.9",
      alreadyConnected: false,
      deviceName: DEVICE,
    });
    expect(w.received).toEqual([SECRET]);
    expect(w.created()).toBe(1);
    expect(w.deletedKeys).toEqual([]);
    expect([...w.branches.keys()]).toEqual([]);
    expect(result.notes.join("\n")).toContain("with the service token");
    expect(w.tailscaleCommands).toContainEqual([
      "ping",
      "--until-direct=false",
      "--c",
      "3",
      "100.64.0.9",
    ]);
  });

  test("the key is in no message, argument, note or progress text", async () => {
    const good = world();
    const bad = world({ silent: true });
    const results = [await good.connect(), await bad.connect()];
    for (const w of [good, bad]) {
      const seen = [w.claudeCommands, w.tailscaleCommands, w.progress, [...w.branches], results];
      expect(JSON.stringify(seen)).not.toContain(SECRET_PART);
      for (const { args } of w.claudeCommands) {
        expect(args).toEqual(["-p", "--cloud", SESSION, "--output-format", "json"]);
      }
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
  });

  test("a text that is no session id is refused and not repeated", async () => {
    const w = world();
    const result = await connectClaudeWorkspace({ ...REQUEST, sessionId: SECRET }, w.deps);
    expect(result).toMatchObject({ status: "failed", failedStep: "session" });
    expect(JSON.stringify(result)).not.toContain(SECRET_PART);
    expect(w.claudeCommands).toEqual([]);
  });

  describe("before a key exists", () => {
    const other = { exchangeId: createExchangeId(), code: createOneTimeCode() };
    const wrongFingerprint = (made: typeof other) => {
      const request = JSON.parse(writeRequest(made, PAIR.publicKey)) as Record<string, unknown>;
      return JSON.stringify({ ...request, sha256: "0".repeat(64) });
    };

    test.each<[string, Options, string, string]>([
      ["a refused message", { ask: "missing" }, "ask", "session_not_found"],
      ["a message without a reply", { ask: "lost" }, "ask", UNCONFIRMED],
      ["no request in time", { offer: () => null }, "request", "15 minutes"],
      [
        "a request with a wrong code",
        { offer: ({ exchangeId }) => writeRequest({ ...other, exchangeId }, PAIR.publicKey) },
        "request",
        "authentication code",
      ],
      [
        "a request of another exchange",
        { offer: () => writeRequest(other, PAIR.publicKey) },
        "request",
        "another exchange",
      ],
      ["a wrong fingerprint", { offer: wrongFingerprint }, "request", "fingerprint"],
    ])("%s names its step and creates no key", async (_name, options, step, words) => {
      const w = world(options);
      const result = await w.connect();
      expect(result).toMatchObject({ status: "failed", failedStep: step });
      expect(result.status === "failed" && result.message).toContain(words);
      expect(w.created()).toBe(0);
      expect(w.claudeCommands).toHaveLength(1);
      expect([...w.branches.keys()]).toEqual([]);
      expect(w.elapsed()).toBeLessThanOrEqual(REQUEST_WAIT_MS + 10_000);
    });

    test("a request is found although the reply to the message was lost", async () => {
      const w = world({ ask: "lost" });
      const { spawn } = w.deps.claude;
      let first = true;
      w.deps.claude.spawn = (command) => {
        if (first) {
          first = false;
          const lost = spawn(command);
          const asked = /request ([0-9a-f]{32}) \w+ <<'CODE'\n([0-9a-f]{64})/.exec(
            command.stdin ?? ""
          );
          const exchangeId = asked?.[1] ?? "";
          const made = writeRequest({ exchangeId, code: asked?.[2] ?? "" }, PAIR.publicKey);
          w.branches.set(`${PREFIX}request-${exchangeId}`, made);
          return lost;
        }
        return spawn(command);
      };
      expect((await w.connect()).status).toBe("connected");
      expect(w.claudeCommands).toHaveLength(2);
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
    ])("%s names the key step and sends no key", async (_name, error, words) => {
      const w = world({
        create: async () => {
          throw error;
        },
      });
      const result = await w.connect();
      expect(result).toMatchObject({ status: "failed", failedStep: "key" });
      expect(result.status === "failed" && result.message).toContain(words);
      expect(JSON.stringify(result)).not.toContain(SECRET_PART);
      expect(w.claudeCommands).toHaveLength(1);
    });
  });

  describe("once a key exists", () => {
    const report: HandoverResult = {
      status: "failed",
      steps: ["key", "daemon"],
      failedStep: "join",
      message: "Tailscale refused the key",
    };

    test.each<[string, Options, string, string]>([
      ["a refused message", { send: "missing" }, "send", "session_not_found"],
      ["a message without a reply", { send: "lost" }, "send", UNCONFIRMED],
      ["a reported failure", { report }, "join", "Tailscale refused the key"],
      ["no device in time", { silent: true }, "join", "10 minutes"],
    ])("%s names its step, and the key is deleted", async (_name, options, step, words) => {
      const w = world(options);
      const result = await w.connect();
      expect(result).toMatchObject({ status: "failed", failedStep: step });
      expect(result.status === "failed" && result.message).toContain(words);
      expect(w.deletedKeys).toEqual([KEY.id]);
      expect(w.created()).toBe(1);
      expect(w.claudeCommands).toHaveLength(2);
      expect([...w.branches.keys()]).toEqual([]);
    });

    test("the progress text does not claim that an unconfirmed message arrived", async () => {
      const lost = world({ send: "lost" });
      await lost.connect();
      expect(lost.progress.at(-1)).toContain(UNCONFIRMED);
    });

    test("a reported failure ends the wait at once", async () => {
      const w = world({ report });
      await w.connect();
      expect(w.elapsed()).toBeLessThan(JOIN_WAIT_MS);
    });

    test("a report that this machine did not write is ignored", async () => {
      const w = world({ silent: true });
      const { read } = w.deps.branches;
      w.deps.branches.read = async (branch) => {
        const exchangeId = /-result-(\w+)$/.exec(branch)?.[1];
        if (exchangeId === undefined) return read(branch);
        return writeResult({ exchangeId, code: createOneTimeCode() }, report);
      };
      const result = await w.connect();
      expect(result.status === "failed" && result.message).not.toContain("refused the key");
      expect(w.elapsed()).toBeGreaterThanOrEqual(JOIN_WAIT_MS);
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

  describe("a machine that joins by itself", () => {
    test("while it was asked for its public key gets no key", async () => {
      const w = world({ joinsByItself: "ask" });
      expect(await w.connect()).toMatchObject({
        status: "connected",
        address: "100.64.0.7",
        alreadyConnected: true,
      });
      expect(w.created()).toBe(0);
      expect(w.claudeCommands).toHaveLength(1);
      expect([...w.branches.keys()]).toEqual([]);
    });

    test("before the handover failed is connected, and the unused key is deleted", async () => {
      const report: HandoverResult = {
        status: "failed",
        steps: ["key"],
        failedStep: "join",
        message: "Another join was running",
      };
      const w = world({ joinsByItself: "send", report });
      // The report is read only when no device answers, so the first ping of the wait is lost.
      const { tailscale } = w.deps;
      let lost = false;
      w.deps.tailscale = async (args, timeoutMs) => {
        if (args[0] === "ping" && !lost) {
          lost = true;
          return { exitCode: 1, stdout: "no reply\n" };
        }
        return tailscale(args, timeoutMs);
      };
      expect(await w.connect()).toMatchObject({
        status: "connected",
        address: "100.64.0.7",
        alreadyConnected: true,
      });
      expect(w.deletedKeys).toEqual([KEY.id]);
      expect([...w.branches.keys()]).toEqual([]);
    });
  });

  describe("branches", () => {
    test("leftovers of this session are deleted, those of another are kept", async () => {
      const foreign = "claude/tailnet-00000000-request-1";
      const w = world({ branches: { [`${PREFIX}result-old`]: "old", [foreign]: "in use" } });
      expect((await w.connect()).status).toBe("connected");
      expect([...w.branches.keys()]).toEqual([foreign]);
    });

    test("one that cannot be deleted is named, and the connection still counts", async () => {
      const w = world({ undeletable: true });
      const result = await w.connect();
      expect(result.status).toBe("connected");
      const [branch] = [...w.branches.keys()];
      expect(branch).toStartWith(`${PREFIX}request-`);
      expect(result.notes).toEqual([`Branch ${branch} could not be deleted; delete it on GitHub`]);
    });

    test("GitHub out of reach is reported, not thrown", async () => {
      const w = world();
      const unreachable = async () => {
        throw new Error("no network");
      };
      w.deps.branches.list = unreachable;
      w.deps.branches.read = unreachable;
      const result = await w.connect();
      expect(result).toMatchObject({ status: "failed", failedStep: "request" });
      expect(result.status === "failed" && result.message).toContain("GitHub could not be read");
      expect(result.notes.join("\n")).toContain(PREFIX);
    });
  });

  test("the key lives longer than the wait for the join", () => {
    expect(JOIN_WAIT_MS).toBeLessThan(WORKER_KEY_SECONDS * 1000);
  });
});
