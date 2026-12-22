import { describe, expect, test } from "bun:test";
import { resolveReviewerEndpoint } from "../src/cockpit/widgets/reviewer-bot-status";
import { probeHealthEndpoint } from "../src/cockpit/widgets/service-runtime";
import {
  ForwardBridge,
  parseForwardArgs,
  runForward,
  type BridgeDeps,
  type ForwardConfig,
  type KubectlResult,
  type PortForwardChild,
} from "./reviewer-forward";

const SIGNATURE = "x-hub-signature-256";
const CONFIG: ForwardConfig = {
  kubeconfig: "/home/u/.kube/minsky.yaml",
  profile: "minsky-dev",
  namespace: "minsky-reviewer",
  port: 8787,
  cacheDir: "/home/u/.kube/.reviewer-forward-cache",
};

interface PodSpec {
  name: string;
  uid: string;
  ready?: boolean;
  deleting?: boolean;
  phase?: string;
}

function podList(pods: PodSpec[]): string {
  return JSON.stringify({
    items: pods.map((p) => ({
      metadata: {
        name: p.name,
        uid: p.uid,
        ...(p.deleting ? { deletionTimestamp: "2026-12-20T00:00:00Z" } : {}),
      },
      status: {
        phase: p.phase ?? "Running",
        conditions: [{ type: "Ready", status: p.ready === false ? "False" : "True" }],
      },
    })),
  });
}

class FakeChild implements PortForwardChild {
  signals: string[] = [];
  private done = false;
  private resolveExit!: (code: number) => void;
  exited = new Promise<number>((resolve) => {
    this.resolveExit = resolve;
  });
  constructor(
    private readonly line: string | null,
    private readonly ignoreTerm = false
  ) {}
  async waitForLine(pattern: RegExp): Promise<RegExpMatchArray | null> {
    return this.line === null ? null : this.line.match(pattern);
  }
  hasExited(): boolean {
    return this.done;
  }
  kill(signal: "SIGTERM" | "SIGKILL"): void {
    this.signals.push(signal);
    if (signal === "SIGKILL" || !this.ignoreTerm) this.exit(143);
  }
  exit(code: number): void {
    this.done = true;
    this.resolveExit(code);
  }
}

interface FetchCall {
  url: string;
  init?: RequestInit;
}

function harness(
  initial: PodSpec[] = [{ name: "reviewer-a", uid: "uid-a" }],
  list?: BridgeDeps["runKubectl"]
) {
  const state = {
    pods: initial,
    kubectlFails: false,
    nextPort: 40001,
    portLine: (port: number) => `Forwarding from 127.0.0.1:${port} -> 3000`,
    ignoreTerm: false,
    health: { service: "minsky-reviewer" } as unknown,
    healthStatus: 200,
    webhook: (_init?: RequestInit): Response | Error => new Response("ok", { status: 202 }),
  };
  const children: FakeChild[] = [];
  const kubectlCalls: string[][] = [];
  const spawnCalls: string[][] = [];
  const fetchCalls: FetchCall[] = [];
  const logs: string[] = [];
  const deps: BridgeDeps = {
    async runKubectl(args, timeout, signal): Promise<KubectlResult> {
      if (list) return list(args, timeout, signal);
      kubectlCalls.push(args);
      if (state.kubectlFails) return { code: 1, stdout: "" };
      return { code: 0, stdout: podList(state.pods) };
    },
    spawnPortForward(args) {
      spawnCalls.push(args);
      const port = state.nextPort++;
      const child = new FakeChild(state.portLine(port), state.ignoreTerm);
      children.push(child);
      return child;
    },
    async fetch(url, init) {
      fetchCalls.push({ url, init });
      if (url.endsWith("/health") || url.endsWith("/ready")) {
        return new Response(JSON.stringify(state.health), { status: state.healthStatus });
      }
      const result = state.webhook(init);
      if (result instanceof Error) throw result;
      return result;
    },
    sleep: async () => {},
    log: (line) => logs.push(line),
  };
  const bridge = new ForwardBridge(CONFIG, deps);
  return { bridge, state, children, kubectlCalls, spawnCalls, fetchCalls, logs };
}

function webhookRequest(body: BodyInit = "{}", headers: Record<string, string> = {}): Request {
  return new Request("http://127.0.0.1:8787/webhook", { method: "POST", body, headers });
}

describe("parseForwardArgs", () => {
  const env = { KUBECONFIG: CONFIG.kubeconfig };
  test("accepts profile, namespace, port", () => {
    const config = parseForwardArgs(["minsky-dev", "minsky-reviewer", "8787"], env);
    expect(config).toMatchObject({
      kubeconfig: CONFIG.kubeconfig,
      profile: "minsky-dev",
      namespace: "minsky-reviewer",
      port: 8787,
    });
    expect(config.cacheDir.startsWith("/home/u/.kube/")).toBe(true);
  });
  test("accepts the names the local cluster uses", () => {
    const config = parseForwardArgs(["local-minsky", "local-minsky", "3000"], env);
    expect(config).toMatchObject({ profile: "local-minsky", namespace: "local-minsky" });
  });
  test.each([
    ["relative kubeconfig", ["minsky-dev", "minsky-ns", "8787"], { KUBECONFIG: "kube.yaml" }],
    ["multi-path kubeconfig", ["minsky-dev", "minsky-ns", "8787"], { KUBECONFIG: "/a:/b" }],
    ["missing kubeconfig", ["minsky-dev", "minsky-ns", "8787"], {}],
    ["traversal kubeconfig", ["minsky-dev", "minsky-ns", "8787"], { KUBECONFIG: "/a/../b" }],
    ["profile prefix", ["prod", "minsky-ns", "8787"], env],
    ["profile uppercase", ["minsky-Dev", "minsky-ns", "8787"], env],
    ["namespace prefix", ["minsky-dev", "default", "8787"], env],
    ["namespace too long", ["minsky-dev", `minsky-${"a".repeat(60)}`, "8787"], env],
    ["a word that only contains minsky", ["minsky-dev", "notminsky", "8787"], env],
    ["namespace trailing dash", ["minsky-dev", "minsky-ns-", "8787"], env],
    ["port too low", ["minsky-dev", "minsky-ns", "1023"], env],
    ["port too high", ["minsky-dev", "minsky-ns", "65536"], env],
    ["port non-numeric", ["minsky-dev", "minsky-ns", "80a"], env],
    ["missing port", ["minsky-dev", "minsky-ns"], env],
    ["extra arg", ["minsky-dev", "minsky-ns", "8787", "x"], env],
    ["flag arg", ["--context=x", "minsky-ns", "8787"], env],
  ])("rejects %s", (_name, argv, e) => {
    expect(() => parseForwardArgs(argv as string[], e as Record<string, string>)).toThrow();
  });
});

describe("ForwardBridge routing gate", () => {
  test("Cockpit follows the pinned route across a replacement gap", async () => {
    const h = harness();
    const origin = `http://127.0.0.1:${CONFIG.port}`;
    const live = `${origin}/health`;
    const endpoint = await resolveReviewerEndpoint(
      async () => ({ platform: "local", healthUrl: live, processHealthUrl: live }),
      { MINSKY_STATE_DIR: "/fixture" },
      async () => '{"version":1,"reviewer":"external","packageLifecycle":"native"}'
    );
    const request = (url: string) => h.bridge.handle(new Request(url));
    expect((await request(live)).status).toBe(200);
    expect((await request(`${origin}/ready`)).status).toBe(503);
    expect((await request(`${origin}/admin`)).status).toBe(404);
    expect((await h.bridge.handle(webhookRequest())).status).toBe(503);
    expect(endpoint.runtime.processHealthUrl).toBe(`${origin}/ready`);
    const poll = () =>
      probeHealthEndpoint(endpoint.runtime.processHealthUrl, endpoint.runtime.bridge, request);
    expect(await probeHealthEndpoint(live, false, request)).toEqual({
      ok: true,
      body: null,
      statusCode: 200,
    });
    expect(await poll()).toMatchObject({ ok: false, statusCode: 503 });
    await h.bridge.tick();
    expect(await poll()).toMatchObject({ ok: true, body: null });
    h.children[0]?.exit(1);
    expect(await poll()).toMatchObject({ ok: false, statusCode: 503 });
    h.state.pods = [{ name: "reviewer-next", uid: "uid-next" }];
    await h.bridge.tick();
    expect((await poll()).ok).toBe(true);
  });

  test("a redirect, native JSON or liveness alone cannot acknowledge bridge readiness", async () => {
    const url = "http://127.0.0.1:8787/ready";
    for (const response of [
      Response.redirect("http://127.0.0.1:8787/health"),
      Response.json({ service: "minsky-reviewer", inflightCount: 4 }),
      new Response("ok"),
    ]) {
      let redirect: RequestRedirect | undefined;
      const result = await probeHealthEndpoint(url, true, async (_, init) => {
        redirect = init.redirect;
        return response;
      });
      expect(redirect).toBe("manual");
      expect(result).toMatchObject({ ok: false, body: null });
    }
  });

  test("health is up, ready and webhook are 503 until routed; nothing is forwarded", async () => {
    const h = harness();
    expect((await h.bridge.handle(new Request("http://x/health"))).status).toBe(200);
    expect((await h.bridge.handle(new Request("http://x/ready"))).status).toBe(503);
    expect((await h.bridge.handle(webhookRequest())).status).toBe(503);
    expect(h.fetchCalls).toHaveLength(0);
  });

  test("tick pins the single ready pod and routes with explicit kubectl flags", async () => {
    const h = harness();
    await h.bridge.tick();
    const base = [
      "--kubeconfig",
      CONFIG.kubeconfig,
      "--context",
      CONFIG.profile,
      "--namespace",
      CONFIG.namespace,
      "--cache-dir",
      CONFIG.cacheDir,
    ];
    expect(h.kubectlCalls[0]).toEqual([...base, "get", "pods", "-l", "app=reviewer", "-o", "json"]);
    expect(h.spawnCalls[0]).toEqual([
      ...base,
      "port-forward",
      "pod/reviewer-a",
      ":3000",
      "--address",
      "127.0.0.1",
    ]);
    expect((await h.bridge.handle(new Request("http://x/ready"))).status).toBe(200);
  });

  test("wrong service on the forwarded port stays unrouted and stops the child", async () => {
    const h = harness();
    h.state.health = { service: "something-else" };
    await h.bridge.tick();
    expect((await h.bridge.handle(webhookRequest())).status).toBe(503);
    expect(h.children[0]?.signals).toContain("SIGTERM");
    expect(h.fetchCalls.some((c) => c.url.endsWith("/webhook"))).toBe(false);
  });

  test("non-200 health stays unrouted", async () => {
    const h = harness();
    h.state.healthStatus = 503;
    await h.bridge.tick();
    expect((await h.bridge.handle(webhookRequest())).status).toBe(503);
  });

  test.each([
    ["no pods", []],
    [
      "two ready pods",
      [
        { name: "a", uid: "1" },
        { name: "b", uid: "2" },
      ],
    ],
    ["only a deleting pod", [{ name: "a", uid: "1", deleting: true }]],
    ["only a not-ready pod", [{ name: "a", uid: "1", ready: false }]],
  ] as [string, PodSpec[]][])("does not forward with %s", async (_n, pods) => {
    const h = harness(pods);
    await h.bridge.tick();
    expect(h.spawnCalls).toHaveLength(0);
    expect((await h.bridge.handle(webhookRequest())).status).toBe(503);
  });

  test("kubectl failure leaves the bridge unrouted", async () => {
    const h = harness();
    h.state.kubectlFails = true;
    await h.bridge.tick();
    expect(h.spawnCalls).toHaveLength(0);
  });

  test("unparseable port-forward output stops the child", async () => {
    const h = harness();
    h.state.portLine = () => "Forwarding from 127.0.0.1:99 -> 3000";
    await h.bridge.tick();
    expect(h.children[0]?.signals).toContain("SIGTERM");
    expect((await h.bridge.handle(webhookRequest())).status).toBe(503);
  });
});

describe("ForwardBridge request handling", () => {
  async function routed() {
    const h = harness();
    await h.bridge.tick();
    h.fetchCalls.length = 0;
    return h;
  }

  test("forwards the raw body bytes and only allowlisted headers", async () => {
    const h = await routed();
    const body = new Uint8Array([0x7b, 0xff, 0xfe, 0x00, 0x20, 0x7d]);
    const res = await h.bridge.handle(
      webhookRequest(body, {
        [SIGNATURE]: "sha256=abc",
        "x-github-event": "pull_request",
        "x-github-delivery": "d-1",
        "content-type": "application/json",
        authorization: "Bearer secret",
        cookie: "a=b",
        "x-forwarded-for": "1.2.3.4",
        "user-agent": "GitHub-Hookshot",
      })
    );
    expect(res.status).toBe(202);
    expect(h.fetchCalls).toHaveLength(1);
    const call = h.fetchCalls[0];
    if (!call) throw Error("Missing delivery");
    expect(call.url).toBe("http://127.0.0.1:40001/webhook");
    expect(call.init?.method).toBe("POST");
    expect(call.init?.redirect).toBe("manual");
    expect(Array.from(new Uint8Array(call.init?.body as ArrayBuffer))).toEqual(Array.from(body));
    expect(Object.fromEntries(new Headers(call.init?.headers).entries())).toEqual({
      [SIGNATURE]: "sha256=abc",
      "x-github-event": "pull_request",
      "x-github-delivery": "d-1",
      "content-type": "application/json",
    });
  });

  test("returns the upstream status and only a content-type header", async () => {
    const h = await routed();
    h.state.webhook = () =>
      new Response("bad", {
        status: 401,
        headers: { "set-cookie": "x=y", "content-type": "text/plain" },
      });
    const res = await h.bridge.handle(webhookRequest());
    expect(res.status).toBe(401);
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(res.headers.get("content-type")).toContain("text/plain");
  });

  test("upstream redirect is not followed and surfaces as 502", async () => {
    const h = await routed();
    h.state.webhook = () =>
      new Response(null, { status: 302, headers: { location: "http://evil/" } });
    const res = await h.bridge.handle(webhookRequest());
    expect(res.status).toBe(502);
    expect(res.headers.get("location")).toBeNull();
  });

  test("upstream failure is never replayed and drops the route", async () => {
    const h = await routed();
    h.state.webhook = () => new Error("ECONNRESET");
    const res = await h.bridge.handle(webhookRequest());
    expect(res.status).toBe(502);
    expect(h.fetchCalls.filter((c) => c.url.endsWith("/webhook"))).toHaveLength(1);
    expect((await h.bridge.handle(webhookRequest())).status).toBe(503);
    expect(h.fetchCalls.filter((c) => c.url.endsWith("/webhook"))).toHaveLength(1);
  });

  test("rejects unrelated paths, queries, and wrong methods", async () => {
    const h = await routed();
    const cases: [string, string, number][] = [
      ["GET", "http://x/other", 404],
      ["POST", "http://x/webhook?x=1", 404],
      ["POST", "http://x/webhook/", 404],
      ["POST", "http://x/Webhook", 404],
      ["GET", "http://x/health?x=1", 404],
      ["GET", "http://x/webhook", 405],
      ["POST", "http://x/health", 405],
    ];
    for (const [method, url, status] of cases) {
      const res = await h.bridge.handle(
        new Request(url, { method, body: method === "POST" ? "{}" : undefined })
      );
      expect([url, res.status]).toEqual([url, status]);
    }
    expect(h.fetchCalls).toHaveLength(0);
  });

  test("rejects oversized bodies without forwarding", async () => {
    const h = await routed();
    const res = await h.bridge.handle(
      new Request("http://x/webhook", {
        method: "POST",
        body: "{}",
        headers: { "content-length": String(100 * 1024 * 1024) },
      })
    );
    expect(res.status).toBe(413);
    expect(h.fetchCalls).toHaveLength(0);
  });

  test("bounds concurrent in-flight forwards", async () => {
    const h = await routed();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const origFetch = h.bridge["deps"].fetch;
    h.bridge["deps"].fetch = async (url, init) => {
      if (url.endsWith("/webhook")) await gate;
      return origFetch(url, init);
    };
    const pending = Array.from({ length: 8 }, () => h.bridge.handle(webhookRequest()));
    await Promise.resolve();
    expect((await h.bridge.handle(webhookRequest())).status).toBe(503);
    release();
    expect((await Promise.all(pending)).every((r) => r.status === 202)).toBe(true);
  });
});

describe("ForwardBridge supervision", () => {
  test("pod UID change clears the route, stops the old child, and re-pins", async () => {
    const h = harness();
    await h.bridge.tick();
    h.state.pods = [{ name: "reviewer-b", uid: "uid-b" }];
    await h.bridge.tick();
    expect(h.children[0]?.signals).toContain("SIGTERM");
    expect(h.spawnCalls[1]).toContain("pod/reviewer-b");
    h.fetchCalls.length = 0;
    await h.bridge.handle(webhookRequest());
    expect(h.fetchCalls[0]?.url).toBe("http://127.0.0.1:40002/webhook");
  });

  test("same name with a new UID is a different pod", async () => {
    const h = harness();
    await h.bridge.tick();
    h.state.pods = [{ name: "reviewer-a", uid: "uid-new" }];
    await h.bridge.tick();
    expect(h.spawnCalls).toHaveLength(2);
  });

  test("pinned pod going away leaves the bridge unrouted with no stale child", async () => {
    const h = harness();
    await h.bridge.tick();
    h.state.pods = [];
    await h.bridge.tick();
    expect((await h.bridge.handle(webhookRequest())).status).toBe(503);
    expect(h.children[0]?.hasExited()).toBe(true);
  });

  test("pinned pod terminating unroutes even though the child is alive", async () => {
    const h = harness();
    await h.bridge.tick();
    h.state.pods = [{ name: "reviewer-a", uid: "uid-a", deleting: true }];
    await h.bridge.tick();
    expect((await h.bridge.handle(webhookRequest())).status).toBe(503);
    expect(h.children[0]?.signals).toContain("SIGTERM");
  });

  test("child exit unroutes immediately and the next tick re-establishes", async () => {
    const h = harness();
    await h.bridge.tick();
    h.children[0]?.exit(1);
    await h.bridge.tick();
    expect(h.spawnCalls).toHaveLength(2);
    h.fetchCalls.length = 0;
    expect((await h.bridge.handle(webhookRequest())).status).toBe(202);
    expect(h.fetchCalls[0]?.url).toBe("http://127.0.0.1:40002/webhook");
  });

  test("health regression on a live child unroutes until it recovers", async () => {
    const h = harness();
    await h.bridge.tick();
    h.state.health = { service: "other" };
    await h.bridge.tick();
    expect((await h.bridge.handle(webhookRequest())).status).toBe(503);
    h.state.health = { service: "minsky-reviewer" };
    await h.bridge.tick();
    expect((await h.bridge.handle(webhookRequest())).status).toBe(202);
    expect(h.spawnCalls).toHaveLength(1);
  });

  test("stop escalates to SIGKILL for a child that ignores SIGTERM", async () => {
    const h = harness();
    h.state.ignoreTerm = true;
    await h.bridge.tick();
    await h.bridge.stop();
    expect(h.children[0]?.signals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(h.children[0]?.hasExited()).toBe(true);
    expect((await h.bridge.handle(webhookRequest())).status).toBe(503);
  });

  test("a stopped bridge does not start new children", async () => {
    const h = harness();
    await h.bridge.stop();
    await h.bridge.tick();
    expect(h.spawnCalls).toHaveLength(0);
  });

  test("logs never contain payloads, signatures, or credentials", async () => {
    const h = harness();
    await h.bridge.tick();
    await h.bridge.handle(webhookRequest("SECRET-PAYLOAD", { [SIGNATURE]: "sha256=SECRET-SIG" }));
    h.state.webhook = () => new Error("SECRET-PAYLOAD sha256=SECRET-SIG");
    await h.bridge.handle(webhookRequest("SECRET-PAYLOAD"));
    await h.bridge.stop();
    const joined = h.logs.join("\n");
    expect(joined).not.toContain("SECRET");
    expect(joined).not.toContain(CONFIG.kubeconfig);
    expect(h.logs.length).toBeLessThan(20);
  });
});

describe("runForward", () => {
  test("a port conflict fails before supervising and never adopts the listener", async () => {
    const h = harness();
    const serveCalls: number[] = [];
    await expect(
      runForward(CONFIG, h.bridge, {
        serve(port) {
          serveCalls.push(port);
          throw new Error("EADDRINUSE");
        },
        sleep: async () => {},
        signal: new AbortController().signal,
      })
    ).rejects.toThrow("EADDRINUSE");
    expect(serveCalls).toEqual([8787]);
    expect(h.kubectlCalls).toHaveLength(0);
    expect(h.spawnCalls).toHaveLength(0);
  });

  test("abort stops the server and the owned child", async () => {
    const h = harness();
    const controller = new AbortController();
    let stopped = 0;
    let ticks = 0;
    await runForward(CONFIG, h.bridge, {
      serve: () => ({ stop: () => void stopped++ }),
      sleep: async () => {
        ticks++;
        if (ticks === 2) controller.abort();
      },
      signal: controller.signal,
    });
    expect(stopped).toBe(1);
    expect(h.children[0]?.hasExited()).toBe(true);
  });
});

describe("route lifetime", () => {
  test("refuses delivery immediately after a child exits, before another poll", async () => {
    const h = harness();
    await h.bridge.tick();
    h.children[0]?.exit(1);
    expect((await h.bridge.handle(webhookRequest())).status).toBe(503);
    expect((await h.bridge.handle(new Request("http://127.0.0.1/ready"))).status).toBe(503);
  });

  test("never delivers a buffered webhook when the route changes while reading", async () => {
    const h = harness();
    await h.bridge.tick();
    let end!: () => void;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        end = () => controller.close();
      },
    });
    const response = h.bridge.handle(webhookRequest(body));
    h.state.pods = [];
    await h.bridge.tick();
    end();
    expect((await response).status).toBe(503);
    expect(h.fetchCalls.some((call) => call.url.endsWith("/webhook"))).toBe(false);
  });

  test("refuses a swapped UID during initial identity probes", async () => {
    const h = harness();
    const tick = h.bridge.tick();
    h.state.pods = [{ name: "reviewer-a", uid: "uid-b" }];
    await tick;
    expect((await h.bridge.handle(webhookRequest())).status).toBe(503);
  });
});

test("rejects an oversized upstream response and does not replay", async () => {
  const h = harness();
  h.state.webhook = () => new Response(new Uint8Array(1024 * 1024 + 1));
  await h.bridge.tick();
  expect((await h.bridge.handle(webhookRequest())).status).toBe(502);
  expect(h.fetchCalls.filter((c) => c.url.endsWith("/webhook"))).toHaveLength(1);
});

test("a changed UID during recovery does not restore a withdrawn route", async () => {
  const h = harness();
  await h.bridge.tick();
  h.state.healthStatus = 503;
  await h.bridge.tick();
  h.state.healthStatus = 200;
  const recovering = h.bridge.tick();
  h.state.pods = [{ name: "reviewer-a", uid: "replacement" }];
  await recovering;
  expect((await h.bridge.handle(webhookRequest())).status).toBe(503);
  expect(h.children[0]?.hasExited()).toBe(true);
});

test("abort closes the listener and child while pod discovery stalls", async () => {
  const controller = new AbortController();
  const entered = Promise.withResolvers<void>();
  const hold = Promise.withResolvers<KubectlResult>();
  let blocked = false;
  let cancelled = false;
  const h = harness(undefined, async (_args, _timeout, signal) => {
    if (!blocked) return { code: 0, stdout: podList([{ name: "reviewer-a", uid: "a" }]) };
    signal?.addEventListener("abort", () => {
      cancelled = true;
    });
    entered.resolve();
    return hold.promise;
  });
  let stopped = false;
  const done = runForward(CONFIG, h.bridge, {
    serve: () => ({
      stop: () => {
        stopped = true;
      },
    }),
    signal: controller.signal,
    sleep: async () => {
      blocked = true;
    },
  });
  await entered.promise;
  controller.abort();
  try {
    expect(stopped).toBe(true);
    expect(cancelled).toBe(true);
    expect(h.children[0]?.hasExited()).toBe(true);
    await done;
  } finally {
    hold.resolve({ code: 1, stdout: "" });
  }
});
