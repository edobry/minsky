/**
 * Tests for `session ps` / `session attached` (mt#2284).
 */
import { describe, test, expect, mock } from "bun:test";
import { createSessionPsCommand, createSessionAttachedCommand } from "./ps-command";
import type {
  PersistenceProvider,
  SqlCapablePersistenceProvider,
} from "@minsky/domain/persistence/types";
import { FakeSessionProvider } from "@minsky/domain/session/fake-session-provider";
import type { SessionCommandDependencies } from "./types";

const SESSIONS_DIR = "/mock/minsky/sessions";

function buildGetDeps(
  overrides: Partial<SessionCommandDependencies> = {}
): () => Promise<SessionCommandDependencies> {
  return async () => overrides as unknown as SessionCommandDependencies;
}

/** Chainable fake db matching the drizzle select/delete surface the presence repo uses. */
function makeFakeDb(rows: unknown[] = []) {
  const chain = {
    from: () => chain,
    where: () => chain,
    orderBy: () => Promise.resolve(rows),
    returning: () => Promise.resolve([]),
  };
  return {
    select: mock(() => chain),
    delete: mock(() => chain),
  };
}

function makeGetPersistenceProvider(db: unknown): () => PersistenceProvider | undefined {
  const sqlProvider = {
    getDatabaseConnection: mock(async () => db),
  } as unknown as SqlCapablePersistenceProvider;
  return () => sqlProvider as unknown as PersistenceProvider;
}

function liveRecord(sessionId: string) {
  return {
    sessionId,
    repoName: "minsky",
    repoUrl: "https://example.com/minsky",
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

type PsEntry = {
  sessionId: string;
  orphaned: boolean;
  liveProcesses: Array<{ pid: number }>;
  orphanLiveProcesses: Array<{ pid: number }>;
};

describe("createSessionPsCommand", () => {
  test("returns a warning and empty entries when no DB connection is available", async () => {
    const command = createSessionPsCommand(buildGetDeps(), undefined);
    const result = (await command.execute({}, {})) as {
      success: boolean;
      entries: unknown[];
      warning?: string;
    };

    expect(result.success).toBe(true);
    expect(result.entries).toEqual([]);
    expect(result.warning).toMatch(/No database connection/);
  });

  test("returns entries from buildSessionPsReport when a DB connection resolves", async () => {
    const db = makeFakeDb([]);
    const getPersistenceProvider = makeGetPersistenceProvider(db);
    const command = createSessionPsCommand(buildGetDeps(), getPersistenceProvider);

    const result = (await command.execute({}, {})) as { success: boolean; entries: unknown[] };

    expect(result.success).toBe(true);
    expect(Array.isArray(result.entries)).toBe(true);
  });

  test("filters entries by sessionId when provided", async () => {
    const db = makeFakeDb([]);
    const getPersistenceProvider = makeGetPersistenceProvider(db);
    const command = createSessionPsCommand(buildGetDeps(), getPersistenceProvider);

    const result = (await command.execute({ sessionId: "session-x" }, {})) as {
      success: boolean;
      entries: unknown[];
    };

    // No stored/live data exists for "session-x" in this fake, so filtering
    // yields an empty (not error) result.
    expect(result.success).toBe(true);
    expect(result.entries).toEqual([]);
  });

  test("runs the stale-attachment reaper when --reap is passed and reports the outcome", async () => {
    const db = makeFakeDb([]);
    const getPersistenceProvider = makeGetPersistenceProvider(db);
    const command = createSessionPsCommand(buildGetDeps(), getPersistenceProvider);

    const result = (await command.execute({ reap: true }, {})) as {
      success: boolean;
      reaped?: { reapedCount: number; skippedRemoteHostCount: number };
    };

    expect(result.success).toBe(true);
    expect(result.reaped).toEqual({ reapedCount: 0, skippedRemoteHostCount: 0 });
  });

  test("does not include a reaped field when --reap is not passed", async () => {
    const db = makeFakeDb([]);
    const getPersistenceProvider = makeGetPersistenceProvider(db);
    const command = createSessionPsCommand(buildGetDeps(), getPersistenceProvider);

    const result = (await command.execute({}, {})) as { reaped?: unknown };

    expect(result.reaped).toBeUndefined();
  });

  test("labels a cwd match as orphan when the session provider omits that id", async () => {
    const db = makeFakeDb([]);
    const sessionProvider = new FakeSessionProvider({ initialSessions: [] });
    const command = createSessionPsCommand(
      buildGetDeps({ sessionProvider }),
      makeGetPersistenceProvider(db),
      {
        sessionsDir: SESSIONS_DIR,
        directoryExists: () => true,
        lsofRunner: async () => `p24238\nfcwd\nn${SESSIONS_DIR}/gone-session/infra`,
      }
    );

    const result = (await command.execute({}, {})) as { success: boolean; entries: PsEntry[] };
    const entry = result.entries.find((row) => row.sessionId === "gone-session");

    expect(result.success).toBe(true);
    expect(entry?.orphaned).toBe(true);
    expect(entry?.liveProcesses).toEqual([]);
    expect(entry?.orphanLiveProcesses[0]?.pid).toBe(24238);
  });

  test("keeps a cwd match live when the session provider lists that id", async () => {
    const db = makeFakeDb([]);
    const sessionProvider = new FakeSessionProvider({
      initialSessions: [liveRecord("live-session")],
    });
    const command = createSessionPsCommand(
      buildGetDeps({ sessionProvider }),
      makeGetPersistenceProvider(db),
      {
        sessionsDir: SESSIONS_DIR,
        directoryExists: () => true,
        lsofRunner: async () => `p55\nfcwd\nn${SESSIONS_DIR}/live-session`,
      }
    );

    const result = (await command.execute({}, {})) as { success: boolean; entries: PsEntry[] };
    const entry = result.entries.find((row) => row.sessionId === "live-session");

    expect(entry?.orphaned).toBe(false);
    expect(entry?.liveProcesses[0]?.pid).toBe(55);
    expect(entry?.orphanLiveProcesses).toEqual([]);
  });

  test("does not treat a cwd match as live when listing session records fails", async () => {
    const db = makeFakeDb([]);
    const sessionProvider = new FakeSessionProvider({
      initialSessions: [liveRecord("live-session")],
    });
    sessionProvider.listSessions = async () => {
      throw new Error("session store unavailable");
    };
    const command = createSessionPsCommand(
      buildGetDeps({ sessionProvider }),
      makeGetPersistenceProvider(db),
      {
        sessionsDir: SESSIONS_DIR,
        directoryExists: () => true,
        lsofRunner: async () => `p55\nfcwd\nn${SESSIONS_DIR}/live-session`,
      }
    );

    const result = (await command.execute({}, {})) as {
      success: boolean;
      entries: PsEntry[];
      warning?: string;
    };
    const entry = result.entries.find((row) => row.sessionId === "live-session");

    expect(result.warning).toMatch(/session records/i);
    expect(entry?.orphaned).toBe(true);
    expect(entry?.liveProcesses).toEqual([]);
    expect(entry?.orphanLiveProcesses[0]?.pid).toBe(55);
  });

  test("command help names the orphan PID bucket", () => {
    const command = createSessionPsCommand(buildGetDeps(), undefined);
    const alias = createSessionAttachedCommand(buildGetDeps(), undefined);

    expect(command.description).toContain("orphanLiveProcesses");
    expect(alias.description).toContain("orphanLiveProcesses");
  });
});

describe("createSessionAttachedCommand", () => {
  test("is a thin alias sharing session.ps's execute behavior", async () => {
    const db = makeFakeDb([]);
    const getPersistenceProvider = makeGetPersistenceProvider(db);
    const command = createSessionAttachedCommand(buildGetDeps(), getPersistenceProvider);

    expect(command.id).toBe("session.attached");
    expect(command.name).toBe("attached");

    const result = (await command.execute({}, {})) as { success: boolean; entries: unknown[] };
    expect(result.success).toBe(true);
    expect(Array.isArray(result.entries)).toBe(true);
  });
});
