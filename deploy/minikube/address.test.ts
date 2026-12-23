import { afterEach, describe, expect, test } from "bun:test";
import {
  addressOf,
  look,
  move,
  parse,
  withTarget,
  type Presence,
  type Routes,
  type World,
} from "./address";
import type { Delivery } from "./deliveries";

const HOST = "mac.example.ts.net:443";
const ORIGIN = "https://mac.example.ts.net";
const MAC = "http://127.0.0.1:3000";
const CLUSTER = "http://127.0.0.1:51284";
const SINCE = "2027-01-03T14:05:00Z";
/** Shaped like the live list: a second route on the public host, and private ones beside it. */
const routesTo = (target: string): Routes => ({
  Web: {
    "mac.example.ts.net:9443": { Handlers: { "/": { Proxy: "http://127.0.0.1:3738" } } },
    [HOST]: {
      Handlers: { "/": { Proxy: target }, "/mcp": { Proxy: "http://127.0.0.1:48766/mcp" } },
    },
  },
  AllowFunnel: { [HOST]: true },
});
type Owner = "native" | "external";
const request = (command: string, ...more: string[]) =>
  parse([command, "--since", SINCE, ...more], "/home");

/** A Mac on which the old Reviewer has stopped and the new one answers when asked to. */
function world(from: Owner, change: Partial<World> = {}, seen: Record<string, Presence> = {}) {
  const log: string[] = [];
  const start = from === "native" ? MAC : CLUSTER;
  let owner = from;
  let clock = 0;
  let routes = routesTo(start);
  const missed: Delivery = {
    id: 5,
    guid: "g",
    delivered_at: SINCE,
    duration: 0,
    status: "failed",
    status_code: 502,
    event: "pull_request",
    action: "opened",
  };
  const attempts = [missed];
  const base: World = {
    owner: async () => owner,
    async giveTo(next) {
      log.push(`owner ${next}`);
      owner = next;
    },
    routes: async () => structuredClone(routes),
    async lead(address, port, open) {
      log.push(`lead ${address.host} to ${port}${open ? ", public" : ""}`);
      routes = withTarget(routes, address, port);
    },
    pods: async () => 0,
    async look(origin) {
      if (seen[origin]) return seen[origin];
      if (origin === MAC) return from === "external" && owner === "native" ? "ready" : "nobody";
      // Docker answers for the cluster's port also when no Reviewer is behind it.
      if (origin === CLUSTER) return from === "native" ? "ready" : "unknown";
      return "ready";
    },
    github: {
      attempts: async () => attempts,
      async sendAgain(id) {
        log.push(`again ${id}`);
        attempts.push({ ...missed, id: 6, status: "OK", status_code: 200 });
      },
    },
    async sleep(ms) {
      clock += ms;
    },
    now: () => clock,
  };
  const said: string[] = [];
  const run = (command: string, ...more: string[]) =>
    move(request(command, ...more), { ...base, ...change }, (line) => void said.push(line));
  return { log, said, run };
}

describe("addressOf", () => {
  test("finds the public entry that leads to a Reviewer, on either port", () => {
    for (const target of [MAC, CLUSTER])
      expect(addressOf(routesTo(target), [3000, 51284], true)).toEqual({
        host: HOST,
        origin: ORIGIN,
      });
    expect(addressOf(routesTo(MAC), [3738, 48766], true)).toBeUndefined();
    expect(addressOf({}, [3000], true)).toBeUndefined();
  });

  test("takes a private entry only when a private one is wanted", () => {
    expect(addressOf(routesTo(MAC), [3738], false)?.origin).toBe(`${ORIGIN}:9443`);
    expect(addressOf(routesTo(MAC), [3000], false)).toBeUndefined();
  });

  test("a route for the webhook path alone wins over the one for everything", () => {
    const routes = routesTo(MAC);
    const handlers = routes.Web?.[HOST]?.Handlers ?? {};
    handlers["/webhook"] = { Proxy: "http://127.0.0.1:4000" };
    expect(addressOf(routes, [3000], true)).toBeUndefined();
  });
});

test("withTarget changes one target and nothing else", () => {
  const before = routesTo(MAC);
  expect(withTarget(before, { host: HOST, origin: ORIGIN }, 51284)).toEqual(routesTo(CLUSTER));
  expect(before).toEqual(routesTo(MAC));
});

describe("move", () => {
  test.each([
    ["switch", "native", "external", 51284],
    ["switch-back", "external", "native", 3000],
  ] as const)("%s waits for the new Reviewer, then moves the address", async (...row) => {
    const [command, from, to, port] = row;
    const { log, run } = world(from);
    expect(await run(command, "--execute")).toBe(0);
    expect(log).toEqual([`owner ${to}`, `lead ${HOST} to ${port}, public`, "again 5"]);
  });

  test.each([
    ["switch", "native"],
    ["switch-back", "external"],
  ] as const)("%s changes nothing without --execute", async (command, from) => {
    const { log, run } = world(from);
    expect(await run(command)).toBe(0);
    expect(log).toEqual([]);
  });

  test("repeating a finished switch changes no route", async () => {
    const { log, run } = world("native", { routes: async () => routesTo(CLUSTER) });
    expect(await run("switch", "--execute")).toBe(0);
    expect(log).toEqual(["owner external", "again 5"]);
  });

  test.each([
    ["the Mac's Reviewer still works", {}, { [MAC]: "ready" }],
    ["the Mac's Reviewer finishes its reviews", {}, { [MAC]: "stopping" }],
    ["something else holds the Mac's port", {}, { [MAC]: "unknown" }],
    ["the cluster's Reviewer does not answer", {}, { [CLUSTER]: "unknown" }],
    ["the cluster's Reviewer is stopping", {}, { [CLUSTER]: "stopping" }],
    ["no address leads to a Reviewer", { routes: async () => ({}) }, {}],
    ["the record is damaged", { owner: async () => "invalid" }, {}],
  ] as [string, Partial<World>, Record<string, Presence>][])(
    "switch refuses when %s",
    async (_name, change, seen) => {
      const { log, run } = world("native", change, seen);
      expect(await run("switch", "--execute")).toBe(1);
      expect(log).toEqual([]);
    }
  );

  test.each(["ready", "stopping"] as const)(
    "switch-back refuses while the cluster's Reviewer is %s",
    async (presence) => {
      const { log, run } = world("external", {}, { [CLUSTER]: presence });
      expect(await run("switch-back", "--execute")).toBe(1);
      expect(log).toEqual([]);
    }
  );

  // Its /ready then answers 503, so the Service stops leading to it and the port falls silent.
  test("switch-back refuses while a pod still finishes its reviews behind a silent port", async () => {
    const { log, run } = world("external", { pods: async () => 1 }, { [CLUSTER]: "unknown" });
    expect(await run("switch-back", "--execute")).toBe(1);
    expect(log).toEqual([]);
  });

  test("switch-back needs the operator's word when the cluster does not answer", async () => {
    const silent = { pods: async () => undefined };
    const asked = world("external", silent);
    expect(await asked.run("switch-back", "--execute")).toBe(1);
    expect(asked.log).toEqual([]);
    expect(await world("external", silent).run("switch-back", "--execute", "--cluster-off")).toBe(
      0
    );
    const answers = world("external", { pods: async () => 1 });
    expect(await answers.run("switch-back", "--execute", "--cluster-off")).toBe(1);
    expect(answers.log).toEqual([]);
  });

  test("leaves the address alone when the Mac's Reviewer does not start", async () => {
    const { log, run } = world("external", {}, { [MAC]: "nobody" });
    expect(await run("switch-back", "--execute")).toBe(1);
    expect(log).toEqual(["owner native"]);
  });

  test("without a GitHub key it stops before it changes anything", async () => {
    const attempts = () => Promise.reject(new Error("no key"));
    const { log, run } = world("native", { github: { attempts, sendAgain: async () => {} } });
    await expect(run("switch", "--execute")).rejects.toThrow("no key");
    expect(log).toEqual([]);
  });

  test("stops and shows the wanted routes when Tailscale has others afterwards", async () => {
    const { log, said, run } = world("native", { lead: async () => {} });
    expect(await run("switch", "--execute")).toBe(1);
    expect(log).toEqual(["owner external"]);
    expect(said.at(-1)).toBe(JSON.stringify(routesTo(CLUSTER)));
  });
});

describe("look", () => {
  let server: ReturnType<typeof Bun.serve> | undefined;
  afterEach(() => server?.stop(true));

  test("tells a working Reviewer from a stopping one, another program and a free port", async () => {
    const service = "minsky-reviewer";
    let answer = () => Response.json({ service });
    server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => answer() });
    const origin = `http://127.0.0.1:${server.port}`;
    expect(await look(origin)).toBe("ready");
    answer = () => Response.json({ service }, { status: 503 });
    expect(await look(origin)).toBe("stopping");
    answer = () => new Response("hello");
    expect(await look(origin)).toBe("unknown");
    await server.stop(true);
    expect(await look(origin)).toBe("nobody");
  });
});

describe("parse", () => {
  test("uses the ports and the record of this Mac", () => {
    expect(request("switch")).toMatchObject({
      to: "external",
      execute: false,
      private: false,
      ports: { native: 3000, external: 51284 },
      state: "/home/.local/state/minsky",
      home: "/home/.local/share/minsky/cluster",
      profile: "local-minsky",
      clusterOff: false,
    });
  });

  test.each([
    [["switch"]],
    [["switch", "--since", "2027-01-03T14:05:00"]],
    [["switch", "--since", "yesterday Z"]],
    [["both", "--since", SINCE]],
    [["switch", "--since", SINCE, "--mac-port", "80"]],
    [["switch", "--since", SINCE, "--state", "state"]],
  ])("refuses %j", (argv) => {
    expect(() => parse(argv, "/home")).toThrow();
  });
});
