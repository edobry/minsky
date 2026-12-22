import { describe, expect, test } from "bun:test";
import { addressOf, move, parse, type Answer, type Routes, type World } from "./address";
import type { Delivery } from "./deliveries";

const HOST = "mac.example.ts.net";
const LOCAL = "http://127.0.0.1:3000";
const ROUTES: Routes = {
  Web: {
    [`${HOST}:443`]: {
      Handlers: { "/": { Proxy: LOCAL }, "/mcp": { Proxy: "http://127.0.0.1:48766/mcp" } },
    },
    [`${HOST}:9443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:3738" } } },
  },
  AllowFunnel: { [`${HOST}:443`]: true },
};
const BRIDGE: Answer = { status: 200, text: "ready" };
const MAC: Answer = { status: 200, text: '{"service":"minsky-reviewer"}' };
const SINCE = "2027-01-03T14:05:00Z";
const request = (command: string, ...more: string[]) =>
  parse([command, "--since", SINCE, ...more], "/home");

/** A Mac on which the new owner answers as soon as the record names it. */
function world(change: Partial<World> = {}, start: "native" | "external" = "native") {
  const log: string[] = [];
  let owner = start;
  let clock = 0;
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
    routes: async () => structuredClone(ROUTES),
    pods: async () => (start === "native" ? [true] : []),
    jobLoaded: async () => true,
    get: async () => (owner === start ? undefined : owner === "external" ? BRIDGE : MAC),
    github: {
      attempts: async () => attempts,
      answer: async () => "",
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
  test("finds the public address of the port, not its neighbours", () => {
    expect(addressOf(ROUTES, 3000)).toEqual({ origin: `https://${HOST}`, open: true });
    expect(addressOf(ROUTES, 3738)).toEqual({ origin: `https://${HOST}:9443`, open: false });
    expect(addressOf(ROUTES, 48766)).toBeUndefined();
    expect(addressOf({}, 3000)).toBeUndefined();
  });

  test("a route for the webhook path alone wins over the one for everything", () => {
    const routes = structuredClone(ROUTES);
    const handlers = routes.Web?.[`${HOST}:443`]?.Handlers ?? {};
    handlers["/webhook"] = { Proxy: "http://127.0.0.1:4000" };
    expect(addressOf(routes, 3000)).toBeUndefined();
  });
});

describe("move", () => {
  test.each([
    ["switch", "native", "external"],
    ["switch-back", "external", "native"],
  ] as const)("%s hands over, waits, and has the missed webhook sent again", async (...row) => {
    const [command, from, to] = row;
    const { log, run } = world({}, from);
    expect(await run(command, "--execute")).toBe(0);
    expect(log).toEqual([`owner ${to}`, "again 5"]);
  });

  test.each(["switch", "switch-back"])("%s changes nothing without --execute", async (command) => {
    const { log, run } = world({}, command === "switch" ? "native" : "external");
    expect(await run(command)).toBe(0);
    expect(log).toEqual([]);
  });

  test.each([
    ["the Mac's Reviewer still listens", { get: async () => MAC }],
    ["something holds the port without answering", { get: async () => ({ status: 0, text: "" }) }],
    ["the job is not installed", { jobLoaded: async () => false }],
    ["the cluster does not answer", { pods: async () => undefined }],
    ["no pod is ready", { pods: async () => [false] }],
    ["two pods are ready", { pods: async () => [true, true] }],
    ["no address leads to the port", { routes: async () => ({}) }],
    ["the address is private", { routes: async () => ({ Web: ROUTES.Web }) }],
    ["the record is damaged", { owner: async () => "invalid" }],
  ] as [string, Partial<World>][])("switch refuses when %s", async (_name, change) => {
    const { log, run } = world(change);
    expect(await run("switch", "--execute")).toBe(1);
    expect(log).toEqual([]);
  });

  test("switch-back refuses while a pod runs, and works when the cluster is gone", async () => {
    const running = world({ pods: async () => [false] }, "external");
    expect(await running.run("switch-back", "--execute")).toBe(1);
    expect(running.log).toEqual([]);
    const gone = world({ pods: async () => undefined }, "external");
    expect(await gone.run("switch-back", "--execute")).toBe(0);
  });

  test("a rehearsal may use a private address", async () => {
    const { run } = world({ routes: async () => ({ Web: ROUTES.Web }) });
    expect(await run("switch", "--execute", "--private")).toBe(0);
  });

  test("without a GitHub key it stops before it changes anything", async () => {
    const github = {
      attempts: () => Promise.reject(new Error("no key")),
    } as unknown as World["github"];
    const { log, run } = world({ github });
    await expect(run("switch", "--execute")).rejects.toThrow("no key");
    expect(log).toEqual([]);
  });

  test("sends nothing again while the new owner does not answer", async () => {
    const { log, run } = world({ get: async () => undefined });
    expect(await run("switch", "--execute")).toBe(1);
    expect(log).toEqual(["owner external"]);
  });

  test("reports a route that somebody changed meanwhile", async () => {
    let looks = 0;
    const { log, run } = world({
      routes: async () => (looks++ ? { ...ROUTES, AllowFunnel: {} } : ROUTES),
    });
    expect(await run("switch", "--execute")).toBe(1);
    expect(log).toEqual(["owner external"]);
  });
});

describe("parse", () => {
  test("uses the places the install command and the tray use", () => {
    expect(request("switch")).toMatchObject({
      to: "external",
      execute: false,
      home: "/home/.local/share/minsky/cluster",
      profile: "local-minsky",
      state: "/home/.local/state/minsky",
      port: 3000,
    });
  });

  test.each([
    [["switch"]],
    [["switch", "--since", "2027-01-03T14:05:00"]],
    [["switch", "--since", "yesterday Z"]],
    [["both", "--since", SINCE]],
    [["switch", "--since", SINCE, "--port", "80"]],
    [["switch", "--since", SINCE, "--state", "state"]],
  ])("refuses %j", (argv) => {
    expect(() => parse(argv, "/home")).toThrow();
  });
});
