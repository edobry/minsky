/**
 * Server-level tests for which calls write a task presence claim (mt#5326).
 *
 * Exercises `MinskyMCPServer.writeTaskClaim` with a counting repo, so the
 * assertion is on the upsert the server actually issues, not on the policy
 * module in isolation (that is `presence-claim-policy.test.ts`).
 */
import { describe, test, expect, mock, beforeEach } from "bun:test";
import { setupTestMocks } from "../utils/test-utils/mocking";
import type { PresenceClaimRepository } from "@minsky/domain/presence/index";

const SPEC_PATCH = "tasks_spec_patch";
const STATUS_SET = "tasks_status_set";
const NOW = Date.parse("2026-12-17T12:00:00Z");
const FILER = "com.anthropic.claude-code:conv:filer";
const OTHER = "com.anthropic.claude-code:conv:other";

type WriteTaskClaim = (
  args: Record<string, unknown>,
  actorId: string,
  readsPresence?: boolean,
  toolName?: string,
  nowMs?: number
) => Promise<void>;

interface ServerInternals {
  writeTaskClaim: WriteTaskClaim;
  taskCreationLedger: { record(subjectId: string, actorId: string, createdAtMs: number): void };
}

async function serverWithCountingRepo() {
  const upsertMock = mock(async (_input: unknown) => ({
    id: "test-id",
    subjectKind: "task" as const,
    subjectId: "mt5326",
    actorId: OTHER,
    claimedAt: new Date(NOW).toISOString(),
    lastRefreshedAt: new Date(NOW).toISOString(),
  }));
  const fakeRepo: PresenceClaimRepository = {
    upsertClaim: upsertMock as unknown as PresenceClaimRepository["upsertClaim"],
    listClaims: mock(async () => []),
    reapStale: mock(async () => 0),
    listAllForKind: mock(async () => []),
    deleteBySubject: mock(async () => 0),
    deleteByIds: mock(async () => 0),
  };

  const { MinskyMCPServer } = await import("./server");
  const server = new MinskyMCPServer({
    name: "Test Server",
    version: "1.0.0",
    projectContext: { repositoryPath: "/mock/test-repo" },
  });
  server.setPresenceClaimRepository(fakeRepo);
  const internals = server as unknown as ServerInternals;
  return {
    upsertMock,
    ledger: internals.taskCreationLedger,
    write: internals.writeTaskClaim.bind(server) as WriteTaskClaim,
  };
}

describe("presence claim writes by tool effect (mt#5326)", () => {
  beforeEach(() => {
    setupTestMocks();
  });

  test.each(["tasks_get", "tasks_status_get", "tasks_spec_get"])(
    "%s writes no claim",
    async (toolName) => {
      const { upsertMock, write } = await serverWithCountingRepo();
      await write({ taskId: "mt#5326" }, OTHER, false, toolName, NOW);
      expect(upsertMock.mock.calls.length).toBe(0);
    }
  );

  test.each([STATUS_SET, SPEC_PATCH])("%s writes a claim", async (toolName) => {
    const { upsertMock, write } = await serverWithCountingRepo();
    await write({ taskId: "mt#5326" }, OTHER, false, toolName, NOW);
    expect(upsertMock.mock.calls.length).toBe(1);
  });

  test("the filer's spec patch right after create writes no claim", async () => {
    const { upsertMock, ledger, write } = await serverWithCountingRepo();
    ledger.record("mt5326", FILER, NOW - 7_000);
    await write({ taskId: "mt#5326" }, FILER, false, SPEC_PATCH, NOW);
    expect(upsertMock.mock.calls.length).toBe(0);
  });

  test("another actor's write on a just-created task still claims", async () => {
    const { upsertMock, ledger, write } = await serverWithCountingRepo();
    ledger.record("mt5326", FILER, NOW - 7_000);
    await write({ taskId: "mt#5326" }, OTHER, false, SPEC_PATCH, NOW);
    expect(upsertMock.mock.calls.length).toBe(1);
  });

  test("the ledger is keyed on the normalized subject id", async () => {
    const { upsertMock, ledger, write } = await serverWithCountingRepo();
    const { normalizeTaskSubjectId } = await import("@minsky/domain/presence/index");
    const subject = normalizeTaskSubjectId("mt#5326");
    expect(subject).not.toBeNull();
    ledger.record(subject as string, FILER, NOW - 7_000);
    await write({ task: "5326" }, FILER, false, SPEC_PATCH, NOW);
    expect(upsertMock.mock.calls.length).toBe(0);
  });
});
