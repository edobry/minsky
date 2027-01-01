/**
 * A Claude chat files an ask, stops, and gets its answer later (mt#5980).
 *
 * The chat's calls go through the real MCP server and the real ask commands. The command it
 * was given for the wait goes through the command line's own parser, so a renamed option
 * fails here and not in a chat that has already stopped. Storage is in memory and outlives
 * the server, the way the database does.
 *
 * It registers commands in the register that the whole process shares, and a suite runs many
 * files in one process. `useEmptyCommandRegistry` gives each test an empty register and puts back
 * afterwards what the files before this one had registered.
 */
import { describe, expect, test } from "bun:test";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { AGENT_ID_META_KEY } from "@minsky/domain/agent-identity/layer2";
import { FakeAskRepository } from "@minsky/domain/ask/repository";
import { cliFactory } from "../adapters/cli/cli-command-factory";
import { registerSharedCommandsWithMcp } from "../adapters/mcp/shared-command-integration";
import { normalizeCliParameters } from "../adapters/shared/bridges/parameter-mapper";
import { CommandCategory, sharedCommandRegistry } from "../adapters/shared/command-registry";
import { registerAsksCommands } from "../adapters/shared/commands/asks";
import { CommandMapper } from "./command-mapper";
import { createTestServer } from "./test-support/create-test-server";
import { useEmptyCommandRegistry } from "./test-support/empty-command-registry";

const ASKING_CHAT = "com.anthropic.claude-code:conv:1b2c3d4e-0000-4000-8000-0000000000a1";
const OTHER_CHAT = "com.anthropic.claude-code:conv:1b2c3d4e-0000-4000-8000-0000000000b2";
const WAIT_COMMAND_ID = "asks.wait-for-response";
const WAIT_TOOL = "asks_wait-for-response";

type Filed = { id: string; waiterId: string; waitCommand: string };

useEmptyCommandRegistry();

/** The ask commands without the check for a set-up project, which a fresh checkout fails. */
function registerAsks(workflow: Parameters<typeof registerAsksCommands>[1]) {
  registerAsksCommands(undefined, workflow);
  const create = sharedCommandRegistry.getCommand("asks.create");
  if (!create) throw new Error("asks.create is not registered");
  sharedCommandRegistry.registerCommand(
    { ...create, requiresSetup: false },
    { allowOverwrite: true }
  );
}

/** A Minsky server with one client. The caller names the chat each call comes from. */
async function startServer() {
  const server = createTestServer({
    name: "fixture",
    version: "1.0.0",
    transportType: "stdio",
    projectContext: { repositoryPath: "/mock/test-repo" },
  });
  registerSharedCommandsWithMcp(new CommandMapper(server), { categories: [CommandCategory.TOOLS] });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connectTransport(serverSide);
  const client = new Client({ name: "claude-code", version: "1.0.0" });
  await client.connect(clientSide);
  return {
    client,
    call: async <T>(chat: string, name: string, args: Record<string, unknown>): Promise<T> => {
      const result = await client.callTool({
        name,
        arguments: args,
        _meta: { [AGENT_ID_META_KEY]: chat },
      });
      const [block] = result.content;
      const text = block?.type === "text" ? block.text : "no text";
      if (result.isError) throw new Error(text);
      return JSON.parse(text) as T;
    },
    stop: async () => {
      await client.close();
      await server.close();
    },
  };
}

function fileAsk(server: Awaited<ReturnType<typeof startServer>>) {
  return server.call<Filed>(ASKING_CHAT, "asks_create", {
    kind: "direction.decide",
    title: "Which fix first?",
    question: "Choose the fix to build first.",
    whyOperator: "Only the product owner can choose the release priority.",
    whyNow: "The next build can carry only one of the two fixes.",
    whyNotCovered: 'The request was "fix both before the release" and gives no order.',
    options: [
      { label: "Stop check", value: "stop-check" },
      { label: "Alert", value: "alert" },
    ],
  });
}

/** Runs a command line the way the CLI does, from its words to the command's handler. */
async function runOnCommandLine(commandLine: string) {
  const [program, ...words] = commandLine.split(" ");
  expect(program).toBe("minsky");
  cliFactory.initialize();
  const category = cliFactory.createCategoryCommand(CommandCategory.TOOLS);
  if (!category) throw new Error("The CLI has no tools commands");
  expect(words.shift()).toBe(category.name());
  let command = category;
  for (;;) {
    const next = command.commands.find((sub) => sub.name() === words[0]);
    if (!next) break;
    command = next;
    words.shift();
  }
  const { operands, unknown } = command.parseOptions(words);
  expect(unknown).toEqual([]);

  const definition = sharedCommandRegistry.getCommand(WAIT_COMMAND_ID);
  if (!definition) throw new Error("The wait command is not registered");
  const context = { interface: "cli" };
  const params = normalizeCliParameters(definition.parameters, {
    ...command.opts(),
    id: operands[0],
  });
  await definition.validate?.(params, context);
  return definition.execute(params, context);
}

describe("a chat that stops while it waits for an answer", () => {
  test("is told after a restart of the server, and only it takes the answer, once", async () => {
    const repo = new FakeAskRepository();
    let naps = 0;
    registerAsks({
      repo,
      sleep: async () => {
        naps += 1;
        if (naps === 1) {
          await server.stop();
          server = await startServer();
        }
        if (naps === 2) {
          const [ask] = repo.all;
          const input = { response: { responder: "operator", payload: { chosen: "alert" } } };
          await repo.respondAndClose(String(ask?.id), input, input);
        }
        if (naps > 2) throw new Error("The wait missed the answer");
      },
    });
    let server = await startServer();
    const { id, waiterId, waitCommand } = await fileAsk(server);

    const woken = await runOnCommandLine(waitCommand);

    expect(woken).toMatchObject({ id, waiterId, status: "ready", approved: false });
    expect(JSON.stringify(woken)).not.toContain("chosen");
    const claim = (chat: string) =>
      server.call<{ status: string }>(chat, WAIT_TOOL, { id, waiterId, claim: true });
    expect((await claim(OTHER_CHAT)).status).toBe("unarmed");
    expect(await claim(ASKING_CHAT)).toMatchObject({
      status: "answered",
      response: { payload: { chosen: "alert" } },
    });
    expect((await claim(ASKING_CHAT)).status).toBe("unarmed");
    await server.stop();
  });
});

describe("a chat that corrects its ask while it waits", () => {
  type Edited = { waiterId?: string; waitCommand?: string; waitNext?: string; receipt?: string };
  const CORRECTED = "Choose the fix to build first. The alert costs a day more.";

  test("is given a new receipt and command with its edit, and only those take the answer", async () => {
    const repo = new FakeAskRepository();
    let naps = 0;
    registerAsks({
      repo,
      sleep: async () => {
        naps += 1;
        if (naps > 1) throw new Error("The wait missed the answer");
        const [ask] = repo.all;
        const input = { response: { responder: "operator", payload: { chosen: "alert" } } };
        await repo.respondAndClose(String(ask?.id), input, input);
      },
    });
    const server = await startServer();
    const filed = await fileAsk(server);

    const edited = await server.call<Edited>(ASKING_CHAT, "asks_edit", {
      id: filed.id,
      question: CORRECTED,
    });

    const waiterId = String(edited.waiterId);
    expect(waiterId).toMatch(/^[0-9a-f-]{36}$/);
    expect(waiterId).not.toBe(filed.waiterId);
    expect(edited.waitCommand).toContain(`--waiter-id ${waiterId} --until-answered`);
    expect(edited.waitNext).toContain(String(edited.waitCommand));
    expect(await runOnCommandLine(filed.waitCommand)).toMatchObject({ status: "edited" });
    expect(naps).toBe(0);

    const woken = await runOnCommandLine(String(edited.waitCommand));

    expect(woken).toMatchObject({ id: filed.id, waiterId, status: "ready", approved: false });
    const claim = (receipt: string) =>
      server.call<{ status: string }>(ASKING_CHAT, WAIT_TOOL, {
        id: filed.id,
        waiterId: receipt,
        claim: true,
      });
    expect((await claim(filed.waiterId)).status).toBe("unarmed");
    expect(await claim(waiterId)).toMatchObject({
      status: "answered",
      response: { payload: { chosen: "alert" } },
    });
    await server.stop();
  });

  test("is told that its receipt is dead when another chat made the edit, and that chat gets none", async () => {
    registerAsks({ repo: new FakeAskRepository() });
    const server = await startServer();
    const filed = await fileAsk(server);

    const edited = await server.call<Edited>(OTHER_CHAT, "asks_edit", {
      id: filed.id,
      question: CORRECTED,
    });

    expect(edited.waiterId).toBeUndefined();
    expect(edited.waitCommand).toBeUndefined();
    expect(edited.receipt).toContain("no longer works");
    expect(await runOnCommandLine(filed.waitCommand)).toMatchObject({ status: "edited" });
    await server.stop();
  });

  test("cannot name itself as the chat that filed the ask", async () => {
    registerAsks({ repo: new FakeAskRepository() });
    const server = await startServer();
    const filed = await fileAsk(server);

    const { tools } = await server.client.listTools();
    const offered = tools.find((tool) => tool.name === "asks_edit")?.inputSchema.properties;
    expect(offered).toHaveProperty("waiterId");
    expect(offered).not.toHaveProperty("callerActorId");
    const edited = await server.call<Edited>(OTHER_CHAT, "asks_edit", {
      id: filed.id,
      question: CORRECTED,
      callerActorId: ASKING_CHAT,
    });
    expect(edited.waiterId).toBeUndefined();
    await server.stop();
  });
});

describe("the wait without a time limit", () => {
  test("is not offered over MCP and refused there, because it would hold the turn", async () => {
    registerAsks({ repo: new FakeAskRepository() });
    const server = await startServer();
    const { id, waiterId } = await fileAsk(server);

    const { tools } = await server.client.listTools();
    const offered = tools.find((tool) => tool.name === WAIT_TOOL)?.inputSchema.properties;
    expect(offered).toHaveProperty("waiterId");
    expect(offered).not.toHaveProperty("untilAnswered");
    await expect(
      server.call(ASKING_CHAT, WAIT_TOOL, { id, waiterId, untilAnswered: true })
    ).rejects.toThrow(/command line/i);
    await server.stop();
  });

  test.each([
    ["without a receipt", "", /needs --waiter-id/],
    [
      "together with a claim",
      "--waiter-id 8563653b-eaf7-4355-9df9-7a30d8001c22 --claim ",
      /claim in a separate call/i,
    ],
  ])("is refused %s", async (_, options, reason) => {
    registerAsks({ repo: new FakeAskRepository() });

    await expect(
      runOnCommandLine(`minsky tools asks wait-for-response fake-ask-1 ${options}--until-answered`)
    ).rejects.toThrow(reason);
  });
});
