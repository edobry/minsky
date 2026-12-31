import { describe, expect, test } from "bun:test";

import { claudeSessionUrl } from "@minsky/domain/session/cloud/claude-session";
import { deviceSuffix } from "@minsky/domain/session/cloud/key-handover";
import type { ClaudeCommand } from "./claude-cloud";
import { createClaudeCloudProvider, findClaude, workerKeys } from "./claude-cloud-provider";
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
