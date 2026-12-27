/**
 * Tests for the DrizzleSessionRepository + createSessionProvider factory.
 *
 * These unit tests need no database: they cover the factory wiring, the
 * connection-independent methods, and that a failed query reaches the caller.
 * The SQL behavior (filters, ordering, pagination, CRUD) is NOT covered here,
 * and the session tests that use FakeSessionProvider run none of this class.
 * `scripts/smoke-session-crud.ts` runs it against a real Postgres, by hand.
 */
import { describe, test, expect, mock } from "bun:test";
import { PgDialect } from "drizzle-orm/pg-core";
import {
  createSessionProvider,
  DrizzleSessionRepository,
  type CreateSessionProviderDeps,
} from "./drizzle-session-repository";
import type { PersistenceProvider } from "../persistence/types";
import { FakeSessionProvider } from "./fake-session-provider";
import { FakeGitService } from "../git/fake-git-service";
import { attemptSessionAutoRepair } from "./session-auto-repair";
import { SessionAutoRepairProvider } from "./session-auto-repair-provider";

// Minimal stub for the PostgresJsDatabase handle. The factory only stores it
// on the repository; no query methods are invoked in these tests.
const stubDb = {} as never;

function makeProvider(): PersistenceProvider {
  return {
    getDatabaseConnection: mock(() => Promise.resolve(stubDb)),
  } as unknown as PersistenceProvider;
}

describe("createSessionProvider", () => {
  test("throws when no persistence dependency is provided", async () => {
    // eslint-disable-next-line custom/no-unwaited-async-factory -- rejection test: expect().rejects awaits the promise
    await expect(createSessionProvider()).rejects.toThrow(
      "Session provider unavailable: no persistence dependency provided"
    );
  });

  test("throws when the provider yields no database connection", async () => {
    const provider = {
      getDatabaseConnection: mock(() => Promise.resolve(null)),
    } as unknown as PersistenceProvider;
    // eslint-disable-next-line custom/no-unwaited-async-factory -- rejection test: expect().rejects awaits the promise
    await expect(createSessionProvider(undefined, provider)).rejects.toThrow(
      "returned no database connection"
    );
  });

  test("returns an auto-repair-wrapped provider exposing the full interface (raw provider)", async () => {
    const provider = makeProvider();
    const sessionProvider = await createSessionProvider(undefined, provider);

    expect(sessionProvider.constructor.name).toBe("SessionAutoRepairProvider");
    expect(typeof sessionProvider.listSessions).toBe("function");
    expect(typeof sessionProvider.getSession).toBe("function");
    expect(typeof sessionProvider.getSessionByTaskId).toBe("function");
    expect(typeof sessionProvider.addSession).toBe("function");
    expect(typeof sessionProvider.updateSession).toBe("function");
    expect(typeof sessionProvider.deleteSession).toBe("function");
    expect(typeof sessionProvider.getRepoPath).toBe("function");
    expect(typeof sessionProvider.getSessionWorkdir).toBe("function");
  });

  test("accepts the legacy CreateSessionProviderDeps wrapper", async () => {
    const provider = makeProvider();
    const deps: CreateSessionProviderDeps = {
      persistenceService: { isInitialized: () => true, getProvider: () => provider },
    };
    const sessionProvider = await createSessionProvider(undefined, deps);
    expect(sessionProvider.constructor.name).toBe("SessionAutoRepairProvider");
  });
});

describe("managed workspace repair", () => {
  const id = "18ef2903-8e13-46bf-aee9-b9bdae990317";

  test("a missing managed directory cannot be reconstructed from a legacy path", async () => {
    const sessionDB = new FakeSessionProvider();
    const gitService = new FakeGitService();
    const readGit = mock(async () => "");
    gitService.execInRepository = readGit;

    await expect(
      attemptSessionAutoRepair(id, {
        sessionDB,
        gitService,
        getSessionsBaseDir: () => "/state/sessions",
        isManaged: (_path, candidate) => candidate === id,
      })
    ).rejects.toThrow("managed");
    expect(readGit).not.toHaveBeenCalled();
    expect(await sessionDB.listSessions()).toEqual([]);
  });

  test("a refusal stays visible on repeated lookup through the provider", async () => {
    const db = new FakeSessionProvider();
    const provider = new SessionAutoRepairProvider(db, () => true);

    await expect(provider.getSessionByTaskId("mt#123")).rejects.toThrow("managed");
    await expect(provider.getSessionByTaskId("mt#123")).rejects.toThrow("managed");
    expect(await db.listSessions()).toEqual([]);
  });
});

describe("DrizzleSessionRepository", () => {
  test("implements the full SessionProviderInterface surface", () => {
    const repo = new DrizzleSessionRepository(stubDb);
    for (const method of [
      "listSessions",
      "getSession",
      "getSessionByTaskId",
      "addSession",
      "updateSession",
      "deleteSession",
      "getRepoPath",
      "getSessionWorkdir",
    ]) {
      expect(typeof (repo as unknown as Record<string, unknown>)[method]).toBe("function");
    }
  });

  test("resumes the stored physical checkout through its verified logical path", async () => {
    const resume = mock(async () => "/state/sessions/id");
    const repo = new DrizzleSessionRepository(stubDb, {
      resume,
      confirmRelease: async () => "ordinary",
    });

    const path = await repo.getRepoPath({ sessionId: "id", repoPath: "/mounted/repo" });

    expect(resume).toHaveBeenCalledWith("id", "/mounted/repo");
    expect(path).toBe("/state/sessions/id");
  });

  test("does not return an unverified fallback when a mount changed", async () => {
    const repo = new DrizzleSessionRepository(stubDb, {
      resume: async () => {
        throw new Error("changed mount");
      },
      confirmRelease: async () => "ordinary",
    });

    await expect(repo.getRepoPath({ sessionId: "id" })).rejects.toThrow("changed mount");
  });

  test("getRepoPath returns the record's repoPath when present", async () => {
    const repo = new DrizzleSessionRepository(stubDb);
    const path = await repo.getRepoPath({
      sessionId: "s1",
      repoPath: "/explicit/path",
    } as never);
    expect(path).toBe("/explicit/path");
  });

  test("getRepoPath derives <stateDir>/sessions/<id> when repoPath is absent", async () => {
    const repo = new DrizzleSessionRepository(stubDb);
    const path = await repo.getRepoPath({ sessionId: "s1" } as never);
    expect(path.endsWith("/sessions/s1")).toBe(true);
  });

  describe("deleteSession attachment teardown (mt#2284)", () => {
    /**
     * Chainable fake DB supporting `.delete(table).where(...).returning(...)`
     * for BOTH the `sessions` table (the deletion itself) and the
     * `presence_claims` table (the attachment-teardown call this test pins).
     * Each `.delete()` invocation is recorded so the test can assert exactly
     * how many delete statements ran without needing table-identity plumbing.
     */
    function makeFakeDb(sessionRowsReturned: Array<{ sessionId: string }>) {
      const deleteCalls: unknown[] = [];
      const db = {
        // mt#2967 PR #2140 R1: deleteSession now resolves the input via
        // resolveToCanonicalSessionId FIRST (an exact-match select probe)
        // before the delete itself. Mirror `sessionRowsReturned` here too —
        // "the session exists" and "the delete matches a row" are the same
        // condition for these tests.
        select: mock((_shape?: unknown) => ({
          from: () => ({
            where: () => ({
              limit: () => Promise.resolve(sessionRowsReturned),
            }),
          }),
        })),
        delete: mock((table: unknown) => {
          deleteCalls.push(table);
          return {
            where: () => ({
              returning: () => Promise.resolve(sessionRowsReturned),
            }),
          };
        }),
      };
      return { db, deleteCalls };
    }

    test("retains the row and attachments without a verified release", async () => {
      const { db, deleteCalls } = makeFakeDb([{ sessionId: "s1" }]);
      const confirmRelease = mock(async () => {
        throw new Error("still mounted");
      });
      const repo = new DrizzleSessionRepository(db as never, {
        resume: async () => undefined,
        confirmRelease,
      });

      await expect(repo.deleteSession("s1")).rejects.toThrow("still mounted");
      expect(confirmRelease).toHaveBeenCalledWith("s1");
      expect(deleteCalls).toEqual([]);
    });

    test("clears session attachment records after a successful deletion", async () => {
      const { db, deleteCalls } = makeFakeDb([{ sessionId: "s1" }]);
      const repo = new DrizzleSessionRepository(db as never);

      const deleted = await repo.deleteSession("s1");

      expect(deleted).toBe(true);
      // One delete for the sessions row itself, one for the attachment teardown.
      expect(deleteCalls.length).toBe(2);
    });

    test("does NOT attempt attachment teardown when the session was not found", async () => {
      const { db, deleteCalls } = makeFakeDb([]); // no rows returned => deleted === false
      const repo = new DrizzleSessionRepository(db as never);

      const deleted = await repo.deleteSession("missing-session");

      expect(deleted).toBe(false);
      // Only the (no-op) sessions delete attempt — no attachment teardown fired.
      expect(deleteCalls.length).toBe(1);
    });

    test("attachment teardown failure does not fail the session deletion (best-effort)", async () => {
      const deleteCalls: unknown[] = [];
      const db = {
        // mt#2967 PR #2140 R1: exact-match probe for the resolve-before-delete step.
        select: mock((_shape?: unknown) => ({
          from: () => ({
            where: () => ({
              limit: () => Promise.resolve([{ sessionId: "s1" }]),
            }),
          }),
        })),
        delete: mock((table: unknown) => {
          deleteCalls.push(table);
          if (deleteCalls.length === 1) {
            // First call: the sessions-table delete succeeds normally.
            return { where: () => ({ returning: () => Promise.resolve([{ sessionId: "s1" }]) }) };
          }
          // Second call: the attachment-teardown delete throws.
          throw new Error("boom");
        }),
      };
      const repo = new DrizzleSessionRepository(db as never);

      const deleted = await repo.deleteSession("s1");

      // The session deletion itself still reports success despite the
      // teardown failure — attachment tracking is best-effort.
      expect(deleted).toBe(true);
    });
  });
});

describe("DrizzleSessionRepository short-id lookup (mt#2967)", () => {
  const row = {
    sessionId: "6f9a3b10-1111-4a22-8888-abcdefabcdef",
    shortId: "ws#7",
    repoName: "r",
    repoUrl: "u",
    createdAt: new Date(0),
  };
  const dialect = new PgDialect();

  /**
   * A one-row db that honours each WHERE clause, so a read by the wrong id
   * finds nothing. `limit()` serves the two reads by session id; awaiting the
   * query directly serves the short-id candidate lookup.
   */
  const filteringDb = {
    select: () => ({
      from: () => ({
        where: (condition: unknown) => {
          const { params } = dialect.sqlToQuery(condition as never);
          return {
            limit: () => Promise.resolve(params.includes(row.sessionId) ? [row] : []),
            then: (resolve: (rows: unknown[]) => void) =>
              resolve(params.includes(row.shortId) ? [{ id: row.sessionId }] : []),
          };
        },
      }),
    }),
  };

  test("a short id that no session is named after resolves to the session carrying it", async () => {
    const repo = new DrizzleSessionRepository(filteringDb as never);

    const session = await repo.getSession(row.shortId);

    expect(session?.sessionId).toBe(row.sessionId);
  });
});

// mt#5650: preservation-flag write semantics, observed at the SQL layer via a
// capturing db stub (no live database). Proves the race fix structurally:
// the full-row updateSession never writes preserve_workspace unless the caller
// supplied it, and setPreserveWorkspace writes ONLY that column.
describe("DrizzleSessionRepository preserve_workspace writes (mt#5650)", () => {
  function makeCapturingRepo(existing: Record<string, unknown>) {
    const sets: Array<Record<string, unknown>> = [];
    const db = {
      update: () => ({
        set: (payload: Record<string, unknown>) => {
          sets.push(payload);
          return {
            where: () => ({
              returning: () => Promise.resolve([{ sessionId: "s1" }]),
              then: (resolve: (v: unknown) => void) => resolve(undefined),
            }),
          };
        },
      }),
    };
    const repo = new DrizzleSessionRepository(db as never);
    const internals = repo as unknown as Record<string, unknown>;
    internals.resolveToCanonicalSessionId = async (id: string) => id;
    internals.getSessionInternal = async () => ({
      sessionId: "s1",
      repoName: "r",
      repoUrl: "u",
      createdAt: "2026-12-21T00:00:00.000Z",
      ...existing,
    });
    return { repo, sets };
  }

  test("full-row updateSession does not write preserve_workspace (a stale read cannot erase it)", async () => {
    const { repo, sets } = makeCapturingRepo({});
    await repo.updateSession("s1", { lastActivityAt: "2026-12-21T01:00:00.000Z" });
    expect(sets).toHaveLength(1);
    expect("preserveWorkspace" in (sets[0] as object)).toBe(false);
  });

  test("updateSession writes preserve_workspace only when the caller supplies it", async () => {
    const { repo, sets } = makeCapturingRepo({});
    await repo.updateSession("s1", { preserveWorkspace: true });
    expect((sets[0] as { preserveWorkspace?: boolean }).preserveWorkspace).toBe(true);
  });

  test("setPreserveWorkspace is a single-column write", async () => {
    const { repo, sets } = makeCapturingRepo({});
    await repo.setPreserveWorkspace("s1", true);
    expect(sets).toEqual([{ preserveWorkspace: true }]);
  });
});

describe("DrizzleSessionRepository failed queries", () => {
  const failure = new Error("relation sessions is unreadable (test)");

  /**
   * A query builder on which every step chains. The first `succeeding` queries
   * answer with one matching id row; every later one fails.
   */
  function failingDb(succeeding = 0) {
    let queries = 0;
    function query() {
      const fails = ++queries > succeeding;
      const chain: Record<string, unknown> = {
        then: (resolve: (rows: unknown[]) => void, reject: (reason: Error) => void) =>
          fails ? reject(failure) : resolve([{ sessionId: "s1" }]),
      };
      for (const step of ["from", "where", "limit", "orderBy", "offset", "$dynamic"]) {
        chain[step] = () => chain;
      }
      return chain;
    }
    return { select: query } as never;
  }

  test("getSession rejects with the query's error instead of reporting no session", async () => {
    const repo = new DrizzleSessionRepository(failingDb());
    await expect(repo.getSession("s1")).rejects.toBe(failure);
  });

  test("getSession rejects when the record query fails after the id probe", async () => {
    const repo = new DrizzleSessionRepository(failingDb(1));
    await expect(repo.getSession("s1")).rejects.toBe(failure);
  });

  test("listSessions rejects with the query's error instead of returning no rows", async () => {
    const repo = new DrizzleSessionRepository(failingDb());
    await expect(repo.listSessions()).rejects.toBe(failure);
  });
});
