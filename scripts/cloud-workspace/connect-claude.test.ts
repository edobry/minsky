import { describe, expect, test } from "bun:test";

import { claudeSessionUrl } from "../../packages/domain/src/session/cloud/claude-session";
import { writeStartMessage } from "../../packages/domain/src/session/cloud/join-message";
import { WorkerKeyError } from "../../packages/domain/src/tailscale/worker-keys";
import type { ClaudeCommand } from "../../src/adapters/shared/commands/session/claude-cloud";
import {
  type ConnectDeps,
  deviceSuffix,
} from "../../src/adapters/shared/commands/session/claude-tailnet-connect";
import { type ConnectClaudeDeps, runConnectClaude } from "./connect-claude";

const SECRET_PART = "InventedForThisTestOnly";
const SECRET = `tskey-auth-kMadeUp-${SECRET_PART}`;
const SESSION = "session_01Hh2QNWtH5ZwwrBhULbpGxW";
const TAG = ["--tag", "tag:invented"];
const START = ["start", ...TAG, "--environment", "env_015Nq", "--directory", "/project"];
const RESUME = ["resume", ...TAG, "--session", SESSION, "--directory", "/project"];
const NOW = Date.parse("2026-01-01T00:00:00Z");

/** A Mac. Its machine is already connected, unless `joinsByMessage` says that a key is needed. */
function mac(
  options: {
    removeKey?: () => Promise<void>;
    startOutput?: string;
    joinsByMessage?: boolean;
  } = {}
) {
  const events: string[] = [];
  const claudeCommands: ClaudeCommand[] = [];
  const out: string[] = [];
  const keys: ConnectDeps["keys"] = {
    create: async (tag) => {
      events.push(`create ${tag}`);
      return { id: "kMadeUp", authKey: SECRET, expiresAt: "2026-01-01T00:15:00.000Z" };
    },
    remove: async ({ id }) => {
      events.push(`remove ${id}`);
      await options.removeKey?.();
    },
  };
  const peer = {
    HostName: `claude-cloud-${deviceSuffix(SESSION)}`,
    Online: true,
    Tags: ["tag:invented"],
    TailscaleIPs: ["100.64.0.9"],
  };
  let online = !options.joinsByMessage;
  const deps: ConnectClaudeDeps = {
    keys: async () => {
      events.push("credential");
      return keys;
    },
    connection: () => {
      events.push("connection");
      return {
        keys,
        claude: {
          now: () => NOW,
          spawn: (command) => {
            claudeCommands.push(command);
            const started = `View: ${claudeSessionUrl(SESSION)}?from=cli\r\n`;
            let text = options.startOutput ?? started;
            if (command.stdin !== null) {
              online = true;
              text = JSON.stringify({
                ok: true,
                session_id: SESSION,
                url: claudeSessionUrl(SESSION),
              });
            }
            return {
              output: (async function* () {
                yield new TextEncoder().encode(text);
              })(),
              exited: Promise.resolve(0),
            };
          },
        },
        tailscale: async ([command]) => ({
          exitCode: 0,
          stdout:
            command === "status"
              ? JSON.stringify({ BackendState: "Running", Peer: online ? { peer } : {} })
              : "pong from it",
        }),
        now: () => NOW,
        sleep: async () => {},
        relayHosts: async () => [],
      };
    },
    now: () => NOW,
    print: (line) => void out.push(line),
    printError: (line) => void out.push(line),
  };
  return { events, claudeCommands, out, run: (args: string[]) => runConnectClaude(args, deps) };
}

describe("connect-claude", () => {
  test("without --execute it reads no credential and calls nobody", async () => {
    for (const args of [START, RESUME, ["key-check", ...TAG]]) {
      const m = mac();
      expect(await m.run(args)).toBe(0);
      expect(m.events).toEqual([]);
      expect(m.claudeCommands).toEqual([]);
      expect(m.out.join("\n")).not.toContain("GitHub");
    }
  });

  test("wrong arguments are refused and not repeated", async () => {
    for (const args of [
      [],
      ["start", ...TAG],
      ["resume", ...TAG],
      ["key-check"],
      ["key-check", "--tag", SECRET],
      ["key-check", ...TAG, SECRET],
      ["key-check", ...TAG, `--${SECRET}`],
      ["start", ...TAG, "--environment", "ccpool_1"],
      [...RESUME, "--environment", "env_015Nq"],
    ]) {
      const m = mac();
      expect(await m.run([...args, "--execute"])).toBe(1);
      expect(m.events).toEqual([]);
      expect(m.out.join("\n")).not.toContain(SECRET_PART);
    }
  });

  test("key-check tells id, lifetime, flags and tag, and deletes the key", async () => {
    const m = mac();
    expect(await m.run(["key-check", ...TAG, "--execute"])).toBe(0);
    expect(m.events).toEqual(["credential", "create tag:invented", "remove kMadeUp"]);
    const text = m.out.join("\n");
    for (const fact of ["kMadeUp", "900 seconds", "single use", "ephemeral", "tag:invented"]) {
      expect(text).toContain(fact);
    }
    expect(text).not.toContain(SECRET_PART);
  });

  test("a key that key-check cannot delete ends with an error that names it", async () => {
    const known = mac({
      removeKey: async () => {
        throw new WorkerKeyError("delete", "Key kMadeUp could not be deleted");
      },
    });
    expect(await known.run(["key-check", ...TAG, "--execute"])).toBe(1);
    expect(known.out.at(-1)).toContain("kMadeUp");

    const unknown = mac({
      removeKey: async () => {
        throw new Error(`failed with ${SECRET}`);
      },
    });
    expect(await unknown.run(["key-check", ...TAG, "--execute"])).toBe(1);
    expect(unknown.out.join("\n")).toContain("kMadeUp");
    expect(unknown.out.join("\n")).not.toContain(SECRET_PART);
  });

  test("a start sends the start message under a name, connects and prints the link", async () => {
    const m = mac({ joinsByMessage: true });
    expect(await m.run([...START, "--execute"])).toBe(0);
    expect(m.events).toEqual(["credential", "connection", "create tag:invented", "remove kMadeUp"]);
    const [start, key] = m.claudeCommands;
    expect(m.claudeCommands).toHaveLength(2);
    expect(start?.args.join(" ")).toContain("env_015Nq");
    expect(start?.args.slice(-4)).toEqual([
      "--name",
      "Minsky cloud workspace",
      "--cloud",
      writeStartMessage(),
    ]);
    expect(key?.stdin).toContain(SECRET);
    expect(m.out).toContain(`Session: ${SESSION}`);
    expect(m.out.join("\n")).toContain(claudeSessionUrl(SESSION));
    expect(m.out.at(-1)).toContain("is connected (100.64.0.9)");
    expect(JSON.stringify([start?.args, key?.args, m.out])).not.toContain(SECRET_PART);
  });

  test("a start that is not confirmed is not connected and not repeated", async () => {
    const m = mac({ startOutput: "something else" });
    expect(await m.run([...START, "--execute"])).toBe(1);
    expect(m.claudeCommands).toHaveLength(1);
    expect(m.out.at(-1)).toContain("not confirmed");
  });

  test("a resume starts nothing", async () => {
    const m = mac();
    expect(await m.run([...RESUME, "--execute"])).toBe(0);
    expect(m.claudeCommands).toEqual([]);
    expect(m.out.at(-1)).toContain("was already connected");
  });
});
