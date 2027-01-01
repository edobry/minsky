import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import type { PersistenceProvider } from "@minsky/domain/persistence/types";
import { projectsTable } from "@minsky/domain/storage/schemas/projects-schema";
import { FakeSessionProvider } from "@minsky/domain/session/fake-session-provider";
import { SessionStatus } from "@minsky/domain/session/types";
import { createSessionListCommand } from "../adapters/shared/commands/session/basic-commands";
import type { SessionCommandDependencies } from "../adapters/shared/commands/session/types";
import { createPartialMock } from "../utils/test-utils/mocking";
import {
  createListProofServer,
  createProofServer,
  identityCommand,
  NEW_LIST,
  OLD_LIST,
} from "./test-support/workspace-rename-proof";
import { toClaudeDesktopName } from "./tool-name";

const ID = "9ec64ad1-04de-4cfe-bb64-cf1cd8fa1b23";
const TASK = "mt#17";
const PROJECT = "3253e91e-5e34-4b7a-923e-1236c5e4e2b3";
const SECOND_ID = "1b92c132-37ff-418f-a23c-e00c60e80263";
const AT = "2026-01-01T00:00:00.000Z";

function listFixture() {
  const row = {
    sessionId: ID,
    repoName: "project",
    repoUrl: "https://example.org/team/project.git",
    createdAt: AT,
    lastActivityAt: AT,
    status: SessionStatus.CREATED,
    taskId: TASK,
  };
  const sessionProvider = new FakeSessionProvider({
    initialSessions: [row, { ...row, sessionId: SECOND_ID, taskId: "mt#18", projectId: PROJECT }],
  });
  const projectReads: unknown[] = [];
  const persistence = createPartialMock<PersistenceProvider>({
    getDatabaseConnection: async () => ({
      select: () => ({
        from: (table: unknown) => ({
          where: (condition: unknown) => {
            const projects = table === projectsTable;
            if (projects) projectReads.push(condition);
            return {
              limit: async () => (projects ? [{ id: PROJECT }] : []),
              orderBy: async () => [],
            };
          },
        }),
      }),
    }),
  });
  const calls: Record<string, unknown>[] = [];
  const command = createSessionListCommand(
    async () => createPartialMock<SessionCommandDependencies>({ sessionProvider }),
    () => persistence
  );
  return {
    projectReads,
    calls,
    operation: {
      ...command,
      execute: async (...args: Parameters<typeof command.execute>) => {
        calls.push(args[0]);
        return command.execute(...args);
      },
    },
  };
}

async function connected<T>(
  server: ReturnType<typeof createProofServer>["server"],
  run: (client: Client) => Promise<T>,
  name = "test-client"
): Promise<T> {
  const [local, remote] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name, version: "1.0.0" });
  try {
    await server.connectTransport(remote);
    await client.connect(local);
    return await run(client);
  } finally {
    await client.close();
    await server.close();
  }
}

const wireText = z.object({
  content: z.tuple([z.object({ type: z.literal("text"), text: z.string() })]).rest(z.unknown()),
});

function payload(response: unknown): unknown {
  const result = wireText.parse(response);
  return JSON.parse(result.content[0].text);
}

function listServer(listing?: typeof OLD_LIST | typeof NEW_LIST) {
  const fixture = listFixture();
  return { ...fixture, ...createListProofServer(fixture.operation, listing) };
}

describe("Workspace list compatibility", () => {
  test("all spellings return the old list and execute the same operation once per call", async () => {
    const { server, calls } = listServer();

    await connected(server, async (client) => {
      const read = (name: string) => client.callTool({ name, arguments: { task: TASK } });
      const expected = await read(OLD_LIST);
      expect(expected.isError).not.toBe(true);
      expect(payload(expected)).toMatchObject({
        success: true,
        sessions: [{ sessionId: ID, taskId: TASK }],
      });
      expect(calls).toHaveLength(1);
      for (const name of [toClaudeDesktopName(OLD_LIST), NEW_LIST, toClaudeDesktopName(NEW_LIST)]) {
        const before = calls.length;
        expect(await read(name)).toEqual(expected);
        expect(calls).toHaveLength(before + 1);
      }
    });
  });

  test("an old client works across upgrade and rollback without retrying a failed call", async () => {
    // Old clients can refresh their allowlist before every call, even during rollback.
    async function rediscover(client: Client) {
      const { tools } = await client.listTools();
      const [entry] = tools;
      expect(tools).toHaveLength(1);
      if (!entry || ![OLD_LIST, toClaudeDesktopName(OLD_LIST)].includes(entry.name)) {
        throw new Error("Legacy list missing from discovery");
      }
      return client.callTool({ name: entry.name, arguments: { task: TASK } });
    }

    async function legacy() {
      const { server, register } = createProofServer();
      const { operation, calls } = listFixture();
      register(operation);
      return connected(server, async (client) => {
        const result = await rediscover(client);
        await expect(
          client.callTool({ name: "workspace_list", arguments: { task: TASK } })
        ).rejects.toThrow("not found");
        expect(calls).toHaveLength(1);
        return result;
      });
    }

    const baseline = await legacy();
    const { server, calls } = listServer();
    await connected(server, async (client) => {
      expect(await rediscover(client)).toEqual(baseline);
      expect(calls).toHaveLength(1);
    });
    expect(await legacy()).toEqual(baseline);
  });

  test("one object backs four keys and only one spelling is listed to each client", async () => {
    // The inventory runs all eight forced client modes in its own process.
    // Here a client uses the actual configured mode to refresh and call.
    const previous = process.env.MINSKY_MCP_TOOL_NAMES;
    for (const listing of [OLD_LIST, NEW_LIST] as const) {
      const { server, calls } = listServer(listing);
      const tools = server.getTools();
      const target = tools.get(NEW_LIST);
      if (!target) throw new Error(`Missing canonical tool ${NEW_LIST}`);
      expect(target.name).toBe(listing);
      for (const key of [OLD_LIST, "session_list", NEW_LIST, "workspace_list"]) {
        expect(tools.get(key)).toBe(target);
      }
      await connected(server, async (client) => {
        const result = await client.listTools();
        expect(process.env.MINSKY_MCP_TOOL_NAMES === previous).toBe(true);
        expect(result.tools).toHaveLength(1);
        const [entry] = result.tools;
        if (!entry) throw new Error("Missing advertised list");
        expect([listing, toClaudeDesktopName(listing)]).toContain(entry.name);
        expect(calls).toHaveLength(0);
        const reply = await client.callTool({ name: entry.name, arguments: { task: TASK } });
        expect(payload(reply)).toMatchObject({ success: true, sessions: [{ sessionId: ID }] });
        expect(calls).toHaveLength(1);
      });
    }
  });

  test("the project selector scopes the list while a task filter finds unstamped rows", async () => {
    const { server, calls, projectReads } = listServer();
    await connected(server, async (client) => {
      for (const name of [OLD_LIST, "workspace_list"]) {
        const before = projectReads.length;
        const list = async (args: Record<string, unknown>) =>
          payload(await client.callTool({ name, arguments: args }));
        expect(await list({ repo: "team/project" })).toMatchObject({
          projectScope: { kind: "scoped", source: "repo-slug", projectId: PROJECT },
          sessions: [{ sessionId: SECOND_ID, taskId: "mt#18" }],
        });
        expect(projectReads).toHaveLength(before + 1);
        const workspace = "/mock/another-project";
        expect(await list({ task: TASK, workspace })).toMatchObject({
          sessions: [{ sessionId: ID, taskId: TASK }],
        });
        expect(calls.at(-1)).toMatchObject({ workspace, task: TASK });
        expect(calls.at(-1)).not.toHaveProperty("workspaceId");
        expect(calls.at(-1)).not.toHaveProperty("sessionId");
        expect(await list({ task: "mt#19" })).toMatchObject({ success: true, sessions: [] });
        expect(await list({ allProjects: true, offset: 1, limit: 1 })).toMatchObject({
          sessions: [expect.objectContaining({ sessionId: expect.any(String) })],
        });
        expect(projectReads).toHaveLength(before + 1);
      }
      expect(calls).toHaveLength(8);
    });
  });

  test("collisions and invalid names fail before the first registry write", async () => {
    const { server, register, operation, calls } = listServer();
    try {
      register({ ...operation, id: "workspace.info" });
      const before = [...server.getTools()];
      for (const [candidate, aliases] of [
        [OLD_LIST, []],
        ["session_list", []],
        [NEW_LIST, []],
        ["workspace_list", []],
        ["workspace.other", ["session.other", "workspace.info"]],
        ["workspace.other", ["session.other", "session_list"]],
        ["workspace.other", ["workspace_other"]],
        ["workspace.other", ["session.other", "session_other"]],
        ["workspace.other", ["bad alias"]],
        ["", []],
        ["x".repeat(65), []],
      ] as const) {
        expect(() => register({ ...operation, id: candidate }, aliases)).toThrow(
          /collision|Invalid tool name/
        );
        expect([...server.getTools()]).toEqual(before);
        for (const [key, tool] of before) expect(server.getTools().get(key)).toBe(tool);
      }
      expect(calls).toHaveLength(0);
    } finally {
      await server.close();
    }
  });
});

// List's workspace argument is a path. Model the separate ID contract with
// an inert reader, so a rejected request can never reach a real operation.
function readerFixture() {
  const calls: string[] = [];
  const { server, register } = createProofServer();
  const command = identityCommand(
    [
      { sessionId: ID, shortId: "ws#4", taskId: TASK },
      { sessionId: SECOND_ID, shortId: "ws#5", taskId: "mt#18" },
      // The shared prefix exercises ambiguity even when the other ID is exact.
      { sessionId: "1b92c132-55b7-4f17-a0ab-49d40bde9c88", shortId: "ws#7", taskId: "mt#20" },
      { sessionId: "legacy-clone", shortId: "ws#6", taskId: "mt#19" },
    ],
    (id) => calls.push(id)
  );
  register(command, ["session.lookup"]);
  return { server, calls };
}

describe("Declared workspace selectors", () => {
  test("both optional ID fields are listed and the response preserves the legacy field", async () => {
    const { server, calls } = readerFixture();
    await connected(server, async (client) => {
      const { tools } = await client.listTools();
      expect(tools).toHaveLength(1);
      const schema = tools[0]?.inputSchema;
      expect(Object.keys(schema?.properties ?? {}).sort()).toEqual([
        "sessionId",
        "task",
        "workspaceId",
      ]);
      expect(schema?.required ?? []).toEqual([]);
      const result = await client.callTool({
        name: "workspace_lookup",
        arguments: { workspaceId: ID },
      });
      expect(payload(result)).toEqual({
        success: true,
        session: { sessionId: ID, workspaceId: ID, taskId: TASK },
      });
      expect(calls).toEqual([ID]);
    });
  });

  test("task, legacy IDs and equal pairs target one record, including a literal name", async () => {
    const WORKSPACE_LOOKUP = "workspace.lookup";
    const { server, calls } = readerFixture();
    await connected(server, async (client) => {
      for (const [name, args, target] of [
        ["session.lookup", { task: TASK }, ID],
        ["session_lookup", { sessionId: ID }, ID],
        [WORKSPACE_LOOKUP, { workspaceId: ID, sessionId: ID, task: TASK }, ID],
        ["workspace_lookup", { workspaceId: "ws#5" }, SECOND_ID],
        ["session_lookup", { workspaceId: "ws#4", sessionId: ID }, ID],
        [WORKSPACE_LOOKUP, { workspaceId: ID, sessionId: ID.slice(0, 8), task: TASK }, ID],
        ["session_lookup", { workspaceId: ID.slice(0, 8) }, ID],
        [WORKSPACE_LOOKUP, { sessionId: "legacy-clone" }, "legacy-clone"],
      ] as const) {
        const result = await client.callTool({ name, arguments: args });
        expect(payload(result)).toMatchObject({
          success: true,
          session: { sessionId: target, workspaceId: target },
        });
      }
      expect(calls).toEqual([ID, ID, ID, SECOND_ID, ID, ID, ID, "legacy-clone"]);
    });
  });

  test("invalid selectors never reach the operation or fall back to a different selector", async () => {
    const INVALID_SELECTOR = "Invalid selector";
    const UNKNOWN_WORKSPACE = "Unknown or ambiguous workspace";
    const { server, calls } = readerFixture();
    await connected(server, async (client) => {
      for (const [args, reason] of [
        [{}, "Missing workspace selector"],
        [{ sessionId: "", task: TASK }, INVALID_SELECTOR],
        [{ workspaceId: " ", sessionId: ID }, INVALID_SELECTOR],
        [{ workspaceId: 12, sessionId: ID }, "Invalid value for parameter 'workspaceId'"],
        [{ sessionId: null }, "Invalid value for parameter 'sessionId'"],
        [{ task: "" }, INVALID_SELECTOR],
        [{ sessionId: ID, workspaceId: SECOND_ID }, "Conflicting workspace IDs"],
        [{ sessionId: SECOND_ID, workspaceId: SECOND_ID.slice(0, 8) }, UNKNOWN_WORKSPACE],
        [{ workspaceId: SECOND_ID, sessionId: SECOND_ID.slice(0, 8) }, UNKNOWN_WORKSPACE],
        [{ workspaceId: ID, sessionId: "missing" }, UNKNOWN_WORKSPACE],
        [{ task: TASK, workspaceId: SECOND_ID }, "Conflicting task and workspace"],
        [{ task: TASK, workspaceId: "missing" }, UNKNOWN_WORKSPACE],
        [{ workspaceId: ID.slice(0, 7) }, UNKNOWN_WORKSPACE],
        [{ task: "mt#404" }, UNKNOWN_WORKSPACE],
      ] as const) {
        await expect(client.callTool({ name: "session_lookup", arguments: args })).rejects.toThrow(
          reason
        );
      }
      expect(calls).toEqual([]);
    });
  });
});
