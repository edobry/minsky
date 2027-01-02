import { describe, expect, test } from "bun:test";

import { claudeSessionUrl } from "@minsky/domain/session/cloud/claude-session";
import { deviceSuffix } from "@minsky/domain/session/cloud/key-handover";
import type { ClaudeCommand } from "./claude-cloud";
import {
  createClaudeCloudProvider,
  findClaude,
  isMachineOnline,
  workerKeys,
} from "./claude-cloud-provider";
import { spawnClaude } from "./claude-process";
import type { ConnectDeps } from "./claude-tailnet-connect";

const SESSION = "session_01Hh2QNWtH5ZwwrBhULbpGxW";
const TAG = "tag:invented";
const NOW = Date.parse("2026-01-01T00:00:00Z");

function parts(options: { workerTag?: string; sessionName?: string } = { workerTag: TAG }) {
  const commands: ClaudeCommand[] = [];
  let secretReads = 0;
  let statusCalls = 0;
  const connection: ConnectDeps = {
    claude: {
      now: () => NOW,
      spawn: (command) => {
        commands.push(command);
        const text =
          command.stdin === null
            ? `View: ${claudeSessionUrl(SESSION)}?from=cli\r\n`
            : JSON.stringify({ ok: true, session_id: SESSION, url: claudeSessionUrl(SESSION) });
        return {
          output: (async function* () {
            yield new TextEncoder().encode(text);
          })(),
          exited: Promise.resolve(0),
        };
      },
    },
    keys: workerKeys(
      async () => {
        secretReads++;
        return "invented";
      },
      async () => new Response("", { status: 500 })
    ),
    tailscale: async ([command]) => {
      statusCalls++;
      const peer = {
        HostName: `claude-cloud-${deviceSuffix(SESSION)}`,
        Online: true,
        Tags: [TAG],
        TailscaleIPs: ["100.64.0.9"],
      };
      return {
        exitCode: 0,
        stdout:
          command === "status"
            ? JSON.stringify({ BackendState: "Running", Peer: { peer } })
            : "pong from it",
      };
    },
    now: () => NOW,
    sleep: async () => {},
    relayHosts: async () => [],
  };
  return {
    provider: createClaudeCloudProvider({ connection, ...options }),
    commands,
    secretReads: () => secretReads,
    statusCalls: () => statusCalls,
  };
}

const START = { launchId: "l1", directory: "/project", environmentId: null, brief: "hello" };
const SEND = { launchId: "l2", directory: "/project", conversationId: SESSION, brief: "go on" };

describe("createClaudeCloudProvider", () => {
  test("starts a named session in the account's default environment and tells its id", async () => {
    const { provider, commands, secretReads } = parts({ workerTag: TAG, sessionName: "A name" });
    const seen: unknown[] = [];

    const result = await provider.start(START, (event) => void seen.push(event));

    expect(result.outcome).toBe("created");
    expect(result.sessionId).toBe(SESSION);
    expect(seen).toEqual([{ launchId: "l1", conversationId: SESSION }]);
    expect(commands[0]?.args).toEqual(["--name", "A name", "--cloud", "hello"]);
    expect(secretReads()).toBe(0);
  });

  test("passes a non-null environmentId through --settings", async () => {
    const { provider, commands } = parts({ workerTag: TAG, sessionName: "A name" });

    const result = await provider.start({ ...START, environmentId: "env_01InventedEnv" }, () => {});

    expect(result.outcome).toBe("created");
    expect(commands[0]?.args).toEqual([
      "--settings",
      JSON.stringify({ remote: { defaultEnvironmentId: "env_01InventedEnv" } }),
      "--name",
      "A name",
      "--cloud",
      "hello",
    ]);
  });

  test("connects an offline machine and reads the credential only when making or deleting the key", async () => {
    const order: string[] = [];
    let sentKey = false;
    const machine = `claude-cloud-${deviceSuffix(SESSION)}`;
    const connection: ConnectDeps = {
      claude: {
        now: () => NOW,
        spawn: (command) => {
          order.push("send");
          sentKey = true;
          expect(command.stdin).toContain("tskey-auth-invented");
          return {
            output: (async function* () {
              yield new TextEncoder().encode(
                JSON.stringify({ ok: true, session_id: SESSION, url: claudeSessionUrl(SESSION) })
              );
            })(),
            exited: Promise.resolve(0),
          };
        },
      },
      keys: workerKeys(
        async () => {
          order.push("secret");
          return "tskey-client-invented";
        },
        async (url, init) => {
          const href = String(url);
          if (href.includes("/oauth/token")) {
            return new Response(JSON.stringify({ access_token: "tok" }), { status: 200 });
          }
          if (init?.method === "POST") {
            order.push("key-create");
            return new Response(
              JSON.stringify({
                id: "k1",
                key: "tskey-auth-invented",
                created: "2026-01-01T00:00:00Z",
                expires: "2026-01-01T00:15:00Z",
                capabilities: {
                  devices: {
                    create: {
                      reusable: false,
                      ephemeral: true,
                      preauthorized: true,
                      tags: [TAG],
                    },
                  },
                },
              }),
              { status: 200 }
            );
          }
          order.push("key-delete");
          return new Response("", { status: 200 });
        }
      ),
      tailscale: async ([command]) => {
        order.push(command ?? "");
        if (command === "status") {
          const peer = sentKey
            ? { HostName: machine, Online: true, Tags: [TAG], TailscaleIPs: ["100.64.0.9"] }
            : undefined;
          return {
            exitCode: 0,
            stdout: JSON.stringify({ BackendState: "Running", Peer: peer ? { peer } : {} }),
          };
        }
        return { exitCode: 0, stdout: "pong from 100.64.0.9" };
      },
      now: () => NOW,
      sleep: async () => {},
      relayHosts: async () => [],
    };
    const provider = createClaudeCloudProvider({ connection, workerTag: TAG });

    const result = await provider.connect({ conversationId: SESSION, directory: "/project" });

    expect(result).toMatchObject({ status: "connected", alreadyConnected: false });
    expect(order).toEqual([
      "status",
      "secret",
      "key-create",
      "send",
      "status",
      "ping",
      "secret",
      "key-delete",
    ]);
  });

  test("sends a message and returns the receipt", async () => {
    const { provider, commands, secretReads } = parts();

    const result = await provider.send(SEND);

    expect(result.outcome).toBe("accepted");
    expect(commands[0]?.stdin).toBe("go on");
    expect(secretReads()).toBe(0);
  });

  test("connects a machine that is online without reading the credential", async () => {
    const { provider, secretReads } = parts();

    const result = await provider.connect({ conversationId: SESSION, directory: "/project" });

    expect(result).toMatchObject({ status: "connected", alreadyConnected: true });
    expect(secretReads()).toBe(0);
  });

  test("refuses a conversation id of another form before anything runs", async () => {
    const { provider, commands, statusCalls } = parts();
    const conversationId = "cse_01Hh2QNWtH5ZwwrBhULbpGxW";

    const sent = await provider.send({ ...SEND, conversationId });
    const connected = await provider.connect({ conversationId, directory: "/project" });

    expect(sent).toMatchObject({ outcome: "not_submitted", issues: ["invalid_input"] });
    expect(connected).toMatchObject({ status: "failed", failedStep: "session" });
    expect(commands).toHaveLength(0);
    expect(statusCalls()).toBe(0);
  });

  test("without a label, connect fails at once and names the setting", async () => {
    const { provider, statusCalls } = parts({});

    const result = await provider.connect({ conversationId: SESSION, directory: "/project" });

    expect(result).toMatchObject({ status: "failed" });
    expect(result.status === "failed" && result.message).toContain("claudeCloud.workerTag");
    expect(statusCalls()).toBe(0);
  });
});

describe("findClaude", () => {
  test("takes the one on PATH, else the one under the home folder, else none", () => {
    const local = "/home/x/.local/bin/claude";

    expect(findClaude(() => "/usr/bin/claude", "/home/x")).toBe("/usr/bin/claude");
    expect(findClaude((name) => (name === local ? local : null), "/home/x")).toBe(local);
    expect(findClaude(() => null, "/home/x")).toBeUndefined();
  });
});

describe("isMachineOnline", () => {
  const machine = "claude-cloud-0a1b2c3d";
  const statusOf = (peers: Record<string, unknown>) =>
    JSON.stringify({ BackendState: "Running", Peer: peers });

  test("returns null when Tailscale gives no status, without pinging", async () => {
    const calls: Array<{ args: string[]; timeoutMs: number }> = [];
    const tailscale: ConnectDeps["tailscale"] = async (args, timeoutMs) => {
      calls.push({ args, timeoutMs });
      return { exitCode: 1, stdout: "" };
    };

    expect(await isMachineOnline(machine, TAG, tailscale)).toBeNull();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args).toEqual(["status", "--json"]);
  });

  test("returns false when a paused machine is listed online but does not answer ping", async () => {
    const calls: Array<{ args: string[]; timeoutMs: number }> = [];
    const tailscale: ConnectDeps["tailscale"] = async (args, timeoutMs) => {
      calls.push({ args, timeoutMs });
      if (args[0] === "status") {
        return {
          exitCode: 0,
          stdout: statusOf({
            a: { HostName: machine, Online: true, Tags: [TAG], TailscaleIPs: ["100.64.0.1"] },
          }),
        };
      }
      return { exitCode: 1, stdout: "timeout" };
    };

    expect(await isMachineOnline(machine, TAG, tailscale)).toBe(false);
    expect(calls[1]).toEqual({
      args: ["ping", "--until-direct=false", "--c", "3", "100.64.0.1"],
      timeoutMs: 20_000,
    });
  });

  test("returns true when any device with that name answers ping, even with exit code 1", async () => {
    const pinged: string[] = [];
    const tailscale: ConnectDeps["tailscale"] = async (args) => {
      if (args[0] === "status") {
        return {
          exitCode: 0,
          stdout: statusOf({
            stale: { HostName: machine, Online: true, Tags: [TAG], TailscaleIPs: ["100.64.0.1"] },
            live: { HostName: machine, Online: true, Tags: [TAG], TailscaleIPs: ["100.64.0.2"] },
          }),
        };
      }
      const address = args.at(-1) ?? "";
      pinged.push(address);
      return address === "100.64.0.2"
        ? { exitCode: 1, stdout: "pong from claude-cloud (100.64.0.2) via DERP" }
        : { exitCode: 1, stdout: "timed out" };
    };

    expect(await isMachineOnline(machine, TAG, tailscale)).toBe(true);
    expect(pinged).toEqual(["100.64.0.1", "100.64.0.2"]);
  });
});

describe("spawnClaude in a terminal", () => {
  test("ends its output stream when the program exits and when killed by its time limit", async () => {
    const quick = spawnClaude(
      {
        program: "claude",
        args: ["-e", 'console.log("ok")'],
        directory: import.meta.dir,
        terminal: true,
        stdin: null,
      },
      5_000,
      process.execPath
    );
    const chunks: Uint8Array[] = [];
    for await (const chunk of quick.output) chunks.push(chunk);
    expect(Buffer.concat(chunks).toString("utf8")).toContain("ok");
    expect(await quick.exited).toBe(0);

    const timedOut = spawnClaude(
      {
        program: "claude",
        args: ["-e", "setInterval(() => {}, 1000)"],
        directory: import.meta.dir,
        terminal: true,
        stdin: null,
      },
      150,
      process.execPath
    );
    for await (const _chunk of timedOut.output) {
      // drain until closed after timeout kill
    }
    expect(await timedOut.exited).toBeNull();
  });
});
