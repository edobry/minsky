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
import { createCockpitServer } from "./server";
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
  port: number;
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
  const approval =
    identity === true
      ? { ownerLogin: OWNER, origin: ORIGIN }
      : identity === false
        ? null
        : identity;
  const app = createCockpitServer({
    overrideToken: TOKEN,
    overrideAskRepository: repo,
    extraAllowedHosts: [NODE],
    trustedHttpsOrigins: [ORIGIN],
    // Malformed blocks are passed deliberately to exercise the fail-closed path.
    tailscaleIdentityApproval: approval as TailscaleIdentityApprovalConfig | null,
    ...extra,
  });
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("unexpected address");
  const close = () =>
    new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  closers.push(close);
  return { server, port: addr.port, repo, close };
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
    const r = await send(s.port, "POST", resolvePath(ask.id), serveHeaders(), RESOLVE_BODY);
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
        s.port,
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
        s.port,
        "POST",
        resolvePath(ask.id),
        serveHeaders({ Origin: origin }),
        RESOLVE_BODY
      );
      expect([401, 403]).toContain(r.status);
    }
    const plainHttpServe = await send(
      s.port,
      "POST",
      resolvePath(ask.id),
      serveHeaders({ Host: `${NODE}:3737`, Origin: `http://${NODE}:3737` }),
      RESOLVE_BODY
    );
    expect(plainHttpServe.status).toBe(401);
    expect((await s.repo.getById(ask.id))?.state).toBe("suspended");
  });

  test("AT2: revoked (config removed) denies the same owner request", async () => {
    const s = await start(false);
    const ask = await seedAsk(s.repo);
    const r = await send(s.port, "POST", resolvePath(ask.id), serveHeaders(), RESOLVE_BODY);
    expect(r.status).toBe(401);
    expect((await s.repo.getById(ask.id))?.state).toBe("suspended");
  });

  test("a routable --host bind refuses the identity path even with valid config", async () => {
    const s = await start(true, { host: "192.0.2.10" });
    const ask = await seedAsk(s.repo);
    const r = await send(s.port, "POST", resolvePath(ask.id), serveHeaders(), RESOLVE_BODY);
    expect(r.status).toBe(401);
    expect((await s.repo.getById(ask.id))?.state).toBe("suspended");
  });

  test("a malformed block boots the daemon with the identity path disabled", async () => {
    const s = await start({ ownerLogin: OWNER, origin: ORIGIN, allowAll: true });
    const ask = await seedAsk(s.repo);
    const r = await send(s.port, "POST", resolvePath(ask.id), serveHeaders(), RESOLVE_BODY);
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
      const r = await send(s.port, "POST", path, serveHeaders(), {});
      expect(r.status).toBe(401);
    }
  });

  test("off-box GET still mints no cookie and never echoes the token", async () => {
    const s = await start(true);
    const r = await send(s.port, "GET", "/api/health", serveHeaders());
    expect(r.setCookie).toBeUndefined();
    expect(r.body).not.toContain(TOKEN);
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

  test("WS boundary intact: the owner identity cannot open a driven-session socket", async () => {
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
    attachDrivenSessionWebSocket(s.server, {
      token: TOKEN,
      allowedHosts: buildAllowedHosts(undefined, [NODE]),
      trustedHttpsOrigins: buildTrustedHttpsOriginSet([ORIGIN]),
      registry,
    });
    const outcome = await new Promise<string>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${s.port}/api/driven-session/${sessionId}/ws`, {
        headers: serveHeaders({ "Content-Type": undefined }),
      });
      ws.on("open", () => {
        ws.close();
        resolve("opened");
      });
      ws.on("unexpected-response", () => resolve("refused"));
      ws.on("error", () => resolve("refused"));
    });
    expect(outcome).toBe("refused");
  });
});
