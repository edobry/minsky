import { describe, expect, test } from "bun:test";
import {
  grokWhoamiInvocation,
  readOwnedGrok,
  type GrokOwnedIo,
  type GrokOwnedProcess,
} from "./grok-owned-read";

function io(proc: GrokOwnedProcess, alive: boolean | null = false): GrokOwnedIo {
  return {
    spawn: () => proc,
    groupAlive: () => alive,
    now: () => 1_000,
    wait: async () => {},
  };
}

function processOf(stdout: string, exit: Promise<number | null>, pid = 42): GrokOwnedProcess {
  return {
    pid,
    stdout: (async function* () {
      yield new TextEncoder().encode(stdout);
    })(),
    kill() {},
    exited: exit,
  };
}

describe("owned Grok reader", () => {
  test("whoami uses the same restricted binary and env as usage", () => {
    const env = {
      HOME: "/Users/test",
      PATH: "/usr/bin",
      XAI_API_KEY: "private-marker",
    };
    const call = grokWhoamiInvocation(env, () => "/Users/test/.local/bin/grok");
    expect(call?.argv).toEqual(["/Users/test/.local/bin/grok", "whoami", "--format", "json"]);
    expect(JSON.stringify(call)).not.toContain("private-marker");
  });

  test("waits for process exit and a gone helper before returning stdout", async () => {
    const result = await readOwnedGrok(
      { argv: ["grok", "usage", "--json"], env: { HOME: "/tmp" } },
      1_000,
      io(processOf('{"status":"ok"}', Promise.resolve(0)), false)
    );
    expect(result).toEqual({
      stdout: '{"status":"ok"}',
      clientExited: true,
      helperAlive: false,
      interrupted: false,
    });
  });

  test("a surviving helper after client return is reported as still alive", async () => {
    const result = await readOwnedGrok(
      { argv: ["grok", "usage", "--json"], env: { HOME: "/tmp" } },
      1_000,
      io(processOf("{}", Promise.resolve(0)), true),
      0
    );
    expect(result.helperAlive).toBe(true);
    expect(result.clientExited).toBe(true);
  });
});
