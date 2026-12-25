/**
 * Tests for mt#2284: writeSessionAttachment self-registration write path.
 *
 * Session-SCOPED (unlike writeTaskClaim, which is session-independent):
 * requires a resolvable session, either directly (args.session/sessionId) or
 * via args.task/taskId lookup — the same resolution priority as
 * writeAgentIdToSession. Mirrors the mt#2567 per-call-repo-fallback test
 * structure in presence-write-path.test.ts.
 */
import { describe, test, expect, mock } from "bun:test";
import { createTestServer } from "./test-support/create-test-server";

type WriteSessionAttachmentFn = (args: Record<string, unknown>, actorId: string) => Promise<void>;

function getWriteSessionAttachment(server: unknown): WriteSessionAttachmentFn {
  return (
    server as unknown as {
      writeSessionAttachment: WriteSessionAttachmentFn;
    }
  ).writeSessionAttachment.bind(server as object);
}

describe("writeSessionAttachment (mt#2284)", () => {
  test("upserts a session-grain claim when args.session is present directly", async () => {
    const mockRow = {
      id: "attach-1",
      subjectKind: "session",
      subjectId: "session-abc",
      actorId: "test-actor",
      ccConversationId: null as string | null,
      tty: null as string | null,
      host: null as string | null,
      sessionId: null as string | null,
      projectId: null as string | null,
      pid: null as number | null,
      entrypoint: null as string | null,
      terminalContext: null as Record<string, string> | null,
      claimedAt: new Date("2026-01-01T00:00:00Z"),
      lastRefreshedAt: new Date("2026-01-01T00:00:00Z"),
    };

    const returningMock = mock(async () => [mockRow]);
    const onConflictDoUpdateMock = mock(() => ({ returning: returningMock }));
    const valuesMock = mock((_v: Record<string, unknown>) => ({
      onConflictDoUpdate: onConflictDoUpdateMock,
    }));
    const insertMock = mock(() => ({ values: valuesMock }));

    const mockDb = {
      insert: insertMock,
      select: mock(() => undefined),
    };

    const getDatabaseConnectionMock = mock(async () => mockDb);

    const mockContainer = {
      has: (key: string) => key === "persistence",
      get: (_key: string) => ({ getDatabaseConnection: getDatabaseConnectionMock }),
    };

    const server = createTestServer({
      name: "Test Server",
      version: "1.0.0",
      projectContext: { repositoryPath: "/mock/test-repo" },
      container: mockContainer as any,
    });

    const writeSessionAttachment = getWriteSessionAttachment(server);

    await writeSessionAttachment({ session: "session-abc" }, "test-actor");

    expect(insertMock.mock.calls.length).toBe(1);
    expect(valuesMock.mock.calls.length).toBe(1);
    expect(returningMock.mock.calls.length).toBe(1);

    // The upsert payload carries subjectKind "session" and the resolved subjectId.
    const upsertValues = valuesMock.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(upsertValues.subjectKind).toBe("session");
    expect(upsertValues.subjectId).toBe("session-abc");
    expect(upsertValues.actorId).toBe("test-actor");
    expect(upsertValues.pid).toBe(process.ppid);
  });

  test("HTTP clears a prior parent stamp and adds a second actor without a PID", async () => {
    const prior = "previous-http-actor";
    const other = "new-http-actor";
    const direct = "direct-stdio-actor";
    const claims = new Map<string, number | null>([
      [prior, process.ppid],
      [direct, 4242],
    ]);
    const db = {
      insert: () => ({
        values: (row: { actorId: string; pid: number | null }) => ({
          onConflictDoUpdate: ({ set }: { set: { pid: number | null } }) => ({
            returning: async () => {
              const pid = claims.has(row.actorId) ? set.pid : row.pid;
              claims.set(row.actorId, pid);
              return [{ ...row, pid }];
            },
          }),
        }),
      }),
      select: mock(() => undefined),
    };
    const server = createTestServer({
      transportType: "http",
      projectContext: { repositoryPath: "/mock/test-repo" },
      container: {
        has: (key: string) => key === "persistence",
        get: () => ({ getDatabaseConnection: async () => db }),
      } as any,
    });
    const write = getWriteSessionAttachment(server);
    const workspace = { session: "shared-workspace" };

    try {
      await write(workspace, prior);
      await write(workspace, other);
    } finally {
      await server.close();
    }

    expect(claims.get(prior)).toBeNull();
    expect(claims.get(other)).toBeNull();
    expect(claims.get(direct)).toBe(4242);
  });

  /**
   * mt#3945: the attachment records the conversation `actorId` names.
   *
   * This writer is where the 199 populated `cc_conversation_id` rows came from,
   * and it read `CLAUDE_CODE_SESSION_ID` — captured at process spawn, never
   * re-read. It agreed with `actor_id` 88 times out of 88 only because both
   * were stale from that same spawn; mt#3900 made `actor_id` live and left this
   * one frozen, so the two were about to diverge on the first `/clear`.
   */
  test("the attachment carries the conversation the actorId names (mt#3945)", async () => {
    const CONVERSATION_ID = "8f3a2d1b-4c5e-4a6f-9b7c-0d1e2f3a4b5c";

    const returningMock = mock(async () => [{ id: "attach-3945" }]);
    const onConflictDoUpdateMock = mock(() => ({ returning: returningMock }));
    const valuesMock = mock((_v: Record<string, unknown>) => ({
      onConflictDoUpdate: onConflictDoUpdateMock,
    }));
    const insertMock = mock(() => ({ values: valuesMock }));

    const mockContainer = {
      has: (key: string) => key === "persistence",
      get: (_key: string) => ({
        getDatabaseConnection: mock(async () => ({
          insert: insertMock,
          select: mock(() => undefined),
        })),
      }),
    };

    const server = createTestServer({
      name: "Test Server",
      version: "1.0.0",
      projectContext: { repositoryPath: "/mock/test-repo" },
      container: mockContainer as any,
    });

    await getWriteSessionAttachment(server)(
      { session: "session-3945" },
      `com.anthropic.claude-code:conv:${CONVERSATION_ID}`
    );

    // Asserted against the actorId's own segment, so the expectation holds
    // whatever CLAUDE_CODE_SESSION_ID the test runner inherited — which is
    // exactly the property the fix adds.
    const upsertValues = valuesMock.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(upsertValues.ccConversationId).toBe(CONVERSATION_ID);
  });

  test("resolves the session via task lookup when args.session is absent", async () => {
    const RESOLVED_SESSION_ID = "session-from-task";
    const mockRow = {
      id: "attach-2",
      subjectKind: "session",
      subjectId: RESOLVED_SESSION_ID,
      actorId: "test-actor",
      ccConversationId: null as string | null,
      tty: null as string | null,
      host: null as string | null,
      sessionId: null as string | null,
      projectId: null as string | null,
      pid: null as number | null,
      entrypoint: null as string | null,
      terminalContext: null as Record<string, string> | null,
      claimedAt: new Date("2026-01-01T00:00:00Z"),
      lastRefreshedAt: new Date("2026-01-01T00:00:00Z"),
    };

    const returningMock = mock(async () => [mockRow]);
    const onConflictDoUpdateMock = mock(() => ({ returning: returningMock }));
    const valuesMock = mock((_v: Record<string, unknown>) => ({
      onConflictDoUpdate: onConflictDoUpdateMock,
    }));
    const insertMock = mock(() => ({ values: valuesMock }));
    const mockDb = { insert: insertMock, select: mock(() => undefined) };
    const getDatabaseConnectionMock = mock(async () => mockDb);

    const getSessionByTaskIdMock = mock(async () => ({ sessionId: RESOLVED_SESSION_ID }));

    const mockContainer = {
      has: (key: string) => key === "persistence" || key === "sessionProvider",
      get: (key: string) => {
        if (key === "sessionProvider") {
          return { getSessionByTaskId: getSessionByTaskIdMock };
        }
        return { getDatabaseConnection: getDatabaseConnectionMock };
      },
    };

    const server = createTestServer({
      name: "Test Server",
      version: "1.0.0",
      projectContext: { repositoryPath: "/mock/test-repo" },
      container: mockContainer as any,
    });

    const writeSessionAttachment = getWriteSessionAttachment(server);

    await writeSessionAttachment({ task: "mt#2284" }, "test-actor");

    expect(getSessionByTaskIdMock.mock.calls.length).toBe(1);
    expect(insertMock.mock.calls.length).toBe(1);
    const upsertValues = valuesMock.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(upsertValues.subjectId).toBe(RESOLVED_SESSION_ID);
  });

  test("no-ops when neither session nor task can be resolved", async () => {
    const insertMock = mock(() => ({ values: mock() }));
    const mockContainer = {
      has: (key: string) => key === "persistence",
      get: (_key: string) => ({
        getDatabaseConnection: mock(async () => ({ insert: insertMock })),
      }),
    };

    const server = createTestServer({
      name: "Test Server",
      version: "1.0.0",
      projectContext: { repositoryPath: "/mock/test-repo" },
      container: mockContainer as any,
    });

    const writeSessionAttachment = getWriteSessionAttachment(server);

    await writeSessionAttachment({}, "test-actor");

    expect(insertMock.mock.calls.length).toBe(0);
  });
});
