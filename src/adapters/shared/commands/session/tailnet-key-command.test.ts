/**
 * mt#7061: the one-time Tailnet key for a Claude cloud machine that calls the Mac itself.
 * Every key here is invented.
 */
import { describe, expect, test } from "bun:test";
import { deviceSuffix } from "@minsky/domain/session/cloud/key-handover";
import { readCloudMessage } from "@minsky/domain/session/cloud/join-message";
import { createSessionTailnetKeyCommand, type TailnetKeyEnvironment } from "./tailnet-key-command";

const TAG = "tag:cloud-worker";
const KEY = "tskey-auth-INVENTED-abc123";
const ID = "session_01ABCdefGHIjklMNOpqr";
const HOUR = 3_600_000;
const NOT_A_SESSION = "This is no id of a Claude cloud session. No key was made.";
const NOT_HERE = "This tool is only for a Claude cloud machine that calls Minsky's server.";
const NOT_CREATED = "The key could not be created.";

interface Options {
  config?: () => unknown;
  /** The status of the request that creates the key, or "lost" for no reply. */
  create?: number | "lost";
  /** How long the request that creates the key takes. */
  createMs?: number;
  relays?: string[];
}

function world(options: Options = {}) {
  const made: unknown[] = [];
  let time = 1_000_000;
  let reads = 0;
  const environment: TailnetKeyEnvironment = {
    loadConfig: async () => {
      reads += 1;
      const config = options.config?.() ?? {
        claudeCloud: { workerTag: TAG },
        tailscale: { oauthClientSecret: "tskey-client-INVENTED" },
      };
      return config as Awaited<ReturnType<TailnetKeyEnvironment["loadConfig"]>>;
    },
    fetch: async (url, init) => {
      if (url.endsWith("/oauth/token")) return Response.json({ access_token: "invented-token" });
      made.push(JSON.parse(String(init.body)) as unknown);
      time += options.createMs ?? 0;
      if (options.create === "lost") throw new Error(`lost ${KEY}`);
      if (options.create !== undefined) return new Response("{}", { status: options.create });
      return Response.json({
        id: `k${made.length}`,
        key: KEY,
        created: "2026-01-01T00:00:00Z",
        expires: "2026-01-01T00:15:00Z",
        capabilities: {
          devices: { create: { ephemeral: true, preauthorized: true, tags: [TAG] } },
        },
      });
    },
    now: () => time,
    relayHosts: async () => options.relays ?? [],
  };
  const command = createSessionTailnetKeyCommand(environment);
  return {
    command,
    made,
    reads: () => reads,
    later: (ms: number) => {
      time += ms;
    },
    call: (cloudSession: unknown = ID, context: { interface?: string } = { interface: "mcp" }) =>
      command.execute({ cloudSession: cloudSession as string }, context) as Promise<unknown>,
  };
}

/** The text of the error a call ends in. */
async function refusal(call: Promise<unknown>): Promise<string> {
  try {
    await call;
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error("The call was not refused");
}

describe("session.tailnet_key", () => {
  test("answers with the join message for the device name of the id", async () => {
    const { call, made } = world();
    const answer = await call();

    expect(typeof answer).toBe("string");
    expect(readCloudMessage(answer as string)).toEqual({
      kind: "join",
      key: KEY,
      suffix: deviceSuffix(ID),
    });
    expect(answer).toContain("go on with what you were asked");
    expect(answer).toContain('"expires":"2026-01-01T00:15:00.000Z"');
    expect(answer).not.toContain("end your turn");
    expect(made).toHaveLength(1);
    expect(JSON.stringify(made[0])).toContain(TAG);
  });

  test("the message carries the relays and the Cockpit's address", async () => {
    const address = "https://cockpit.example.invalid";
    const { call } = world({
      relays: ["derp1f.tailscale.com"],
      config: () => ({
        claudeCloud: { workerTag: TAG },
        tailscale: { oauthClientSecret: "tskey-client-INVENTED" },
        mcp: { entityLinks: { cockpitUrl: address } },
      }),
    });

    expect(readCloudMessage((await call()) as string)).toMatchObject({
      relays: ["derp1f.tailscale.com"],
      cockpitUrl: address,
    });
  });

  test("takes the id as the machine knows it", async () => {
    const answer = await world().call(ID.replace("session_", "cse_"));

    expect(readCloudMessage(answer as string)).toMatchObject({ suffix: deviceSuffix(ID) });
  });

  test("reads the configuration at every call", async () => {
    const { call, reads } = world();
    await call();
    await call();

    expect(reads()).toBe(2);
  });

  test("says what it is for, and nothing about the client decides", () => {
    const { command } = world();

    expect(command.id).toBe("session.tailnet_key");
    // mt#7137: before, true, and a server that waited for its restart refused the call.
    expect(command.mutating).toBeUndefined();
    expect(command.description).toBe(
      "For a Claude cloud machine, when a hook there asks for this tool: a single-use key for " +
        "the private network, which a hook on that machine takes out of the answer. Do not call " +
        "it anywhere else."
    );
  });

  test.each([undefined, "", "abc", "cse_short", `${ID}/..`, `x${ID}`, `${ID}\n`, 7])(
    "refuses the id %p without making a key",
    async (id) => {
      const { call, made } = world();

      expect(await refusal(call(id === undefined ? null : id))).toBe(NOT_A_SESSION);
      expect(made).toHaveLength(0);
    }
  );

  test.each(["cli", undefined])("refuses the interface %p", async (from) => {
    const { call, made } = world();

    expect(await refusal(call(ID, { interface: from }))).toBe(NOT_HERE);
    expect(made).toHaveLength(0);
  });

  test("says what is missing", async () => {
    const noTag = world({ config: () => ({ tailscale: { oauthClientSecret: "x" } }) });
    const noSecret = world({ config: () => ({ claudeCloud: { workerTag: TAG } }) });

    expect(await refusal(noTag.call())).toBe(
      "No worker tag is set (claudeCloud.workerTag). No key was made."
    );
    expect(await refusal(noSecret.call())).toContain("No Tailscale credential is stored");
    expect([...noTag.made, ...noSecret.made]).toHaveLength(0);
  });

  test("passes no other error's text on", async () => {
    const { call } = world({
      config: () => {
        throw new Error(`bad value ${KEY}`);
      },
    });

    expect(await refusal(call())).toBe(NOT_CREATED);
  });

  test("makes at most 6 keys for one session within an hour", async () => {
    const { call, made, later } = world();
    for (let n = 0; n < 6; n += 1) await call();

    expect(await refusal(call())).toBe(
      "This session got 6 keys within the last hour, which is the most. No key was made."
    );
    expect(made).toHaveLength(6);

    later(HOUR);
    await call();
    expect(made).toHaveLength(7);
  });

  test("makes at most 30 keys in all within an hour", async () => {
    const { call, made } = world();
    const ids = [1, 2, 3, 4, 5, 6].map((n) => `session_0000000000000${n}`);
    for (const id of ids.slice(0, 5)) for (let n = 0; n < 6; n += 1) await call(id);

    expect(await refusal(call(ids[5]))).toBe(
      "30 keys were made within the last hour, which is the most. No key was made."
    );
    expect(made).toHaveLength(30);
  });

  test.each([
    ["made", {}],
    ["may exist", { create: "lost" as const }],
  ])("counts the hour from the end of a call in which a key was %s", async (_name, options) => {
    const { call, made, later } = world({ ...options, createMs: 5_000 });
    for (let n = 0; n < 6; n += 1) await call().catch(() => {});

    // An hour after the first call started, and not yet an hour after it ended.
    later(HOUR - 30_000);
    expect(await refusal(call())).toContain("This session got 6 keys");
    expect(made).toHaveLength(6);

    later(5_000);
    await call().catch(() => {});
    expect(made).toHaveLength(7);
  });

  test("counts the hour of the 30 from the end of each call", async () => {
    const { call, made, later } = world({ createMs: 5_000 });
    const ids = [1, 2, 3, 4, 5, 6].map((n) => `session_0000000000000${n}`);
    for (const id of ids.slice(0, 5)) for (let n = 0; n < 6; n += 1) await call(id);

    later(HOUR - 150_000);
    expect(await refusal(call(ids[5]))).toContain("30 keys were made");
    expect(made).toHaveLength(30);

    later(5_000);
    await call(ids[5]);
    expect(made).toHaveLength(31);
  });

  test("takes the place before the key is made, so calls at once stay under it", async () => {
    const { call, made } = world();
    const results = await Promise.allSettled(Array.from({ length: 9 }, () => call()));

    expect(results.filter(({ status }) => status === "fulfilled")).toHaveLength(6);
    expect(made).toHaveLength(6);
  });

  test("gives the place back when surely no key was made", async () => {
    const { call, made } = world({ create: 400 });
    for (let n = 0; n < 8; n += 1) {
      expect(await refusal(call())).toContain("Tailscale created no key");
    }

    expect(made).toHaveLength(8);
  });

  test("keeps the place when a key may exist", async () => {
    const { call, made } = world({ create: "lost" });
    for (let n = 0; n < 6; n += 1) {
      const text = await refusal(call());
      expect(text).toContain("It is not known whether Tailscale created a key");
      expect(text).not.toContain(KEY);
    }

    expect(await refusal(call())).toContain("which is the most");
    expect(made).toHaveLength(6);
  });
});
