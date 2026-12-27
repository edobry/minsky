/**
 * The pace route's authorization boundary, exercised through the REAL cockpit server (mt#6285):
 * route mounting, mutation auth, the dedicated identity listener and the public-deployment
 * carve-out all run together. The read is injected, so no local state is read, and every denial
 * asserts it never reached that injected function.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { request as httpRequest } from "http";
import type { PaceReadResult } from "@minsky/domain/capacity/pace-read-types";
import { CONDUCTOR_PACE_PATH, CONDUCTOR_PRIORITIES_PATH } from "./conductor-claude-reading";
import { createCockpitServer } from "./server";
import { startIdentityListeners } from "./tailscale-identity-listeners.test-helpers";

const TOKEN = "mt6285-test-token";
const NODE = "node.example.ts.net";
const ORIGIN = `https://${NODE}:9443`;
const OWNER = "owner@example.com";
const LOGIN = "Tailscale-User-Login";
const READ: PaceReadResult = { kind: "unknown", reason: "not-signed-in", assembledAt: 1_500 };

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

async function start(extra: Record<string, unknown> = {}) {
  let calls = 0;
  const { port, identityPort, close } = await startIdentityListeners({
    buildApp: (backendPort) =>
      createCockpitServer({
        overrideToken: TOKEN,
        extraAllowedHosts: [NODE],
        trustedHttpsOrigins: [ORIGIN],
        tailscaleIdentityApproval: { ownerLogin: OWNER, origin: ORIGIN, backendPort },
        overrideConductorPace: async () => {
          calls++;
          return READ;
        },
        ...extra,
      }),
  });
  closers.push(close);
  return { port, identityPort, calls: () => calls };
}

function post(
  port: number,
  path: string,
  headers: Record<string, string>,
  body: object = {}
): Promise<{ status: number; body: string; cacheControl: string | undefined }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path, method: "POST", headers }, (res) => {
      let data = "";
      res.on("data", (c: Buffer) => (data += c.toString()));
      res.on("end", () =>
        resolve({
          status: res.statusCode ?? 0,
          body: data,
          cacheControl: res.headers["cache-control"],
        })
      );
    });
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
}

const auth = { Authorization: `Bearer ${TOKEN}` };
const localHeaders = (port: number, extra: Record<string, string> = {}) => ({
  Host: `localhost:${port}`,
  Origin: `http://localhost:${port}`,
  "Content-Type": "application/json",
  ...extra,
});
const serveHeaders = (extra: Record<string, string> = {}) => ({
  Host: `${NODE}:9443`,
  Origin: ORIGIN,
  "Content-Type": "application/json",
  "Sec-Fetch-Site": "same-origin",
  "X-Forwarded-Proto": "https",
  [LOGIN]: OWNER,
  ...extra,
});

describe("Conductor pace read through the assembled server", () => {
  test("a local authorized request and the verified Serve owner get the read, uncached", async () => {
    const s = await start();
    for (const [port, headers] of [
      [s.port, localHeaders(s.port, auth)],
      [s.identityPort, serveHeaders()],
    ] as const) {
      const result = await post(port, CONDUCTOR_PACE_PATH, headers);
      // The injected read is an unknown one, which the route answers with 503 and its reason.
      expect(result.status).toBe(503);
      expect(JSON.parse(result.body)).toEqual(READ);
      expect(result.cacheControl).toBe("no-store");
    }
    expect(s.calls()).toBe(2);
  });

  test("nothing is read for a request with no credential, another origin, another login, a forged owner, an inexact path or a public deployment", async () => {
    const s = await start();
    const pub = await start({ isPublicDeployment: true });
    const path = CONDUCTOR_PACE_PATH;
    for (const [port, url, headers] of [
      [s.port, path, localHeaders(s.port)],
      [s.port, path, localHeaders(s.port, { ...auth, Origin: "http://localhost:9" })],
      [s.port, path, localHeaders(s.port, { ...auth, "X-Forwarded-For": "100.64.0.9" })],
      [s.port, path, serveHeaders(auth)],
      [s.identityPort, path, serveHeaders({ ...auth, [LOGIN]: "other@example.com" })],
      [s.identityPort, `${path}?account=another`, serveHeaders(auth)],
      [s.port, `${path}/`, localHeaders(s.port, auth)],
      [pub.port, path, localHeaders(pub.port, auth)],
    ] as const) {
      expect((await post(port, url, headers)).status).toBeGreaterThanOrEqual(400);
    }
    expect(s.calls()).toBe(0);
    expect(pub.calls()).toBe(0);
  });
});

describe("Conductor area preferences through the assembled server", () => {
  test("only the verified owner or an authenticated local browser can change the order", async () => {
    const projectId = "d06d3e3e-2287-4125-9df5-633a7d258ee6";
    const path = CONDUCTOR_PRIORITIES_PATH;
    const body = { action: "save", project: "example", expected: "before", order: ["web"] };
    let reads = 0;
    let writes = 0;
    const overrideAreaPriorities = {
      resolve: async (slug: string) => ({ kind: "resolved" as const, slug, projectId }),
      areas: async () => [{ key: "web", phase: "active" }],
      tasks: async () => [],
      store: {
        read: async () => {
          reads++;
          return { order: [], token: "before" };
        },
        save: async () => {
          writes++;
          return { order: body.order, token: "after" };
        },
      },
    };
    const s = await start({ overrideAreaPriorities });
    const pub = await start({ isPublicDeployment: true, overrideAreaPriorities });
    for (const [port, url, headers] of [
      [s.port, path, localHeaders(s.port)],
      [s.port, path, localHeaders(s.port, { ...auth, Origin: "http://localhost:9" })],
      [s.port, path, localHeaders(s.port, { ...auth, "X-Forwarded-For": "100.64.0.9" })],
      [s.port, path, serveHeaders(auth)],
      [s.identityPort, path, serveHeaders({ ...auth, [LOGIN]: "other@example.com" })],
      [s.identityPort, `${path}?project=other`, serveHeaders(auth)],
      [s.port, `${path}/`, localHeaders(s.port, auth)],
      [pub.port, path, localHeaders(pub.port, auth)],
    ] as const) {
      expect((await post(port, url, headers, body)).status).toBeGreaterThanOrEqual(400);
    }
    expect(reads).toBe(0);
    expect(writes).toBe(0);
    for (const [port, headers] of [
      [s.port, localHeaders(s.port, auth)],
      [s.identityPort, serveHeaders()],
    ] as const) {
      const result = await post(port, path, headers, body);
      expect(result.status).toBe(200);
      expect(JSON.parse(result.body)).toMatchObject({ token: "after", order: body.order });
      expect(result.cacheControl).toBe("no-store");
    }
    expect(writes).toBe(2);
  });
});
