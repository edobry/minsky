/**
 * Tests for the GET /api/conversation/:agentSessionId/overview endpoint
 * (mt#2768 — conversation-keyed run overview, the reverse-join sibling of
 * `GET /api/agents/:id`).
 *
 * Covers the HTTP-layer contract: response structure for missing services
 * (503, via an EXPLICITLY injected `getDb: async () => null` override —
 * mt#3016, see below), and that the endpoint is registered ahead of the SPA
 * catch-all. Full reverse-join resolution (`pickBestWorkspaceLink`,
 * `buildWorkspaceOverview`) is covered by pure unit tests in
 * `session-detail.test.ts` and by live verification against a real database
 * (see the task's PR body).
 *
 * ## mt#3016 — explicit `getDb` injection, not ambient "no live db"
 *
 * `getContextInspectorDb()` (the real db getter this route falls back to
 * when no override is supplied) is a module-level singleton shared across
 * every test file in the same `bun test` process. Confirmed empirically
 * that `packages/domain/src/session-auto-task-creation.test.ts` running
 * first in the same process (its `beforeEach` calls
 * `@minsky/domain/configuration`'s equally global, equally un-reset
 * `initializeConfiguration()`, which still merges in the real user-level
 * `~/.config/minsky/config.yaml`) makes `getContextInspectorDb()` resolve a
 * REAL, non-null connection — flipping this endpoint's expected 503 to a
 * 404 (a genuine "conversation not found" result against the live
 * transcripts table, since this file's fake conversation ids have no
 * matching row). `startTestServer` below now defaults every test's server
 * to `overrideConversationLiveTail: { getDb: async () => null }` so this
 * file's behavior no longer depends on cross-file process state (see
 * `src/cockpit/widgets/task-list.test.ts`'s file-header docstring for the
 * full writeup).
 */
import { describe, test, expect, afterEach } from "bun:test";
import { createServer } from "http";
import type { Server } from "http";
import { createCockpitServer } from "./server";
import { drizzle } from "drizzle-orm/pg-proxy";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";

const TEST_TOKEN = "test-conversation-overview-token";

async function startTestServer(
  opts?: Parameters<typeof createCockpitServer>[0]
): Promise<{ url: string; close: () => Promise<void> }> {
  const app = createCockpitServer({
    overrideToken: TEST_TOKEN,
    overrideConversationLiveTail: { getDb: async () => null },
    ...opts,
  });
  const server: Server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("unexpected addr shape");
  const url = `http://127.0.0.1:${addr.port}`;
  const close = () =>
    new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  return { url, close };
}

describe("GET /api/conversation/:agentSessionId", () => {
  const closeList: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const close of closeList.splice(0)) {
      await close();
    }
  });

  async function server(opts?: Parameters<typeof createCockpitServer>[0]) {
    const s = await startTestServer(opts);
    closeList.push(s.close);
    return s.url;
  }

  describe("waiting-asks", () => {
    const id = "a29f3b63-4ac3-4232-ae0d-bfacd4c97201";
    const project = "3ac3d147-2b6f-4cf9-a52a-2b6e32d3c5fe";
    const path = `/api/conversation/${id}/waiting-asks`;

    test("reports an unavailable read separately from a verified zero", async () => {
      const url = await server();
      const res = await fetch(url + path, { signal: AbortSignal.timeout(5000) });
      expect(res.status).toBe(503);
      // A missing database must explain why the read failed, as the overview does.
      const body = (await res.json()) as { error: string };
      expect(body.error).toMatch(/^Ask status unavailable — \S/);
    });

    test("requires an existing transcript before it looks for a question", async () => {
      const reads: string[] = [];
      const db = drizzle(async (sql) => {
        reads.push(sql);
        return { rows: [] };
      }) as unknown as PostgresJsDatabase;
      const url = await server({ overrideConversationLiveTail: { getDb: async () => db } });
      const res = await fetch(url + path, { signal: AbortSignal.timeout(5000) });
      expect(res.status).toBe(404);
      expect(reads).toHaveLength(1);
      expect(reads[0]).toContain("agent_transcripts");
    });

    test.each([
      ["at filing", "true", null],
      ["on a later foreground wait", "false", "true"],
    ])(
      "uses the transcript identity %s and refreshes an answer without caching the overview",
      async (_case, atCreate, later) => {
        const filer = `com.anthropic.claude-code:conv:${id}`;
        const reads: unknown[][] = [];
        let answered = false;
        const db = drizzle(async (sql, params) => {
          if (sql.includes("agent_transcripts")) {
            expect(params).toContain(id);
            return { rows: [["claude_code", project]] };
          }
          reads.push(params);
          return {
            rows: answered
              ? []
              : [
                  [
                    "a1",
                    "ask#1",
                    "Tax",
                    "Per order?",
                    "operator",
                    filer,
                    project,
                    "direction.decide",
                    "suspended",
                    atCreate,
                    later,
                  ],
                ],
          };
        }) as unknown as PostgresJsDatabase;
        const url = await server({ overrideConversationLiveTail: { getDb: async () => db } });
        const read = () =>
          fetch(`${url}${path}?projectId=foreign&harness=codex`, {
            signal: AbortSignal.timeout(5000),
          });
        const res = await read();
        expect(res.status).toBe(200);
        expect(res.headers.get("cache-control")).toContain("no-store");
        expect(await res.json()).toEqual({
          asks: [
            {
              id: "a1",
              shortId: "ask#1",
              title: "Tax",
              question: "Per order?",
              routingTarget: "operator",
            },
          ],
          incomplete: false,
        });
        answered = true;
        expect(await (await read()).json()).toEqual({ asks: [], incomplete: false });
        expect(reads).toHaveLength(2);
        for (const params of reads)
          expect(params).toEqual(expect.arrayContaining([filer, project]));
      }
    );
  });

  test("returns a JSON 503 when the DB is unavailable (injected getDb: null)", async () => {
    const url = await server();
    const res = await fetch(`${url}/api/conversation/some-conversation-id/overview`);

    expect(res.status).toBe(503);
    const contentType = res.headers.get("content-type") ?? "";
    expect(contentType).toContain("application/json");
    const body = (await res.json()) as Record<string, unknown>;
    expect(typeof body.error).toBe("string");
  });

  test("endpoint is registered BEFORE the SPA catch-all (not swallowed by *)", async () => {
    const url = await server();
    // If unregistered, the SPA catch-all would return 404 with HTML or the
    // "bundle not built" JSON — neither is the 503 JSON contract above.
    const res = await fetch(`${url}/api/conversation/some-conversation-id/overview`);
    expect(res.status).not.toBe(404);
  });

  test("a URL-encoded conversation id is decoded server-side (no crash, still 503 on no-DB)", async () => {
    const url = await server();
    const res = await fetch(
      `${url}/api/conversation/${encodeURIComponent("weird id/with-slash-like-chars")}/overview`
    );
    // Encoded id round-trips through Express's :agentSessionId param without
    // erroring the handler — still degrades to the same no-DB 503 contract.
    expect(res.status).toBe(503);
  });
});
