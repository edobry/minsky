/**
 * mt#5954: a hook event or chat ingest for a known folder starts no `git`
 * process and sends no `projects` query. The real identity and scope resolvers
 * run here; only their process, filesystem and database edges are fakes.
 */
import { describe, expect, test } from "bun:test";
import { PgDialect } from "drizzle-orm/pg-core";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { recordRunStateEvent } from "../conversation-run-state/repository";
import { resolveIngestProjectId } from "../transcripts/agent-transcript-ingest-service";
import {
  CWD_PROJECT_RETRY_MS,
  CWD_PROJECT_TTL_MS,
  createCwdProjectCache,
  type CwdProjectCache,
} from "./cwd-project-cache";
import { resolveProjectIdentity, type ProjectIdentityDeps } from "./identity";

/** A machine: which remote each folder has, and which projects have a row. */
function world(options: { maxEntries?: number } = {}) {
  const remotes = new Map<string, string>([
    ["/work/a", "https://github.com/acme/a.git"],
    ["/work/b", "https://github.com/acme/b.git"],
    ["/work/c", "https://github.com/acme/c.git"],
  ]);
  const rows = new Map<string, string>([
    ["acme/a", "uuid-a"],
    ["acme/b", "uuid-b"],
    ["acme/c", "uuid-c"],
  ]);
  const seen = { gitCalls: 0, queries: 0, written: [] as (string | undefined)[] };
  const state = { nowMs: 1_000_000, databaseDown: false };

  const identityDeps: ProjectIdentityDeps = {
    execSync: (_cmd, opts) => {
      seen.gitCalls++;
      const url = remotes.get(opts?.cwd ?? "");
      if (!url) throw new Error("not a git repository");
      return url;
    },
    existsSync: () => false,
    readFileSync: () => "",
    getEnvVar: () => undefined,
  };

  const db = {
    select: () => ({
      from: () => ({
        where: (condition: Parameters<PgDialect["sqlToQuery"]>[0]) => ({
          limit: async () => {
            seen.queries++;
            if (state.databaseDown) throw new Error("connection refused");
            const slug = String(new PgDialect().sqlToQuery(condition).params[0]);
            const id = rows.get(slug);
            return id ? [{ id }] : [];
          },
        }),
      }),
    }),
    insert: () => ({
      values: (value: { projectId?: string }) => ({
        onConflictDoUpdate: async () => {
          seen.written.push(value.projectId);
        },
      }),
    }),
  } as unknown as PostgresJsDatabase;

  const cache: CwdProjectCache = createCwdProjectCache({
    now: () => state.nowMs,
    resolveIdentity: (repoPath) => resolveProjectIdentity({ repoPath }, identityDeps),
    maxEntries: options.maxEntries,
  });

  const hookEvent = (cwd: string) =>
    recordRunStateEvent(
      db,
      { conversationId: "c1", eventName: "PreToolUse", observedAt: new Date(state.nowMs), cwd },
      cache
    );

  return { db, cache, seen, state, remotes, rows, hookEvent };
}

describe("remembering a folder's project (mt#5954)", () => {
  test("100 hook events from one folder make one git call and one project query", async () => {
    const w = world();

    for (let i = 0; i < 100; i++) await w.hookEvent("/work/a");

    expect(w.seen.gitCalls).toBe(1);
    expect(w.seen.queries).toBe(1);
    expect(w.seen.written).toEqual(Array(100).fill("uuid-a"));
  });

  test("events that arrive together share one lookup", async () => {
    const w = world();

    await Promise.all(Array.from({ length: 100 }, () => w.hookEvent("/work/a")));

    expect(w.seen.gitCalls).toBe(1);
    expect(w.seen.queries).toBe(1);
  });

  test("chat ingest and hook events share what is remembered", async () => {
    const w = world();

    await w.hookEvent("/work/a");
    const ingested = await resolveIngestProjectId("/work/a", w.db, w.cache);

    expect(ingested).toBe("uuid-a");
    expect(w.seen.gitCalls).toBe(1);
    expect(w.seen.queries).toBe(1);
  });

  test("a failed query is tried again after the retry time, not before", async () => {
    const w = world();
    w.state.databaseDown = true;
    await w.hookEvent("/work/a");

    w.state.databaseDown = false;
    w.state.nowMs += CWD_PROJECT_RETRY_MS - 1;
    await w.hookEvent("/work/a");
    expect(w.seen.queries).toBe(1);

    w.state.nowMs += 1;
    await w.hookEvent("/work/a");

    expect(w.seen.queries).toBe(2);
    expect(w.seen.written).toEqual([undefined, undefined, "uuid-a"]);
  });

  test("a folder with no identity, and a slug with no row, are tried again too", async () => {
    const w = world();
    w.rows.delete("acme/a");
    expect(await w.cache.projectIdFor("/work/a", w.db, "test")).toBeNull();
    expect(await w.cache.projectIdFor("/not-a-repo", w.db, "test")).toBeNull();

    w.rows.set("acme/a", "uuid-a");
    w.remotes.set("/not-a-repo", "https://github.com/acme/b.git");
    w.state.nowMs += CWD_PROJECT_RETRY_MS;

    expect(await w.cache.projectIdFor("/work/a", w.db, "test")).toBe("uuid-a");
    expect(await w.cache.projectIdFor("/not-a-repo", w.db, "test")).toBe("uuid-b");
  });

  test("two folders never get each other's project", async () => {
    const w = world();

    for (const cwd of ["/work/a", "/work/b", "/work/a", "/work/b"]) await w.hookEvent(cwd);

    expect(w.seen.written).toEqual(["uuid-a", "uuid-b", "uuid-a", "uuid-b"]);
    expect(w.seen.gitCalls).toBe(2);
  });

  test("a changed remote is picked up once the entry expires, however often it is read", async () => {
    const w = world();
    await w.hookEvent("/work/a");
    w.remotes.set("/work/a", "https://github.com/acme/b.git");

    w.state.nowMs += CWD_PROJECT_TTL_MS - 1;
    await w.hookEvent("/work/a");
    w.state.nowMs += 1;
    await w.hookEvent("/work/a");

    expect(w.seen.written).toEqual(["uuid-a", "uuid-a", "uuid-b"]);
  });

  test("past the size limit, the folder unused longest is forgotten", async () => {
    const w = world({ maxEntries: 2 });

    for (const cwd of ["/work/a", "/work/b", "/work/a", "/work/c"]) await w.hookEvent(cwd);
    expect(w.seen.gitCalls).toBe(3);

    await w.hookEvent("/work/a");
    expect(w.seen.gitCalls).toBe(3);

    await w.hookEvent("/work/b");
    expect(w.seen.gitCalls).toBe(4);
  });
});
