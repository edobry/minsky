/**
 * The caller's conversation reaches `tasks.get` and `tasks.spec.get` over MCP (mt#6168).
 *
 * Both tools show the lines of a direction list once per conversation. The conversation is
 * the id the server resolves for the caller and writes into `callerActorId` before the
 * command runs. A tool the server did not do that for would show the lines at every opening,
 * and the commands' own tests would not notice: they pass the id by hand.
 *
 * So this test starts where a call starts. The task commands are registered the way the
 * server registers them, a real `Server` is connected over the SDK's in-memory transport, and
 * a call carries nothing but its arguments and the declared identity in `_meta`. What is
 * asserted is what the caller gets back. Every text and every id here is made up.
 *
 * The commands keep their marks in the process's own memory, so each test names
 * conversations of its own.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { AGENT_ID_META_KEY } from "@minsky/domain/agent-identity/layer2";
import { createTestContainer } from "@minsky/domain/composition/test";
import { setHostedMode } from "@minsky/domain/configuration/guard";
import { FakeTaskService } from "@minsky/domain/tasks/fake-task-service";
import type { TaskGraphService } from "@minsky/domain/tasks/task-graph-service";
import type { Task } from "@minsky/domain/tasks/types";
import { registerSharedCommandsWithMcp } from "../adapters/mcp/shared-command-integration";
import { CommandCategory, createSharedCommandRegistry } from "../adapters/shared/command-registry";
import { registerTasksCommands } from "../adapters/shared/commands/tasks-modular";
import { CommandMapper } from "./command-mapper";
import { createTestServer } from "./test-support/create-test-server";

// The bridge checks the project's setup before a command that does not opt out, and that check
// reads the checkout it runs in. Hosted mode skips it and blocks no task command; the same
// seam as `memory-create-mcp-path.test.ts`.
beforeAll(() => setHostedMode(true));
afterAll(() => setHostedMode(false));

// The lines name no day: the two tools read the real clock to decide whether a day's year is
// printed, so a day here would make this test fail when the year turns.
const LIST = [
  "## Direction (Eugene's words)",
  "",
  "### D1. Boats are painted before they are launched",
  "> paint every boat before it goes into the water",
  "State: decided.",
  "### D2. One ledger for all moorings",
  "> keep a single ledger for the moorings",
  "State: leaning.",
  "Carried by: nobody.",
].join("\n");
const D1 = 'D1 [decided] "paint every boat before it goes into the water"';
const D2 = 'D2 [leaning] "keep a single ledger for the moorings" · nobody carries it';
const SHOWN = { home: "mt#100", lines: [D2, D1], more: 0 };

const umbrella: Task = { id: "mt#100", title: "Harbour", status: "IN-PROGRESS", spec: LIST };
const child: Task = {
  id: "mt#101",
  title: "Paint the dinghies",
  status: "READY",
  spec: "## Summary\n",
};

/** A made-up conversation id in the form a client declares. */
const conversation = (n: number): string =>
  `com.anthropic.claude-code:conv:00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

type Answer = { success?: boolean; directions?: typeof SHOWN };

async function connected(): Promise<{
  open: (tool: string, as: string | undefined, extra?: Record<string, unknown>) => Promise<Answer>;
  close: () => Promise<void>;
}> {
  const server = createTestServer({
    name: "Test Server",
    version: "1.0.0",
    transportType: "stdio",
    projectContext: { repositoryPath: "/mock/test-repo" },
  });
  // A registry of this test's own: the process-wide one may already hold task commands.
  const registry = createSharedCommandRegistry();
  const container = createTestContainer({
    taskService: new FakeTaskService({ initialTasks: [umbrella, child] }),
    taskGraphService: {
      getAncestors: async (id: string) => (id === "mt#101" ? ["mt#100"] : []),
      listChildren: async () => [],
    } as unknown as TaskGraphService,
  });
  registerTasksCommands(container, registry);
  registerSharedCommandsWithMcp(new CommandMapper(server), {
    categories: [CommandCategory.TASKS],
    registry,
  });

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connectTransport(serverTransport);
  const client = new Client({ name: "test-client", version: "1.0.0" });
  await client.connect(clientTransport);

  return {
    open: async (tool, as, extra = {}) => {
      const result = await client.callTool({
        name: tool,
        arguments: { taskId: "mt#101", ...extra },
        ...(as ? { _meta: { [AGENT_ID_META_KEY]: as } } : {}),
      });
      expect(result.isError ?? false).toBe(false);
      const [first] = result.content as Array<{ type: string; text?: string }>;
      return JSON.parse(first?.text ?? "null") as Answer;
    },
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

describe("tasks.get and tasks.spec.get get the caller's conversation from the server", () => {
  for (const [tool, base] of [
    ["tasks.get", 100],
    ["tasks.spec.get", 200],
  ] as const) {
    test(`${tool} shows the lines once to a conversation, and again to another`, async () => {
      const { open, close } = await connected();
      const [first, other] = [conversation(base + 1), conversation(base + 2)];

      const opened = await open(tool, first);
      expect(opened.success).toBe(true);
      expect(opened.directions).toEqual(SHOWN);
      // The same conversation is not shown them again. Without the caller's id every opening
      // would be a first one, and this would fail.
      const again = await open(tool, first);
      expect(again.success).toBe(true);
      expect("directions" in again).toBe(false);
      // Another conversation on the same connection has not seen them.
      expect((await open(tool, other)).directions).toEqual(SHOWN);

      await close();
    });

    test(`${tool} takes the conversation from the server, not from the caller's argument`, async () => {
      const { open, close } = await connected();
      const [first, second] = [conversation(base + 3), conversation(base + 4)];
      // Both calls claim the same conversation by hand. The server overwrites the claim with
      // the id it resolved, so the second caller is still shown the lines.
      const claimed = { callerActorId: conversation(base + 9) };
      expect((await open(tool, first, claimed)).directions).toEqual(SHOWN);
      expect((await open(tool, second, claimed)).directions).toEqual(SHOWN);
      // And the claimed conversation itself was never marked.
      expect((await open(tool, conversation(base + 9))).directions).toEqual(SHOWN);

      await close();
    });
  }

  test("one conversation is shown the lines once across both tools", async () => {
    const { open, close } = await connected();
    const one = conversation(301);

    expect((await open("tasks.get", one)).directions).toEqual(SHOWN);
    expect("directions" in (await open("tasks.spec.get", one))).toBe(false);

    await close();
  });

  test("a caller that declares nothing is still one caller: its connection", async () => {
    const { open, close } = await connected();

    expect((await open("tasks.get", undefined)).directions).toEqual(SHOWN);
    expect("directions" in (await open("tasks.get", undefined))).toBe(false);

    await close();
  });
});
