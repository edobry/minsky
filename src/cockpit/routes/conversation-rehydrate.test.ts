/**
 * Tests for POST /api/conversations/:id/rehydrate (mt#4573).
 *
 * HARD sandbox constraint, mirroring `agent-focus.test.ts`: no test here ever
 * touches a real `~/.claude/projects/`. Every test injects a fake
 * `RehydrationFs` via the route's `fs` option, so the route never falls through
 * to `realRehydrationFs`.
 */
import { describe, test, expect, afterEach } from "bun:test";
import type { Server } from "http";
import type { AddressInfo } from "net";
import express from "express";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";

import { safeTruncate } from "@minsky/shared/safe-truncate";
import type { RehydrationFs } from "@minsky/domain/transcripts/transcript-rehydration";

import { mountConversationRehydrateRoutes } from "./conversation-rehydrate";

const CONVERSATION = "aaaaaaaa-0000-0000-0000-000000000001";
const HOME = "/fake-home";
const CWD = "/Users/dev/Projects/minsky";
/** The path the harness would read — both `/` and `.` encode to `-`. */
const EXPECTED_PATH = `${HOME}/.claude/projects/-Users-dev-Projects-minsky/${CONVERSATION}.jsonl`;

/**
 * Fake covering both queries the route path issues: the route's own cwd lookup
 * (`.limit()`) and `reconstructJsonl`'s line read (`.orderBy()`).
 */
function makeFakeDb(cwdRows: unknown[], lineRows: unknown[]): PostgresJsDatabase {
  const chain = {
    from: () => chain,
    where: () => chain,
    limit: () => Promise.resolve(cwdRows),
    orderBy: () => Promise.resolve(lineRows),
  };
  return { select: () => chain } as unknown as PostgresJsDatabase;
}

function makeFs(existing: Set<string>): RehydrationFs & { written: Map<string, string> } {
  const written = new Map<string, string>();
  return {
    written,
    exists: (p) => Promise.resolve(existing.has(p)),
    ensureDir: () => Promise.resolve(),
    writeNew: (p, c) => {
      written.set(p, c);
      return Promise.resolve();
    },
  };
}

/**
 * The one address this file listens on and requests.
 *
 * A listener with no host binds the wildcard address. On macOS the kernel can
 * then hand it a port number that another program already holds on 127.0.0.1,
 * and a request to `127.0.0.1:<port>` goes to that program, because its socket
 * is the more specific one. This test once parsed a stranger's `not found` that
 * way. Bound to 127.0.0.1 itself, the kernel never hands out a held port.
 */
const LOOPBACK = "127.0.0.1";

let server: Server | undefined;
afterEach(() => {
  server?.close();
  server = undefined;
});

async function listen(app: express.Express): Promise<AddressInfo> {
  const listening = await new Promise<Server>((resolve) => {
    const s = app.listen(0, LOOPBACK, () => resolve(s));
  });
  server = listening;
  const addr = listening.address();
  if (typeof addr !== "object" || addr === null) {
    throw new Error(`the test server has no address: ${String(addr)}`);
  }
  return addr;
}

/**
 * Parse a response as JSON, and when it is not JSON report what answered. The
 * route itself only sends JSON, so anything else is either Express's own page
 * (an unmatched path, an error before the route) or another listener's answer.
 * The headers and first bytes tell the two apart.
 */
async function readJson(
  res: Response,
  url: string,
  bound: AddressInfo
): Promise<Record<string, unknown>> {
  const text = await res.text();
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    const headers = [...res.headers].map(([k, v]) => `${k}: ${v}`).join("; ");
    throw new Error(
      `${url} did not answer with JSON, which the route never does: ` +
        `Express's own page or another listener answered. ` +
        `Test server bound ${bound.address} port ${bound.port} (${bound.family}). ` +
        `Got status ${res.status}, headers [${headers}], ` +
        `first bytes ${JSON.stringify(safeTruncate(text, 120, "head"))}.`
    );
  }
}

async function request(
  db: PostgresJsDatabase,
  fs: RehydrationFs,
  id = CONVERSATION
): Promise<{ status: number; body: Record<string, unknown>; bound: AddressInfo }> {
  const app = express();
  mountConversationRehydrateRoutes(app, { getDb: () => Promise.resolve(db), fs, home: HOME });
  const bound = await listen(app);

  const url = `http://${LOOPBACK}:${bound.port}/api/conversations/${id}/rehydrate`;
  const res = await fetch(url, { method: "POST" });
  return { status: res.status, body: await readJson(res, url, bound), bound };
}

describe("POST /api/conversations/:id/rehydrate (mt#4573)", () => {
  test("rebuilds the transcript when the file is gone", async () => {
    const db = makeFakeDb([{ cwd: CWD }], [{ line: { type: "user" } }]);
    const fs = makeFs(new Set());

    const { status, body } = await request(db, fs);

    expect(status).toBe(200);
    expect(body).toMatchObject({ status: "rehydrated", lineCount: 1 });
    // The path must be the harness's own encoding — both `/` and `.` → `-`.
    expect(body.path).toBe(EXPECTED_PATH);
    expect(fs.written.size).toBe(1);
  });

  test("reports already-present as 200 and writes nothing", async () => {
    // Success-shaped on purpose: the caller asked whether this conversation is
    // resumable, and it is. Treating it as a conflict would push a UI toward
    // offering a "force" that must never exist — an existing file is a LIVE
    // conversation the harness may be appending to.
    const path = EXPECTED_PATH;
    const db = makeFakeDb([{ cwd: CWD }], [{ line: { type: "user" } }]);
    const fs = makeFs(new Set([path]));

    const { status, body } = await request(db, fs);

    expect(status).toBe(200);
    expect(body).toEqual({ status: "already-present", path });
    expect(fs.written.size).toBe(0);
  });

  test("404s for a conversation that was never ingested", async () => {
    const { status } = await request(makeFakeDb([], []), makeFs(new Set()));
    expect(status).toBe(404);
  });

  test("422s when the conversation has no recorded cwd", async () => {
    // `claude --resume` keys its transcript directory off the cwd, so without
    // one there is no path to write to — and guessing would put the file
    // somewhere the harness never reads.
    const db = makeFakeDb([{ cwd: null }], [{ line: { type: "user" } }]);
    const fs = makeFs(new Set());

    const { status, body } = await request(db, fs);

    expect(status).toBe(422);
    expect(body.outcome).toBe("no-recorded-cwd");
    expect(fs.written.size).toBe(0);
  });

  test("422s when nothing was captured for the conversation", async () => {
    const db = makeFakeDb([{ cwd: CWD }], []);
    const fs = makeFs(new Set());

    const { status, body } = await request(db, fs);

    expect(status).toBe(422);
    expect(body).toEqual({ status: "nothing-captured" });
    expect(fs.written.size).toBe(0);
  });

  test("listens on 127.0.0.1 only, the address it requests", async () => {
    // A wildcard listener shares its port number with any program that holds
    // the same number on 127.0.0.1, and that program then gets the request.
    const { bound } = await request(makeFakeDb([], []), makeFs(new Set()));

    expect(bound.address).toBe(LOOPBACK);
    expect(bound.family).toBe("IPv4");
  });

  test("names what answered when a response is not JSON", async () => {
    const bound: AddressInfo = { address: LOOPBACK, family: "IPv4", port: 49152 };
    const stranger = new Response("not found", { status: 404, headers: { server: "stranger" } });

    const failure = await readJson(stranger, "http://127.0.0.1:49152/x", bound).then(
      () => null,
      (e: unknown) => (e instanceof Error ? e.message : String(e))
    );

    expect(failure).toContain("Test server bound 127.0.0.1 port 49152 (IPv4)");
    expect(failure).toContain("status 404");
    expect(failure).toContain("server: stranger");
    expect(failure).toContain('first bytes "not found"');
  });
});
