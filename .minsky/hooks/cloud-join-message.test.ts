import { describe, expect, test } from "bun:test";

import {
  JOIN_MARKER,
  writeJoinMessage,
  writeSettingsMessage,
  writeStartMessage,
} from "../../packages/domain/src/session/cloud/join-message";
import {
  type CommandResult,
  joinTailnet,
  nameTailnetMachine,
  type TailnetDeps,
  TAILSCALE_SHA256,
} from "../../scripts/cloud-workspace/claude-tailnet";
import {
  clearWaiting,
  HOLD_START_LIMIT_MS,
  startWaiting,
  takeProposal,
} from "../../scripts/cloud-workspace/claude-tailnet-wait";
import {
  type CloudMessageDeps,
  DOWNLOAD_WAIT_LIMIT_MS,
  handleCloudMessage,
  LOCK_WAIT_MS,
  NOTHING_TO_PROPOSE_REASON,
  type PromptBlock,
  type PromptContext,
} from "./cloud-join-message";
import { runUserPromptSubmit } from "./dispatch-userpromptsubmit";
import { runDispatcher } from "./dispatcher";
import type { GuardRegistration } from "./registry";
import { advisoryEffect } from "./registry-effects";
import type { ToolHookInput } from "./types";

const SECRET_PART = "InventedForThisTestOnly";
const KEY = `tskey-auth-kMadeUp-${SECRET_PART}`;
const SUFFIX = "ab12cd34";
const LOCK = "/state/join.lock";
const SIGN_IN = "controlplane.tailscale.com";
const FIXED = [SIGN_IN, "pkgs.tailscale.com"];
const EVENT = "UserPromptSubmit";
const KEY_MESSAGE = writeJoinMessage({ key: KEY, suffix: SUFFIX });
const CLOUD = { CLAUDE_CODE_REMOTE: "true", PATH: "/bin" };

const ok = (stdout = ""): CommandResult => ({ exitCode: 0, stdout, stderr: "", timedOut: false });

interface MachineOptions {
  daemon?: "none" | "running";
  installed?: boolean;
  /** The name a connected machine has. */
  hostName?: string;
  renameFails?: boolean;
  /** Each command takes all the time it is given, and the daemon answers at the last moment. */
  slow?: boolean;
  throws?: "load" | "join";
  /** The proxy refuses every host that it is asked about. */
  blockedHosts?: boolean;
  /** The program that keeps the key never comes up. */
  holdSilent?: boolean;
  env?: Record<string, string | undefined>;
}

/** A cloud machine in memory, with everything that left the hook recorded. */
function machine(options: MachineOptions = {}) {
  const files = new Map<string, string>();
  const written: string[] = [];
  const commands: string[][] = [];
  const childEnvironments: Record<string, string | undefined>[] = [];
  const joins: { env: TailnetDeps["env"]; hostSuffix: string; options: unknown }[] = [];
  let daemon: "none" | "stopped" | "running" = options.daemon ?? "none";
  let daemonStarted = Number.POSITIVE_INFINITY;
  let clock = 0;
  let loads = 0;
  if (options.installed) {
    files.set("/state/bin/tailscale", "verified");
    files.set("/state/bin/tailscaled", "verified");
  }
  const env = { ...(options.env ?? CLOUD) };
  const holds: string[] = [];

  const base: TailnetDeps = {
    env: { PATH: "/the-process" },
    arch: "x64",
    stateDir: "/state",
    hostSuffix: "00000000",
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    run: (command, { env: childEnv, timeoutMs }) => {
      if (options.slow) clock += timeoutMs;
      commands.push(command);
      childEnvironments.push(childEnv);
      const line = command.join(" ");
      if (options.blockedHosts && command.includes("--parallel")) {
        const urls = command.filter((part) => part.startsWith("https://"));
        return ok(urls.map((url) => `403 ${url}`).join("\n"));
      }
      if (line.includes(" status ")) {
        const silent = options.slow && clock < daemonStarted + 15_000;
        if (daemon === "none" || (daemon !== "running" && silent)) {
          return { ...ok(), exitCode: 1 };
        }
        return ok(
          JSON.stringify({
            BackendState: daemon === "running" ? "Running" : "NeedsLogin",
            Self: { HostName: options.hostName ?? `claude-cloud-${SUFFIX}` },
          })
        );
      }
      if (line.includes(" set --hostname=")) {
        return { ...ok(), exitCode: options.renameFails ? 1 : 0 };
      }
      if (line.includes(" up ")) {
        daemon = "running";
        return ok();
      }
      if (command[0] === "tar") {
        const target = command[command.indexOf("-C") + 1] ?? "";
        files.set(`${target}/tailscaled`, "verified");
      }
      return ok();
    },
    startDaemon: (command, childEnv) => {
      commands.push(command);
      childEnvironments.push(childEnv);
      daemonStarted = clock;
      daemon = "stopped";
    },
    files: {
      exists: (path) => files.has(path),
      read: (path) => files.get(path) ?? null,
      makePrivateDir: () => {},
      writePrivate: (path, text) => {
        if (files.has(path)) throw new Error("the file is already there");
        written.push(path);
        files.set(path, text);
      },
      rename: (from, to) => {
        for (const [path, text] of [...files]) {
          if (path !== from && !path.startsWith(`${from}/`)) continue;
          files.delete(path);
          files.set(to + path.slice(from.length), text);
        }
      },
      remove: (path) => void files.delete(path),
      sha256: () => TAILSCALE_SHA256.amd64,
    },
  };

  const deps: CloudMessageDeps = {
    env,
    tailnet: async () => {
      loads += 1;
      if (options.throws === "load") throw new Error(`no module; ${KEY}`);
      return {
        deps: base,
        join: async (tailnet, joinOptions) => {
          joins.push({
            env: tailnet?.env ?? {},
            hostSuffix: tailnet?.hostSuffix ?? "",
            options: joinOptions,
          });
          if (options.throws === "join") throw new Error(`broke while holding ${KEY}`);
          return joinTailnet(tailnet, joinOptions);
        },
        name: nameTailnetMachine,
        waiting: {
          start: (tailnet, request, blocked) =>
            startWaiting(tailnet, request, blocked, (line) => {
              holds.push(line);
              // What `hold` does first.
              if (!options.holdSilent) files.set("/state/wait-holder", JSON.parse(line).mark);
            }),
          clear: clearWaiting,
          propose: takeProposal,
        },
      };
    },
  };
  const nameCommands = () => commands.filter((c) => c.some((a) => a.startsWith("--hostname=")));
  return {
    deps,
    env,
    base,
    files,
    written,
    commands,
    childEnvironments,
    joins,
    nameCommands,
    holds,
    loads: () => loads,
    elapsed: () => clock,
  };
}

const isBlock = (taken: PromptBlock | PromptContext | null) => {
  const decision = taken !== null && "decision" in taken ? taken : null;
  expect(decision?.decision).toBe("block");
  expect(decision?.hookSpecificOutput).toEqual({
    hookEventName: EVENT,
    suppressOriginalPrompt: true,
  });
  return decision?.reason ?? "";
};

const kinds: [string, string][] = [
  ["a settings message with nothing on record", writeSettingsMessage()],
  ["a start message", writeStartMessage()],
  ["a key message", KEY_MESSAGE],
  ["a message with a marker that cannot be read", `${JOIN_MARKER}\n${KEY}`],
  ["a marker of another version", `minsky-cloud-join v2\n${KEY}`],
  ["a marker with no version", `minsky-cloud-join\n${KEY}`],
  ["a marker with text behind it", `${JOIN_MARKER} please\n${KEY}`],
  ["a key on the marker's line", `minsky-cloud-join ${KEY}`],
];

describe("handleCloudMessage", () => {
  test.each(kinds)("outside a cloud session, %s is left alone", async (_name, prompt) => {
    for (const env of [{}, { CLAUDE_CODE_REMOTE: "false" }]) {
      const m = machine({ env });
      expect(await handleCloudMessage({ prompt }, m.deps)).toBeNull();
      expect(m.loads()).toBe(0);
    }
  });

  test.each([
    ["an ordinary message", { prompt: "Run the tests." }],
    ["no message", {}],
  ])("in a cloud session, %s is left alone", async (_name, input) => {
    const m = machine();
    expect(await handleCloudMessage(input, m.deps)).toBeNull();
    expect(m.loads()).toBe(0);
  });

  test("a start message is blocked without touching the Tailnet", async () => {
    const m = machine();
    const reason = isBlock(await handleCloudMessage({ prompt: writeStartMessage() }, m.deps));
    expect(reason).toBe("Minsky is preparing this machine.");
    expect(m.loads()).toBe(0);
  });

  test("a message that cannot be read is blocked with the reader's reason", async () => {
    const m = machine();
    const prompt = `${JOIN_MARKER}\n${KEY}`;
    const reason = isBlock(await handleCloudMessage({ prompt }, m.deps));
    expect(reason).toContain("not in the expected form");
    expect(reason).not.toContain(SECRET_PART);
    expect(m.loads()).toBe(0);
  });

  test("a key message joins with the key and the suffix of the message", async () => {
    const m = machine();
    const reason = isBlock(await handleCloudMessage({ prompt: KEY_MESSAGE }, m.deps));

    expect(reason).toStartWith("This machine is on the private Tailnet.");
    expect(m.joins).toEqual([
      {
        env: { ...CLOUD, TS_AUTHKEY: KEY },
        hostSuffix: SUFFIX,
        options: {
          waitForLock: true,
          lockWaitMs: LOCK_WAIT_MS,
          installAfterWaitMs: DOWNLOAD_WAIT_LIMIT_MS,
          checkMinsky: false,
          // The message carries no relays here, so the list is the two fixed hosts (mt#7062).
          hosts: FIXED,
        },
      },
    ]);
    // The environment that was handed over, and the process's own, stay without the key.
    expect(m.env).toEqual(CLOUD);
    expect(process.env["TS_AUTHKEY"]).not.toBe(KEY);
  });

  test("the key is in no command, no child's environment, no lasting file and no output", async () => {
    const m = machine();
    const decision = await handleCloudMessage({ prompt: KEY_MESSAGE }, m.deps);

    expect(m.written).toContain("/state/join-key");
    for (const channel of [m.commands, m.childEnvironments, [...m.files], decision]) {
      expect(JSON.stringify(channel)).not.toContain(SECRET_PART);
    }
  });

  test.each([
    ["has the name already", `claude-cloud-${SUFFIX}`, 0],
    ["has another name", "claude-cloud-ffffffff", 1],
  ])("a connected machine that %s says so", async (_name, hostName, renames) => {
    const m = machine({ daemon: "running", hostName });
    const reason = isBlock(await handleCloudMessage({ prompt: KEY_MESSAGE }, m.deps));

    expect(reason).toStartWith("This machine was already connected to the private Tailnet.");
    expect(m.nameCommands()).toHaveLength(renames);
    if (renames) expect(m.nameCommands()[0]).toContain(`--hostname=claude-cloud-${SUFFIX}`);
    expect(m.commands.some((command) => command.includes("up"))).toBe(false);
  });

  test("a name that cannot be set is said", async () => {
    const m = machine({ daemon: "running", hostName: "other", renameFails: true });
    const reason = isBlock(await handleCloudMessage({ prompt: KEY_MESSAGE }, m.deps));
    expect(reason).toContain("could not be given the name");
  });

  test.each(["load", "join"] as const)(
    "an error in the %s ends in a block with a fixed reason",
    async (throws) => {
      const m = machine({ throws });
      const reason = isBlock(await handleCloudMessage({ prompt: KEY_MESSAGE }, m.deps));
      expect(reason).toBe(
        "The Tailnet step broke off with an error, so live Minsky is not available."
      );
    }
  );

  const OTHER_NAME = "claude-cloud-ffffffff";
  const JOINED = "This machine is on the private Tailnet.";

  /** Another join holds the lock and lets go after `heldMs`, connected or not. */
  function lockedMachine(options: MachineOptions, heldMs: number, connects = false) {
    const m = machine({ ...options, hostName: OTHER_NAME });
    m.files.set(LOCK, "0");
    const { sleep, run } = m.base;
    let waited = 0;
    let connected = false;
    m.base.sleep = async (ms) => {
      await sleep(ms);
      waited += ms;
      if (waited === heldMs) {
        m.files.delete(LOCK);
        connected = connects;
      }
    };
    m.base.run = (command, runOptions) => {
      const reply = run(command, runOptions);
      if (!connected || !command.includes("status")) return reply;
      const Self = { HostName: OTHER_NAME };
      return ok(JSON.stringify({ BackendState: "Running", Self }));
    };
    const handle = async () => isBlock(await handleCloudMessage({ prompt: KEY_MESSAGE }, m.deps));
    return { ...m, handle };
  }

  test("a join that another one finishes after a minute only takes the name", async () => {
    const m = lockedMachine({}, 60_000, true);
    expect(await m.handle()).toStartWith("This machine was already connected");
    expect(m.nameCommands()[0]).toContain(`--hostname=claude-cloud-${SUFFIX}`);
    expect(m.commands.some((command) => command.includes("up"))).toBe(false);
  });

  test("when the other join gives up, the message's key is used", async () => {
    const m = lockedMachine({ installed: true }, 60_000);
    expect(await m.handle()).toStartWith(JOINED);
    expect(m.commands.some((command) => command.includes("up"))).toBe(true);
  });

  test("after a long wait no download is begun", async () => {
    const m = lockedMachine({}, 60_000);
    const reason = await m.handle();
    expect(reason).toContain("no time left to download Tailscale");
    // curl also asks the proxy about the hosts; the download is the call with -fsSL.
    expect(m.commands.some((command) => command.includes("-fsSL"))).toBe(false);
    expect(m.files.has(LOCK)).toBe(false);
  });

  // The entry has 245 seconds; the rest is for starting the programs themselves. Each
  // other join lets go just before this one would stop waiting for that course.
  test.each([
    ["a short wait and a cold join", {}, DOWNLOAD_WAIT_LIMIT_MS - 500, 200],
    ["a long wait and a join without download", { installed: true }, LOCK_WAIT_MS - 500, 200],
  ])("%s fits the dispatcher's time limit", async (_name, options, heldMs, atLeast) => {
    const m = lockedMachine({ ...options, slow: true }, heldMs);
    expect(await m.handle()).toStartWith(JOINED);
    expect(m.elapsed() / 1000).toBeGreaterThan(atLeast);
    expect(m.elapsed() / 1000).toBeLessThan(235);
  });
});

describe("an environment that blocks a host", () => {
  const RELAY = "derp1f.tailscale.com";
  const ADDRESS = "https://cockpit.example.invalid";
  const WITH_LIST = writeJoinMessage({
    key: KEY,
    suffix: SUFFIX,
    relays: [RELAY],
    cockpitUrl: ADDRESS,
  });
  const SETTINGS = { prompt: writeSettingsMessage() };

  test("the key goes to the program that keeps it, and the message is blocked", async () => {
    const m = machine({ blockedHosts: true });
    const reason = isBlock(await handleCloudMessage({ prompt: WITH_LIST }, m.deps));

    expect(reason).toContain("This cloud environment blocks");
    expect(reason).toContain(RELAY);
    expect(reason).not.toContain(SECRET_PART);
    expect(m.holds).toHaveLength(1);
    expect(JSON.parse(m.holds[0] ?? "")).toMatchObject({
      key: KEY,
      suffix: SUFFIX,
      cockpitUrl: ADDRESS,
      hosts: [...FIXED, RELAY],
    });
    // Changed expectation: before, the key was in no file. Now the request file holds it,
    // so that a program that the sleeping machine lost can be started again.
    const withKey = [...m.files].filter(([, text]) => text.includes(SECRET_PART));
    expect(withKey.map(([path]) => path)).toEqual(["/state/wait-request.json"]);
  });

  test("the third message then passes with the text, once", async () => {
    const m = machine({ blockedHosts: true });
    await handleCloudMessage({ prompt: WITH_LIST }, m.deps);

    const first = await handleCloudMessage(SETTINGS, m.deps);
    expect(first).toEqual({
      hookSpecificOutput: {
        hookEventName: EVENT,
        additionalContext: expect.stringContaining(`MINSKY_CLOUD_COCKPIT_URL=${ADDRESS}`),
      },
    });
    expect(JSON.stringify(first)).toContain(RELAY);
    expect(JSON.stringify(first)).not.toContain("tskey");

    const second = await handleCloudMessage(SETTINGS, m.deps);
    expect(isBlock(second)).toBe(NOTHING_TO_PROPOSE_REASON);
  });

  test("without blocked hosts on record the third message is blocked", async () => {
    for (const options of [{}, { installed: true }]) {
      const m = machine(options);
      await handleCloudMessage({ prompt: WITH_LIST }, m.deps);
      const reply = await handleCloudMessage(SETTINGS, m.deps);
      expect(isBlock(reply)).toBe(NOTHING_TO_PROPOSE_REASON);
    }
  });

  test("a join that ends before the check leaves the record as it is", async () => {
    const m = machine({ blockedHosts: true });
    await handleCloudMessage({ prompt: WITH_LIST }, m.deps);
    // Another join holds the lock for longer than this one waits.
    m.files.set(LOCK, "0");
    await handleCloudMessage({ prompt: WITH_LIST }, m.deps);

    const reply = await handleCloudMessage(SETTINGS, m.deps);
    expect(JSON.stringify(reply)).toContain(RELAY);
  });

  // The longest course that starts the program: the longest wait for the lock, every
  // command at its limit, and the whole wait for a program that does not come up.
  test("with a program that never comes up the hook stays inside its time limit", async () => {
    const m = machine({ blockedHosts: true, holdSilent: true, slow: true });
    m.files.set(LOCK, "0");
    const { sleep } = m.base;
    m.base.sleep = async (ms) => {
      await sleep(ms);
      if (m.elapsed() >= LOCK_WAIT_MS - 500) m.files.delete(LOCK);
    };
    const reason = isBlock(await handleCloudMessage({ prompt: WITH_LIST }, m.deps));

    expect(reason).toContain("This cloud environment blocks");
    expect(m.elapsed()).toBeGreaterThanOrEqual(LOCK_WAIT_MS + HOLD_START_LIMIT_MS);
    expect(m.elapsed() / 1000).toBeLessThan(235);
  });

  test("a later join that gets through takes the hosts off the record", async () => {
    const options = { blockedHosts: true };
    const m = machine(options);
    await handleCloudMessage({ prompt: WITH_LIST }, m.deps);
    options.blockedHosts = false;
    await handleCloudMessage({ prompt: WITH_LIST }, m.deps);

    const reply = await handleCloudMessage(SETTINGS, m.deps);
    expect(isBlock(reply)).toBe(NOTHING_TO_PROPOSE_REASON);
  });
});

/** The entry, with the real dispatcher loop and one guard that records what it is given. */
async function runEntry(prompt: string, deps: CloudMessageDeps) {
  const seen: unknown[] = [];
  const printed: string[] = [];
  let reads = 0;
  const guard: GuardRegistration = {
    name: "records-its-input",
    event: EVENT,
    timeoutMs: 1000,
    denyCapable: false,
    effects: [advisoryEffect()],
    module: async () => ({
      run: (input: unknown) => {
        seen.push(input);
        return null;
      },
    }),
  };
  const input = { hook_event_name: EVENT, session_id: "s", cwd: "/x", prompt };
  await runUserPromptSubmit({
    env: deps.env,
    readInput: async () => {
      reads += 1;
      return input as unknown as ToolHookInput;
    },
    handle: (read) => handleCloudMessage(read as { prompt?: unknown }, deps),
    dispatch: (readInputFn) =>
      runDispatcher(EVENT, {
        hookFilename: "dispatch-userpromptsubmit.ts",
        registrations: [guard],
        readInputFn,
        resolveDispatchContextFn: () => ({}) as never,
        recordFireLogFn: () => {},
        recordGuardErrorFn: () => {},
        logCalibrationRecordFn: () => {},
      }),
    write: async (text) => void printed.push(text),
  });
  return { seen, printed, reads, input };
}

describe("the dispatcher's entry", () => {
  test("the third message with blocked hosts reaches Claude, and no guard runs", async () => {
    const m = machine({ blockedHosts: true });
    await handleCloudMessage({ prompt: KEY_MESSAGE }, m.deps);
    const { seen, printed } = await runEntry(writeSettingsMessage(), m.deps);

    expect(seen).toEqual([]);
    expect(printed).toHaveLength(1);
    const output = JSON.parse(printed[0] ?? "");
    expect(output.decision).toBeUndefined();
    expect(output.hookSpecificOutput.additionalContext).toContain(SIGN_IN);
  });

  test.each(kinds)("with %s in a cloud session no guard runs", async (_name, prompt) => {
    const { seen, printed, reads } = await runEntry(prompt, machine().deps);

    expect(reads).toBe(1);
    expect(seen).toEqual([]);
    expect(printed).toHaveLength(1);
    expect(JSON.parse(printed[0] ?? "").decision).toBe("block");
    expect(printed[0]).not.toContain(SECRET_PART);
  });

  test("an ordinary message in a cloud session goes to the guards as before", async () => {
    const { seen, printed, reads, input } = await runEntry("Run the tests.", machine().deps);

    expect(reads).toBe(1);
    expect(seen).toEqual([input]);
    expect(printed).toEqual([]);
  });

  test("when the handling itself throws, a marker message is still blocked", async () => {
    const printed: string[] = [];
    let dispatched = 0;
    const run = (prompt: string) =>
      runUserPromptSubmit({
        env: CLOUD,
        readInput: async () => ({ prompt }) as unknown as ToolHookInput,
        handle: async () => {
          throw new Error(`broke while holding ${KEY}`);
        },
        dispatch: async () => void (dispatched += 1),
        write: async (text) => void printed.push(text),
      });

    await run(KEY_MESSAGE);
    expect(dispatched).toBe(0);
    expect(JSON.parse(printed[0] ?? "").decision).toBe("block");
    expect(printed[0]).not.toContain(SECRET_PART);

    await run("Run the tests.");
    expect(dispatched).toBe(1);
    expect(printed).toHaveLength(1);
  });
});
