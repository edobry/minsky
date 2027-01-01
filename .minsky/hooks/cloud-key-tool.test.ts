import { describe, expect, test } from "bun:test";

import settings from "../../.claude/settings.json";
import {
  writeJoinMessage,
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
import { BROKE_OFF_REASON, DOWNLOAD_WAIT_LIMIT_MS, LOCK_WAIT_MS } from "./cloud-join-message";
import {
  CONNECTED_REASON,
  cloudKeyTool,
  type CloudKeyDeps,
  LOCAL_CHAT_REASON,
  NOT_CONNECTED_SENTENCE,
} from "./cloud-key-tool";

const PRE = "PreToolUse";
const POST = "PostToolUse";
const KEY_TOOL = "mcp__claude_ai_Minsky__session_tailnet_key";
const SECRET_PART = "InventedForThisTestOnly";
const KEY = `tskey-auth-kMadeUp-${SECRET_PART}`;
const SUFFIX = "ab12cd34";
const MESSAGE = writeJoinMessage({ key: KEY, suffix: SUFFIX }, "tool-answer");
const MACHINE_ID = "cse_01ABCdefGHIjklMNOpqr";
const CLOUD = { CLAUDE_CODE_REMOTE: "true", CLAUDE_CODE_REMOTE_SESSION_ID: MACHINE_ID };
const LOCK = "/state/join.lock";
const PROPOSE = "Propose the change now";
const FIXED = ["controlplane.tailscale.com", "pkgs.tailscale.com"];
const HOOK = new URL("cloud-key-tool.ts", import.meta.url).pathname;

const blocks = (...texts: string[]) => texts.map((text) => ({ type: "text", text }));
const ok = (stdout = ""): CommandResult => ({ exitCode: 0, stdout, stderr: "", timedOut: false });

interface MachineOptions {
  env?: Record<string, string | undefined>;
  connected?: boolean;
  installed?: boolean;
  /** Each command takes all the time it is given, and the daemon answers at the last moment. */
  slow?: boolean;
  throws?: "connected" | "load" | "join";
  /** Another join holds the lock and lets go after this long. */
  heldMs?: number;
  /** The proxy refuses every host that it is asked about. */
  blockedHosts?: boolean;
  /** The program that keeps the key never comes up. */
  holdSilent?: boolean;
}

/** A cloud machine in memory, joined by the real `joinTailnet`. */
function machine(options: MachineOptions = {}) {
  const files = new Map<string, string>();
  const written: string[] = [];
  const commands: string[][] = [];
  const childEnvironments: unknown[] = [];
  const joins: { key: unknown; suffix: string; options: unknown }[] = [];
  let running = options.connected ?? false;
  let daemonStarted: number | null = null;
  let clock = 0;
  if (options.installed) {
    files.set("/state/bin/tailscale", "verified");
    files.set("/state/bin/tailscaled", "verified");
  }
  if (options.heldMs !== undefined) files.set(LOCK, "0");
  const env = { ...(options.env ?? CLOUD) };
  const holds: string[] = [];

  const base: TailnetDeps = {
    env: {},
    arch: "x64",
    stateDir: "/state",
    hostSuffix: "00000000",
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
      if (options.heldMs !== undefined && clock >= options.heldMs) files.delete(LOCK);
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
        const silent = options.slow && clock < (daemonStarted ?? Infinity) + 15_000;
        if (!running && (daemonStarted === null || silent)) return { ...ok(), exitCode: 1 };
        return ok(JSON.stringify({ BackendState: running ? "Running" : "NeedsLogin" }));
      }
      if (line.includes(" up ")) running = true;
      if (command[0] === "tar") {
        files.set(`${command[command.indexOf("-C") + 1]}/tailscaled`, "verified");
      }
      return ok();
    },
    startDaemon: (command, childEnv) => {
      commands.push(command);
      childEnvironments.push(childEnv);
      daemonStarted = clock;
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
      remove: (path) => void files.delete(path),
      rename: (from, to) => {
        for (const [path, text] of [...files]) {
          if (path !== from && !path.startsWith(`${from}/`)) continue;
          files.delete(path);
          files.set(to + path.slice(from.length), text);
        }
      },
      sha256: () => TAILSCALE_SHA256.amd64,
    },
  };

  const deps: CloudKeyDeps = {
    env,
    isConnected: async () => {
      if (options.throws === "connected") throw new Error(KEY);
      return running;
    },
    tailnet: async () => {
      if (options.throws === "load") throw new Error(KEY);
      return {
        deps: base,
        join: async (tailnet, joinOptions) => {
          joins.push({
            key: tailnet?.env["TS_AUTHKEY"],
            suffix: tailnet?.hostSuffix ?? "",
            options: joinOptions,
          });
          if (options.throws === "join") throw new Error(`failed with ${KEY}`);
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
  return { deps, files, written, commands, childEnvironments, joins, holds, elapsed: () => clock };
}

const call = (event: string, more: Record<string, unknown> = {}) => ({
  hook_event_name: event,
  tool_name: KEY_TOOL,
  tool_input: { cloudSession: "session_somethingElse" },
  mcp_server: { name: "Minsky", source: "dynamic" },
  ...more,
});

const answered = (response: unknown, more: Record<string, unknown> = {}) =>
  call(POST, { tool_response: response, ...more });

async function replacement(input: object, deps: CloudKeyDeps) {
  const output = (await cloudKeyTool(input, deps))?.hookSpecificOutput;
  expect(output?.hookEventName).toBe(POST);
  return output?.updatedToolOutput as { type: string; text: string }[];
}

const UNTRUSTED = [
  { name: "Minsky", source: "project" },
  { name: "Minsky", source: "plugin" },
  { name: "Minsky" },
  undefined,
];

describe("before the call", () => {
  const refusal = (reason: string) => ({
    hookEventName: PRE,
    permissionDecision: "deny",
    permissionDecisionReason: reason,
  });

  test("the Codex copy cannot inherit a Claude cloud machine's permission", async () => {
    const local = machine();
    const input = call(PRE, { tool_name: "mcp__minsky__session_tailnet_key" });
    const codex = await cloudKeyTool(input, local.deps, "/work/.codex/hooks");
    expect(codex?.hookSpecificOutput).toEqual(refusal(LOCAL_CHAT_REASON) as never);
    expect(local.commands).toEqual([]);
    const claude = await cloudKeyTool(input, machine().deps, "/work/.codex/repo/.claude/hooks");
    expect(claude?.hookSpecificOutput?.permissionDecision).toBe("allow");
  });

  test.each([{ name: "Minsky", source: "dynamic" }, ...UNTRUSTED])(
    "outside a cloud session the call is refused, from the server %p too",
    async (mcp_server) => {
      for (const env of [{}, { CLAUDE_CODE_REMOTE: "false" }]) {
        const output = await cloudKeyTool(call(PRE, { mcp_server }), machine({ env }).deps);
        expect(output?.hookSpecificOutput).toEqual(refusal(LOCAL_CHAT_REASON) as never);
      }
    }
  );

  test.each([{ name: "Minsky", source: "claudeai" }, ...UNTRUSTED])(
    "on a connected machine the call is refused, from the server %p too",
    async (mcp_server) => {
      const m = machine({ connected: true });
      const output = await cloudKeyTool(call(PRE, { mcp_server }), m.deps);
      expect(output?.hookSpecificOutput).toEqual(refusal(CONNECTED_REASON) as never);
    }
  );

  test.each(["dynamic", "claudeai"])(
    "from a %s server it is allowed, with the machine's own id",
    async (source) => {
      const input = call(PRE, { mcp_server: { source }, tool_input: { cloudSession: "x" } });
      const output = await cloudKeyTool(input, machine().deps);
      expect(output?.hookSpecificOutput).toMatchObject({
        permissionDecision: "allow",
        updatedInput: { cloudSession: MACHINE_ID },
      });
    }
  );

  test.each(UNTRUSTED)("from the server %p nothing is said", async (mcp_server) => {
    expect(await cloudKeyTool(call(PRE, { mcp_server }), machine().deps)).toBeNull();
  });

  test("a check that breaks off does not stop the call", async () => {
    const output = await cloudKeyTool(call(PRE), machine({ throws: "connected" }).deps);
    expect(output?.hookSpecificOutput?.permissionDecision).toBe("allow");
  });

  test("another tool is none of its business", async () => {
    for (const event of [PRE, POST]) {
      for (const env of [{}, CLOUD]) {
        const input = call(event, { tool_name: "mcp__claude_ai_Minsky__debug_echo" });
        expect(await cloudKeyTool(input, machine({ env }).deps)).toBeNull();
      }
    }
  });
});

describe("after the call", () => {
  test.each([
    ["a list of blocks", blocks(MESSAGE)],
    ["a string", MESSAGE],
    ["an object with a list", { content: blocks(MESSAGE) }],
    ["an object with a string", { content: MESSAGE }],
  ])("an answer that is %s joins the machine and is replaced", async (_name, response) => {
    const m = machine();
    const [block, ...rest] = await replacement(answered(response), m.deps);

    expect(block?.text).toStartWith("This machine is on the private Tailnet.");
    expect(rest).toEqual([]);
    expect(m.joins).toEqual([
      {
        key: KEY,
        suffix: SUFFIX,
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
    const outside = JSON.stringify([block, m.commands, m.childEnvironments]);
    expect(outside).not.toContain(SECRET_PART);
    expect([...m.files.values()].join()).not.toContain(SECRET_PART);
  });

  test("blocks after the first stay as they are", async () => {
    const [, notice] = await replacement(answered(blocks(MESSAGE, "A notice.")), machine().deps);
    expect(notice).toEqual({ type: "text", text: "A notice." });
  });

  test("of the blocks after the first, only a harmless text block stays", async () => {
    const answer = [
      ...blocks(MESSAGE, `The key again: ${KEY}`),
      { type: "resource", resource: { text: KEY } },
      ...blocks(MESSAGE, `Read ${writeStartMessage()}`),
      { type: "text", text: "A notice.", _meta: { copy: KEY } },
    ];
    const replaced = await replacement(answered(answer), machine().deps);

    expect(replaced.slice(1)).toEqual(blocks("A notice."));
    expect(JSON.stringify(replaced)).not.toContain(SECRET_PART);
  });

  test("outside a cloud session it prints nothing", async () => {
    expect(await cloudKeyTool(answered(blocks(MESSAGE)), machine({ env: {} }).deps)).toBeNull();
  });

  test.each([
    ["ordinary text", blocks(`Something with ${KEY}`)],
    ["a message with more text", blocks(`${MESSAGE}\nAnd ${KEY}`)],
    ["the key in a later block", blocks("A notice.", MESSAGE)],
    ["a start message", blocks(writeStartMessage(), KEY)],
    ["no blocks", []],
    ["a block of another type", [{ type: "image", data: KEY }]],
    ["an object without content", { text: MESSAGE }],
    ["a number", 7],
    ["nothing", undefined],
  ])("an answer that is %s is replaced whole and joins nothing", async (_name, response) => {
    const m = machine();
    expect(await replacement(answered(response), m.deps)).toEqual(blocks(NOT_CONNECTED_SENTENCE));
    expect(m.joins).toEqual([]);
  });

  test.each(UNTRUSTED)("an answer from the server %p never joins", async (mcp_server) => {
    const m = machine();
    const input = answered(blocks(MESSAGE, KEY), { mcp_server });

    expect(await replacement(input, m.deps)).toEqual(blocks(NOT_CONNECTED_SENTENCE));
    expect(m.joins).toEqual([]);
  });

  test.each(["load", "join"] as const)(
    "a step that throws at %s ends in the fixed sentence",
    async (throws) => {
      const answer = await replacement(answered(blocks(MESSAGE, KEY)), machine({ throws }).deps);
      expect(answer).toEqual(blocks(BROKE_OFF_REASON));
    }
  );

  // The entry has 245 seconds; a hook that runs out of them is dropped, and the model then
  // gets the key. Each other join lets go just before this one would stop waiting.
  test.each([
    ["a short wait and a cold join", {}, DOWNLOAD_WAIT_LIMIT_MS - 500, 200],
    ["a long wait and a join without download", { installed: true }, LOCK_WAIT_MS - 500, 200],
  ])("%s fits the time limit", async (_name, options, heldMs, atLeast) => {
    const m = machine({ ...options, slow: true, heldMs });
    const [block] = await replacement(answered(blocks(MESSAGE)), m.deps);

    expect(block?.text).toStartWith("This machine is on the private Tailnet.");
    expect(m.elapsed() / 1000).toBeGreaterThan(atLeast);
    expect(m.elapsed() / 1000).toBeLessThan(235);
  });
});

/** The hook as Claude Code runs it, for the courses that touch no network. */
async function run(stdin: string, env: Record<string, string>) {
  const child = Bun.spawn([process.execPath, HOOK], {
    env,
    stdin: new TextEncoder().encode(stdin),
    stdout: "pipe",
    stderr: "pipe",
    timeout: 10_000,
  });
  const [out, err] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { out, err };
}

describe("the program", () => {
  const sentence = (out: string) => JSON.parse(out).hookSpecificOutput.updatedToolOutput[0].text;

  test("an answer that is no join message leaves no part of it", async () => {
    const { out, err } = await run(JSON.stringify(answered(blocks(`no message ${KEY}`))), CLOUD);
    expect(sentence(out)).toBe(NOT_CONNECTED_SENTENCE);
    expect(`${out}${err}`).not.toContain(SECRET_PART);
  });

  test("a payload that cannot be read is replaced in a cloud session only", async () => {
    const broken = `{"tool_response": "${KEY}`;
    const cloud = await run(broken, CLOUD);

    expect(sentence(cloud.out)).toBe(BROKE_OFF_REASON);
    expect(`${cloud.out}${cloud.err}`).not.toContain(SECRET_PART);
    expect(await run(broken, {})).toEqual({ out: "", err: "" });
  });

  test("outside a cloud session the call is refused", async () => {
    const { out } = await run(JSON.stringify(call(PRE)), {});
    expect(JSON.parse(out).hookSpecificOutput.permissionDecision).toBe("deny");
  });
});

describe("the settings entries", () => {
  test.each([
    [PRE, 15],
    [POST, 245],
  ] as const)("%s runs the hook for this tool only, with its time limit", (event, seconds) => {
    const entries = settings.hooks[event].filter((entry) =>
      entry.hooks.some((hook) => hook.command.endsWith("/cloud-key-tool.ts"))
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]?.hooks[0]?.timeout).toBe(seconds);

    const matcher = new RegExp(entries[0]?.matcher ?? "");
    const uuid = "mcp__446a1d19-081a-48fd-8fd8-f4c89a5a1c9d__session_tailnet_key";
    for (const name of [KEY_TOOL, uuid, "mcp__minsky__session_tailnet_key"]) {
      expect(matcher.test(name)).toBe(true);
    }
    for (const name of ["Bash", "mcp__minsky__debug_echo", "session_tailnet_key"]) {
      expect(matcher.test(name)).toBe(false);
    }
  });
});

describe("an environment that blocks a host", () => {
  test("the program keeps the key, and the text for the card takes the answer's place", async () => {
    const m = machine({ blockedHosts: true });
    const [first] = await replacement(answered(blocks(MESSAGE)), m.deps);

    expect(first?.text).toContain(PROPOSE);
    expect(first?.text).toContain("controlplane.tailscale.com");
    expect(first?.text).not.toContain("tskey");
    expect(m.holds).toHaveLength(1);
    expect(JSON.parse(m.holds[0] ?? "").key).toBe(KEY);
    // Changed expectation: before, the key was in no file. Now the request file holds it,
    // so that a program that the sleeping machine lost can be started again.
    const withKey = [...m.files].filter(([, text]) => text.includes(SECRET_PART));
    expect(withKey.map(([path]) => path)).toEqual(["/state/wait-request.json"]);
  });

  test("a second time the answer is one sentence, and nothing is proposed", async () => {
    const m = machine({ blockedHosts: true });
    await replacement(answered(blocks(MESSAGE)), m.deps);
    const [second] = await replacement(answered(blocks(MESSAGE)), m.deps);

    expect(second?.text).toContain("still blocks controlplane.tailscale.com");
    expect(second?.text).toContain("do not propose it again");
    expect(second?.text).not.toContain(PROPOSE);
  });

  test("a program that never comes up costs 5 seconds, inside the hook's time limit", async () => {
    const m = machine({ blockedHosts: true, holdSilent: true, slow: true, heldMs: 109_500 });
    const [first] = await replacement(answered(blocks(MESSAGE)), m.deps);

    expect(first?.text).toContain(PROPOSE);
    expect(m.elapsed()).toBeGreaterThanOrEqual(109_500 + HOLD_START_LIMIT_MS);
    expect(m.elapsed() / 1000).toBeLessThan(235);
  });
});
