/**
 * Server-level tests for which calls write a task presence claim (mt#5326).
 *
 * Every call goes through a real SDK client over an in-memory transport, so the
 * create-time ledger recording, the caller's resolved identity and the claim
 * write are all the server's own. The tools are stand-ins that return the
 * shapes the real commands return; the assertion is on the upserts the server
 * issues to an injected repository.
 *
 * Runs in its own process like every `src/mcp` suite (see CLAUDE.md §Tests).
 */
import { describe, test, expect, mock } from "bun:test";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { AGENT_ID_META_KEY } from "@minsky/domain/agent-identity/layer2";
import type { PresenceClaimRepository } from "@minsky/domain/presence/index";
import { createTestServer } from "./test-support/create-test-server";

const TASK = "mt#5326";
const FILER = "com.anthropic.claude-code:conv:1b2c3d4e-0000-4000-8000-0000000000a1";
const RECEIVER = "com.anthropic.claude-code:conv:1b2c3d4e-0000-4000-8000-0000000000b2";
const SPEC_PATCH = "tasks_spec_patch";

/** Tool names the stand-ins register under, with the result each returns. */
const STAND_IN_TOOLS: Record<string, (args: Record<string, unknown>) => unknown> = {
  "tasks.create": () => ({ success: true, taskId: TASK, task: { id: TASK } }),
  "tasks.spec.patch": () => ({ success: true }),
  "tasks.get": () => ({ success: true, task: { id: TASK } }),
  "tasks.status.get": () => ({ success: true }),
  "tasks.spec.get": () => ({ success: true }),
  "tasks.status.set": () => ({ success: true }),
  "tasks.analyze": () => ({ success: true, prompt: "..." }),
  "tasks.estimate": () => ({ success: true, prompt: "..." }),
  "tasks.decompose": () => ({ success: true, prompt: "..." }),
};

async function connectedServer() {
  const upserts: Array<{ subjectId: string; actorId: string }> = [];
  const upsertMock = mock(async (input: { subjectId: string; actorId: string }) => {
    upserts.push({ subjectId: input.subjectId, actorId: input.actorId });
    return {
      id: "claim",
      subjectKind: "task" as const,
      subjectId: input.subjectId,
      actorId: input.actorId,
      claimedAt: new Date().toISOString(),
      lastRefreshedAt: new Date().toISOString(),
    };
  });
  const repo: PresenceClaimRepository = {
    upsertClaim: upsertMock as unknown as PresenceClaimRepository["upsertClaim"],
    listClaims: mock(async () => []),
    reapStale: mock(async () => 0),
    listAllForKind: mock(async () => []),
    deleteBySubject: mock(async () => 0),
    deleteByIds: mock(async () => 0),
  };

  const server = createTestServer({
    name: "Test Server",
    version: "1.0.0",
    transportType: "stdio",
    projectContext: { repositoryPath: "/mock/test-repo" },
  });
  server.setPresenceClaimRepository(repo);
  for (const [name, handler] of Object.entries(STAND_IN_TOOLS)) {
    server.addTool({
      name,
      description: `stand-in for ${name}`,
      inputSchema: { type: "object", properties: {}, additionalProperties: true },
      handler: async (args: Record<string, unknown>) => handler(args),
    });
  }
  // `tasks.edit` previews unless `execute: true`, declared the way the real
  // command's schema emits it (asserted against production in the policy test).
  server.addTool({
    name: "tasks.edit",
    description: "stand-in for tasks.edit",
    inputSchema: {
      type: "object",
      properties: { execute: { type: "boolean", default: false } },
      additionalProperties: true,
    },
    handler: async () => ({ success: true }),
  });

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connectTransport(serverTransport);
  const client = new Client({ name: "claude-code", version: "1.0.0" });
  await client.connect(clientTransport);

  // The server starts the claim write before it responds, and does not wait for it. The test does,
  // also when the write decides that there is nothing to claim.
  const internals = server as unknown as { writeTaskClaim(...args: unknown[]): Promise<void> };
  const writeTaskClaim = internals.writeTaskClaim.bind(server);
  const writes: Promise<void>[] = [];
  internals.writeTaskClaim = (...args) => {
    const write = writeTaskClaim(...args);
    writes.push(write);
    return write;
  };

  /** Call a tool as `actorId` (declared), or undeclared when it is omitted. */
  async function call(name: string, args: Record<string, unknown>, actorId?: string) {
    const before = writes.length;
    await client.callTool({
      name,
      arguments: args,
      ...(actorId ? { _meta: { [AGENT_ID_META_KEY]: actorId } } : {}),
    });
    expect(writes.length).toBe(before + 1);
    await writes[before];
  }

  return {
    upserts,
    call,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

describe("presence claim writes through the MCP server (mt#5326)", () => {
  test.each([
    "tasks_get",
    "tasks_status_get",
    "tasks_spec_get",
    "tasks_analyze",
    "tasks_estimate",
    "tasks_decompose",
  ])("%s writes no claim", async (toolName) => {
    const { upserts, call, close } = await connectedServer();
    await call(toolName, { taskId: TASK }, RECEIVER);
    expect(upserts).toEqual([]);
    await close();
  });

  test.each(["tasks_status_set", SPEC_PATCH])("%s writes a claim", async (toolName) => {
    const { upserts, call, close } = await connectedServer();
    await call(toolName, { taskId: TASK }, RECEIVER);
    expect(upserts.map((u) => u.actorId)).toEqual([RECEIVER]);
    await close();
  });

  test("a tasks_edit preview claims nothing; the same edit with execute claims", async () => {
    const { upserts, call, close } = await connectedServer();
    await call("tasks_edit", { taskId: TASK, title: "x" }, RECEIVER);
    expect(upserts).toEqual([]);
    await call("tasks_edit", { taskId: TASK, title: "x", execute: true }, RECEIVER);
    expect(upserts.map((u) => u.actorId)).toEqual([RECEIVER]);
    await close();
  });

  test("an undeclared dryRun on a real status change still claims", async () => {
    const { upserts, call, close } = await connectedServer();
    await call("tasks_status_set", { taskId: TASK, status: "IN-PROGRESS", dryRun: true }, RECEIVER);
    expect(upserts.map((u) => u.actorId)).toEqual([RECEIVER]);
    await close();
  });

  test("handoff: the filer's patch after create claims nothing; the receiver's patch claims", async () => {
    const { upserts, call, close } = await connectedServer();

    await call("tasks_create", { title: "filed for someone else" }, FILER);
    await call(SPEC_PATCH, { taskId: TASK }, FILER);
    expect(upserts).toEqual([]);

    await call(SPEC_PATCH, { taskId: TASK }, RECEIVER);
    expect(upserts.map((u) => u.actorId)).toEqual([RECEIVER]);

    await close();
  });

  test("the filer's patch is NOT exempt without the create having gone through the server", async () => {
    const { upserts, call, close } = await connectedServer();
    await call(SPEC_PATCH, { taskId: TASK }, FILER);
    expect(upserts.map((u) => u.actorId)).toEqual([FILER]);
    await close();
  });

  test("undeclared callers sharing one fallback id: the second caller's patch still claims", async () => {
    // No declared identity, one connection: both calls resolve to the same
    // Layer-1 id, the situation of two Claude desktop Code tabs.
    const { upserts, call, close } = await connectedServer();
    await call("tasks_create", { title: "filed" });
    await call(SPEC_PATCH, { taskId: TASK });
    expect(upserts).toHaveLength(1);
    expect(upserts[0]?.actorId).not.toContain(":conv:");
    await close();
  });
});
