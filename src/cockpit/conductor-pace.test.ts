/**
 * Tests for the Conductor pace route (mt#6285). Made-up values only.
 */
import { describe, expect, test } from "bun:test";
import { buildPaceRead } from "@minsky/domain/capacity/pace-read";
import type { PaceReadResult } from "@minsky/domain/capacity/pace-read-types";
import {
  CONDUCTOR_CLAUDE_READING_PATH,
  CONDUCTOR_PACE_PATH,
  type ConductorAccessRequest,
} from "./conductor-claude-reading";
import { createConductorPaceHandler } from "./conductor-pace";

const MAIN_PORT = 3737;
const NOW = Date.parse("2026-03-10T12:00:00Z");
const NO_STORE = "no-store";
const DENIED = { status: "denied" };

function localReq(over: Partial<ConductorAccessRequest> = {}): ConductorAccessRequest {
  return {
    method: "POST",
    path: CONDUCTOR_PACE_PATH,
    originalUrl: CONDUCTOR_PACE_PATH,
    headers: {
      host: `localhost:${MAIN_PORT}`,
      origin: `http://localhost:${MAIN_PORT}`,
      "content-type": "application/json",
    },
    socket: { remoteAddress: "127.0.0.1", localAddress: "127.0.0.1", localPort: MAIN_PORT },
    ...over,
  };
}

function response() {
  const seen: { status?: number; body?: unknown; headers: Record<string, string> } = {
    headers: {},
  };
  return {
    seen,
    res: {
      setHeader: (name: string, value: string) => (seen.headers[name] = value),
      status: (code: number) => (seen.status = code),
      json: (body: unknown) => (seen.body = body),
    },
  };
}

const PAYLOAD = buildPaceRead({
  now: NOW,
  plans: [],
  weekly: [],
  recent: [],
  fableShare: null,
  promotionEvents: [],
});

async function call(
  req: ConductorAccessRequest,
  read: (now: number) => Promise<PaceReadResult> = async () => PAYLOAD
) {
  let reads = 0;
  const handler = createConductorPaceHandler({
    mainPort: MAIN_PORT,
    identityPolicy: null,
    now: () => NOW,
    read: (now) => {
      reads++;
      return read(now);
    },
  });
  const { seen, res } = response();
  await handler(req, res);
  return { ...seen, reads: () => reads };
}

describe("POST /api/conductor/pace", () => {
  test("serves the read to a direct local request, uncached", async () => {
    const out = await call(localReq());
    expect(out.status).toBe(200);
    expect(out.body).toEqual(PAYLOAD);
    expect(out.headers["Cache-Control"]).toBe(NO_STORE);
    expect(out.reads()).toBe(1);
  });

  test("refuses a request from another origin before anything is read", async () => {
    const base = localReq();
    const out = await call({
      ...base,
      headers: { ...base.headers, origin: "http://evil.example" },
    });
    expect([out.status, out.body]).toEqual([403, DENIED]);
    expect(out.headers["Cache-Control"]).toBe(NO_STORE);
    expect(out.reads()).toBe(0);
  });

  test("refuses a proxied request, a GET and a request for another path", async () => {
    const base = localReq();
    const proxied = { ...base, headers: { ...base.headers, "x-forwarded-for": "1.2.3.4" } };
    const other = {
      path: CONDUCTOR_CLAUDE_READING_PATH,
      originalUrl: CONDUCTOR_CLAUDE_READING_PATH,
    };
    for (const req of [proxied, localReq({ method: "GET" }), localReq(other)]) {
      const out = await call(req);
      expect([out.status, out.body, out.reads()]).toEqual([403, DENIED, 0]);
    }
  });

  test("answers 503 with the reason when no account is signed in", async () => {
    const unknown: PaceReadResult = { kind: "unknown", reason: "not-signed-in", assembledAt: NOW };
    const out = await call(localReq(), async () => unknown);
    expect([out.status, out.body]).toEqual([503, unknown]);
  });

  test("a failed read is one fixed reason, with none of the error's text", async () => {
    const out = await call(localReq(), async () => {
      throw new Error("/private/path/promotions.sqlite: EACCES");
    });
    expect(out.status).toBe(503);
    expect(out.body).toEqual({ kind: "unknown", reason: "store-unavailable", assembledAt: NOW });
    expect(JSON.stringify(out.body)).not.toContain("private");
  });
});
