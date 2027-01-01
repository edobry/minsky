import { describe, expect, test } from "bun:test";

import {
  RELAY_CALL_LIMIT_MS,
  regionRelayHosts,
  type TailscaleAnswer,
  TAILSCALE_PROGRAMS,
} from "./relays";

const answer = (body: unknown): TailscaleAnswer => ({
  exitCode: 0,
  stdout: typeof body === "string" ? body : JSON.stringify(body),
  timedOut: false,
});
const missing: TailscaleAnswer = { exitCode: 127, stdout: "", timedOut: false };
const silent: TailscaleAnswer = { exitCode: 1, stdout: "", timedOut: true };

const node = (HostName: string, more: object = {}) => ({ HostName, ...more });
const MAP = {
  Regions: {
    "1": {
      RegionCode: "nyc",
      Nodes: [
        node("derp1f.tailscale.com"),
        node("derp1g.tailscale.com"),
        node("stun1.tailscale.com", { STUNOnly: true }),
        node("relay.example.com"),
        node("*.tailscale.com"),
      ],
    },
    "2": { RegionCode: "sfo", Nodes: [node("derp2d.tailscale.com")] },
  },
};
const STATUS = { Self: { Relay: "nyc" } };

/** A client at `program` that answers the two questions. */
function client(replies: { status?: TailscaleAnswer; map?: TailscaleAnswer }, program: string) {
  const calls: { command: string[]; timeoutMs: number }[] = [];
  const run = async (command: string[], timeoutMs: number) => {
    calls.push({ command, timeoutMs });
    if (command[0] !== program) return missing;
    return command[1] === "status"
      ? (replies.status ?? answer(STATUS))
      : (replies.map ?? answer(MAP));
  };
  return { run, calls };
}

describe("regionRelayHosts", () => {
  test("the relays of the Mac's region, without STUN nodes and other names", async () => {
    const c = client({}, "tailscale");
    expect(await regionRelayHosts(c.run)).toEqual([
      "derp1f.tailscale.com",
      "derp1g.tailscale.com",
      "relay.example.com",
    ]);
    expect(c.calls.map((call) => call.command)).toEqual([
      ["tailscale", "status", "--json"],
      ["tailscale", "debug", "derp-map"],
    ]);
    expect(c.calls.map((call) => call.timeoutMs)).toEqual([
      RELAY_CALL_LIMIT_MS,
      RELAY_CALL_LIMIT_MS,
    ]);
  });

  test("where the name is not on the PATH, the known places are tried", async () => {
    const last = TAILSCALE_PROGRAMS[TAILSCALE_PROGRAMS.length - 1] ?? "";
    const c = client({}, last);
    expect(await regionRelayHosts(c.run)).toHaveLength(3);
    expect(c.calls).toHaveLength(TAILSCALE_PROGRAMS.length + 1);
  });

  test("a client that does not answer is not asked again under another name", async () => {
    const c = client({ status: silent }, "tailscale");
    expect(await regionRelayHosts(c.run)).toEqual([]);
    expect(c.calls).toHaveLength(1);
  });

  test.each([
    ["no client", {}, "nowhere"],
    ["a status that is no JSON", { status: answer("Logged out.") }, "tailscale"],
    ["a status without a region", { status: answer({ Self: {} }) }, "tailscale"],
    ["a status that is null", { status: answer("null") }, "tailscale"],
    ["a map that fails", { map: missing }, "tailscale"],
    ["a map that takes too long", { map: silent }, "tailscale"],
    ["a map that is no JSON", { map: answer("usage: ...") }, "tailscale"],
    ["a map without regions", { map: answer({}) }, "tailscale"],
    [
      "a map with odd entries",
      { map: answer({ Regions: [null, { RegionCode: "nyc", Nodes: [null, 7] }] }) },
      "tailscale",
    ],
  ])("%s gives no relays", async (_name, replies, program) => {
    expect(await regionRelayHosts(client(replies, program).run)).toEqual([]);
  });
});
