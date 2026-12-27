/**
 * End-to-end tests for the optional Tailscale Serve identity approval path
 * (mt#5618) against the REAL cockpit server, loopback-bound, receiving the
 * request shape `tailscale serve --https=9443` delivers (Host `<node>:9443`,
 * Origin `https://<node>:9443`, `X-Forwarded-Proto: https`, and the Serve-set
 * `Tailscale-User-Login`). Asks live in an in-memory FakeAskRepository — no
 * database, no real ask, placeholder names only.
 */
import { describe, test, expect, afterEach } from "bun:test";
import { createServer, request as httpRequest } from "http";
import type { Server } from "http";
import WebSocket from "ws";
import { createCockpitServer, getResolvedTailscaleIdentityApproval } from "./server";
import { listenForTailscaleIdentity } from "./tailscale-identity-approval";
import {
  closeServer,
  listenOnLoopback,
  MAX_IDENTITY_PORT_ATTEMPTS,
  startIdentityListeners,
} from "./tailscale-identity-listeners.test-helpers";
import { FakeAskRepository } from "@minsky/domain/ask/repository";
import type { Ask } from "@minsky/domain/ask/types";
import { attachDrivenSessionWebSocket } from "./driven-session-ws";
import { DrivenSessionRegistry, buildReconnectingDrivenSessionRecord } from "./driven-session-host";
import { buildAllowedHosts, buildTrustedHttpsOriginSet } from "./auth";
import type { TailscaleIdentityApprovalConfig } from "./tailscale-identity-approval";

const TOKEN = "mt5618-test-token";
const NODE = "node.example.ts.net";
const ORIGIN = `https://${NODE}:9443`;
const SERVE_HOST = `${NODE}:9443`;
const OWNER = "owner@example.com";
const JSON_CT = "application/json";
const LOGIN = "Tailscale-User-Login";

interface Started {
  server: Server;
  identityServer: Server;
  /** Main daemon port (what plain-HTTP Serve and local clients reach). */
  port: number;
  /** Dedicated identity port (what only the approved HTTPS Serve listener targets). */
  identityPort: number;
  repo: FakeAskRepository;
  close: () => Promise<void>;
}

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

async function seedAsk(repo: FakeAskRepository): Promise<Ask> {
  const ask = await repo.create({
    kind: "direction.decide",
    classifierVersion: "v1",
    requestor: "mt5618-fixture",
    title: "Fixture ask (mt#5618 test)",
    question: "Harmless fixture question",
    serviceStrategy: "scheduled",
    windowMissedCount: 0,
    forceImmediate: false,
    routingTarget: "operator",
  });
  repo._seedAtState({
    ...ask,
    state: "suspended",
    routingTarget: "operator",
    suspendedAt: new Date().toISOString(),
  });
  return ask;
}

async function start(identity: boolean | unknown, extra: { host?: string } = {}): Promise<Started> {
  const repo = new FakeAskRepository();
  // The dedicated listener exactly as the daemon opens it when enabled. When
  // the policy is disabled the harness STILL listens on the same port, so a
  // disabled/revoked/malformed policy is proven to deny on the right listener.
  const { server, identityServer, port, identityPort, close } = await startIdentityListeners({
    listenWhenDisabled: true,
    buildApp: (backendPort) => {
      const approval =
        identity === true
          ? { ownerLogin: OWNER, origin: ORIGIN, backendPort }
          : identity === false
            ? null
            : identity;
      return createCockpitServer({
        overrideToken: TOKEN,
        overrideAskRepository: repo,
        extraAllowedHosts: [NODE],
        trustedHttpsOrigins: [ORIGIN],
        // Malformed blocks are passed deliberately to exercise the fail-closed path.
        tailscaleIdentityApproval: approval as TailscaleIdentityApprovalConfig | null,
        ...extra,
      });
    },
  });
  closers.push(close);
  if (!identityServer) throw new Error("identity listener expected");
  return { server, identityServer, port, identityPort, repo, close };
}

/** Headers Serve delivers for the owner's phone browser on the HTTPS port. */
function serveHeaders(overrides: Record<string, string | undefined> = {}): Record<string, string> {
  const merged: Record<string, string | undefined> = {
    Host: SERVE_HOST,
    Origin: ORIGIN,
    "Content-Type": JSON_CT,
    "Sec-Fetch-Site": "same-origin",
    "X-Forwarded-Proto": "https",
    [LOGIN]: OWNER,
    ...overrides,
  };
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(merged)) if (v !== undefined) out[k] = v;
  return out;
}

function send(
  port: number,
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: unknown
): Promise<{ status: number; body: string; setCookie: unknown }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path, method, headers }, (res) => {
      let data = "";
      res.on("data", (c: Buffer) => (data += c.toString()));
      res.on("end", () =>
        resolve({ status: res.statusCode ?? 0, body: data, setCookie: res.headers["set-cookie"] })
      );
    });
    req.on("error", reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

const RESOLVE_BODY = { responder: "operator", payload: { approved: true } };
const resolvePath = (id: string) => `/api/asks/${id}/resolve`;

describe("Tailscale Serve identity approval (mt#5618)", () => {
  test("AT1: the owner's browser resolves a fixture ask over the HTTPS Serve shape", async () => {
    const s = await start(true);
    const ask = await seedAsk(s.repo);
    const r = await send(s.identityPort, "POST", resolvePath(ask.id), serveHeaders(), RESOLVE_BODY);
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body)).toMatchObject({ ok: true, id: ask.id });
    expect((await s.repo.getById(ask.id))?.state).not.toBe("suspended");
  });

  test("AT2: anonymous, other-user, tagged and Funnel requests are denied", async () => {
    const s = await start(true);
    const ask = await seedAsk(s.repo);
    for (const overrides of [
      { [LOGIN]: undefined },
      { [LOGIN]: "other@example.com" },
      { "Tailscale-Funnel-Request": "?1" },
    ]) {
      const r = await send(
        s.identityPort,
        "POST",
        resolvePath(ask.id),
        serveHeaders(overrides),
        RESOLVE_BODY
      );
      expect(r.status).toBe(401);
    }
    expect((await s.repo.getById(ask.id))?.state).toBe("suspended");
  });

  test("AT2: foreign and downgraded origins are denied even with the owner identity", async () => {
    const s = await start(true);
    const ask = await seedAsk(s.repo);
    for (const origin of ["https://evil.example", `http://${SERVE_HOST}`, `https://${NODE}:8443`]) {
      const r = await send(
        s.identityPort,
        "POST",
        resolvePath(ask.id),
        serveHeaders({ Origin: origin }),
        RESOLVE_BODY
      );
      expect([401, 403]).toContain(r.status);
    }
    expect((await s.repo.getById(ask.id))?.state).toBe("suspended");
  });

  test("listener isolation: the main port refuses identity even with a perfect HTTPS-shaped forgery", async () => {
    // What the plain-HTTP Serve listener (or any other proxy to the main port)
    // could deliver for an owner-identity client that forges Host, Origin and
    // X-Forwarded-Proto: byte-identical to the approved shape, wrong listener.
    const s = await start(true);
    const ask = await seedAsk(s.repo);
    for (const headers of [
      serveHeaders(),
      serveHeaders({ Host: `${NODE}:3737`, Origin: `http://${NODE}:3737` }),
    ]) {
      const r = await send(s.port, "POST", resolvePath(ask.id), headers, RESOLVE_BODY);
      expect(r.status).toBe(401);
    }
    expect((await s.repo.getById(ask.id))?.state).toBe("suspended");
  });

  test("backendPort equal to the main port: no identity listener, and the main port still denies", async () => {
    // Misconfiguration regression (PR #4103 R3): the policy names the main
    // port itself. The listener must refuse to start, and the main server —
    // which never marks requests — must not honor identity on that port.
    const repo = new FakeAskRepository();
    const server = createServer();
    const mainPort = await listenOnLoopback(server, 0);
    closers.push(() => closeServer(server));
    const app = createCockpitServer({
      overrideToken: TOKEN,
      overrideAskRepository: repo,
      extraAllowedHosts: [NODE],
      trustedHttpsOrigins: [ORIGIN],
      tailscaleIdentityApproval: { ownerLogin: OWNER, origin: ORIGIN, backendPort: mainPort },
    });
    server.on("request", app);
    const policy = getResolvedTailscaleIdentityApproval(app);
    expect(policy?.backendPort).toBe(mainPort);
    if (!policy) throw new Error("policy expected");
    await expect(listenForTailscaleIdentity(app, policy, mainPort)).rejects.toThrow(
      "must differ from the main port"
    );
    const ask = await seedAsk(repo);
    const r = await send(mainPort, "POST", resolvePath(ask.id), serveHeaders(), RESOLVE_BODY);
    expect(r.status).toBe(401);
    expect((await repo.getById(ask.id))?.state).toBe("suspended");
  });

  test("AT2: revoked (config removed) denies the same owner request", async () => {
    const s = await start(false);
    const ask = await seedAsk(s.repo);
    const r = await send(s.identityPort, "POST", resolvePath(ask.id), serveHeaders(), RESOLVE_BODY);
    expect(r.status).toBe(401);
    expect((await s.repo.getById(ask.id))?.state).toBe("suspended");
  });

  test("a routable --host bind refuses the identity path even with valid config", async () => {
    const s = await start(true, { host: "192.0.2.10" });
    const ask = await seedAsk(s.repo);
    const r = await send(s.identityPort, "POST", resolvePath(ask.id), serveHeaders(), RESOLVE_BODY);
    expect(r.status).toBe(401);
    expect((await s.repo.getById(ask.id))?.state).toBe("suspended");
  });

  test("a malformed block boots the daemon with the identity path disabled", async () => {
    const s = await start({ ownerLogin: OWNER, origin: ORIGIN, allowAll: true });
    const ask = await seedAsk(s.repo);
    const r = await send(s.identityPort, "POST", resolvePath(ask.id), serveHeaders(), RESOLVE_BODY);
    expect(r.status).toBe(401);
    const health = await send(s.port, "GET", "/api/health", { Host: `127.0.0.1:${s.port}` });
    expect(health.status).toBe(200);
  });

  test("the identity reaches no other mutation route", async () => {
    const s = await start(true);
    const ask = await seedAsk(s.repo);
    for (const path of [
      `/api/asks/${ask.id}/defer`,
      `/api/asks/${ask.id}/escalate`,
      "/api/driven-session",
      "/api/credentials/github",
    ]) {
      const r = await send(s.identityPort, "POST", path, serveHeaders(), {});
      expect(r.status).toBe(401);
    }
  });

  test("off-box GET still mints no cookie and never echoes the token", async () => {
    const s = await start(true);
    const r = await send(s.identityPort, "GET", "/api/health", serveHeaders());
    expect(r.setCookie).toBeUndefined();
    expect(r.body).not.toContain(TOKEN);
  });

  test("identity listener never bootstraps the cookie, whatever Host it claims; main port still does", async () => {
    // Serve passes the client's Host through, so a tailnet client can claim a
    // loopback Host on the Serve-facing listener. Bootstrap must not run there.
    const s = await start(true);
    for (const host of [
      `localhost:${s.identityPort}`,
      `127.0.0.1:${s.identityPort}`,
      "localhost",
    ]) {
      const plain = await send(s.identityPort, "GET", "/api/health", { Host: host });
      expect(plain.setCookie).toBeUndefined();
      expect(plain.body).not.toContain(TOKEN);
      const withToken = await send(s.identityPort, "GET", `/api/health?token=${TOKEN}`, {
        Host: host,
      });
      expect(withToken.setCookie).toBeUndefined();
    }
    // The main port's local bootstrap is unchanged.
    const local = await send(s.port, "GET", "/api/health", { Host: `127.0.0.1:${s.port}` });
    expect(String(local.setCookie)).toContain(TOKEN);
  });

  test("local boundary intact: token still works; loopback Host with a forged login does not", async () => {
    const s = await start(true);
    const a = await seedAsk(s.repo);
    const forged = await send(
      s.port,
      "POST",
      resolvePath(a.id),
      serveHeaders({ Host: `127.0.0.1:${s.port}`, Origin: undefined }),
      RESOLVE_BODY
    );
    expect(forged.status).toBe(401);
    const local = await send(
      s.port,
      "POST",
      resolvePath(a.id),
      { Host: `127.0.0.1:${s.port}`, "Content-Type": JSON_CT, Authorization: `Bearer ${TOKEN}` },
      RESOLVE_BODY
    );
    expect(local.status).toBe(200);
  });

  test("WS boundary intact: identity opens no socket; the token still does on both listeners", async () => {
    const s = await start(true);
    const registry = new DrivenSessionRegistry();
    const sessionId = "mt5618-ws-placeholder";
    registry.register(
      buildReconnectingDrivenSessionRecord({
        localId: sessionId,
        harnessSessionId: null,
        cwd: "/tmp",
        permissionMode: "default",
        taskId: null,
        minskySessionId: null,
        status: "unrecoverable",
        unrecoverableReason: "mt#5618 test placeholder — never spawned",
        driverGeneration: 0,
        startedAt: new Date().toISOString(),
      })
    );
    // Attached to BOTH servers, exactly as the daemon does: the HTTPS Serve
    // listener is retargeted at the identity listener and must keep the
    // token-authenticated WS path.
    const wsOptions = {
      token: TOKEN,
      allowedHosts: buildAllowedHosts(undefined, [NODE]),
      trustedHttpsOrigins: buildTrustedHttpsOriginSet([ORIGIN]),
      registry,
    };
    attachDrivenSessionWebSocket(s.server, wsOptions);
    attachDrivenSessionWebSocket(s.identityServer, wsOptions);
    const tryOpen = (port: number, extra: Record<string, string | undefined> = {}) =>
      new Promise<string>((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/api/driven-session/${sessionId}/ws`, {
          headers: serveHeaders({ "Content-Type": undefined, ...extra }),
        });
        ws.on("open", () => {
          ws.close();
          resolve("opened");
        });
        ws.on("unexpected-response", () => resolve("refused"));
        ws.on("error", () => resolve("refused"));
      });
    // Identity alone opens nothing on either listener (token required).
    expect(await tryOpen(s.port)).toBe("refused");
    expect(await tryOpen(s.identityPort)).toBe("refused");
    // A token-authenticated client on the retargeted HTTPS origin still connects.
    const bearer = { Authorization: `Bearer ${TOKEN}` };
    expect(await tryOpen(s.identityPort, bearer)).toBe("opened");
    expect(await tryOpen(s.port, bearer)).toBe("opened");
  });
});

describe("the server names who answered, and which way the answer came (mt#2898)", () => {
  const body = { responder: "someone-else", payload: { chosen: "yes" } };
  const token = { Authorization: `Bearer ${TOKEN}`, "Content-Type": JSON_CT };

  async function answered(t: Started, port: number, headers: Record<string, string>) {
    const ask = await seedAsk(t.repo);
    const res = await send(port, "POST", `/api/asks/${ask.id}/resolve`, headers, body);
    expect(res.status).toBe(200);
    return (await t.repo.getById(ask.id))?.response;
  }

  test("a name in the request is ignored: the local Cockpit answers as the operator", async () => {
    const t = await start(true);
    expect(await answered(t, t.port, { Host: "localhost", ...token })).toMatchObject({
      responder: "operator",
      answeredVia: "cockpit-local",
      payload: { chosen: "yes" },
    });
  });

  test("an answer admitted by the owner's sign-in is stored as coming from another device", async () => {
    const t = await start(true);
    expect(await answered(t, t.identityPort, serveHeaders())).toMatchObject({
      responder: "operator",
      answeredVia: "cockpit-remote",
    });
  });

  test("neither the identity listener nor a claimed login is enough when the token admits it", async () => {
    const t = await start(true);
    const viaListener = await answered(t, t.identityPort, { Host: "localhost", ...token });
    const withLogin = await answered(t, t.port, { Host: "localhost", ...token, [LOGIN]: OWNER });
    expect(viaListener?.answeredVia).toBe("cockpit-local");
    expect(withLogin?.answeredVia).toBe("cockpit-local");
  });
});

describe("identity listener test setup (mt#5785)", () => {
  const buildApp = (backendPort: number) =>
    createCockpitServer({
      overrideToken: TOKEN,
      overrideAskRepository: new FakeAskRepository(),
      extraAllowedHosts: [NODE],
      trustedHttpsOrigins: [ORIGIN],
      tailscaleIdentityApproval: { ownerLogin: OWNER, origin: ORIGIN, backendPort },
    });

  const portOf = (server: Server): number => {
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("unexpected address");
    return addr.port;
  };

  /** A port held by another listener for the rest of the test. */
  async function occupiedPort(): Promise<number> {
    const holder = createServer();
    const port = await listenOnLoopback(holder, 0);
    closers.push(() => closeServer(holder));
    return port;
  }

  /** A chooser that yields `unusable(main)` first, then asks the OS. */
  function failingFirst(unusable: (main: Server) => number) {
    const mains: Server[] = [];
    const choosePort = async (main: Server) => {
      mains.push(main);
      if (mains.length === 1) return unusable(main);
      const probe = createServer();
      const port = await listenOnLoopback(probe, 0);
      await closeServer(probe);
      return port;
    };
    return { mains, choosePort };
  }

  test("a choice equal to the main port is replaced by the next one", async () => {
    const { mains, choosePort } = failingFirst(portOf);
    const s = await startIdentityListeners({ buildApp, choosePort });
    closers.push(s.close);
    expect(mains.length).toBe(2);
    expect(mains[0]?.listening).toBe(false);
    expect(s.identityPort).not.toBe(s.port);
    expect(s.identityServer?.listening).toBe(true);
  });

  for (const listenWhenDisabled of [false, true]) {
    const enabled = !listenWhenDisabled;
    test(`a port held by another listener is retried (policy ${enabled ? "on" : "off"})`, async () => {
      const held = await occupiedPort();
      const { mains, choosePort } = failingFirst(() => held);
      const s = await startIdentityListeners({
        buildApp: enabled
          ? buildApp
          : () => createCockpitServer({ overrideToken: TOKEN, tailscaleIdentityApproval: null }),
        listenWhenDisabled,
        choosePort,
      });
      closers.push(s.close);
      expect(mains.length).toBe(2);
      expect(mains[0]?.listening).toBe(false);
      expect(s.identityPort).not.toBe(held);
      expect(s.identityServer?.listening).toBe(true);
    });
  }

  test("a port that stays occupied rejects with the bind error and leaves nothing open", async () => {
    const held = await occupiedPort();
    const mains: Server[] = [];
    await expect(
      startIdentityListeners({
        buildApp,
        choosePort: async (main) => {
          mains.push(main);
          return held;
        },
      })
    ).rejects.toMatchObject({ code: "EADDRINUSE" });
    expect(mains.length).toBe(MAX_IDENTITY_PORT_ATTEMPTS);
    expect(mains.map((m) => m.listening)).toEqual(mains.map(() => false));
  });

  test("a failure that is not a lost port is thrown at once, with the main server closed", async () => {
    const mains: Server[] = [];
    await expect(
      startIdentityListeners({
        buildApp: () => {
          throw new Error("app build failed");
        },
        choosePort: async (main) => {
          mains.push(main);
          return 1;
        },
      })
    ).rejects.toThrow("app build failed");
    expect(mains.map((m) => m.listening)).toEqual([false]);
  });
});
