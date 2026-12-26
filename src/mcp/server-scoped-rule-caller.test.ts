/* eslint-disable custom/no-real-fs-in-tests -- the registered read tool reads a
 * real file of a real workspace folder and the workspace's own `.claude/rules`;
 * a mock filesystem would assert its own configuration. Uses an isolated mkdtemp
 * folder removed in afterEach, like scoped-rule-answer.test.ts. */
/**
 * The workspace file tools receive the caller's conversation (mt#6159).
 *
 * Without the server's injection every caller would share one memory per
 * workspace, with no error anywhere. So this drives the REAL server call path
 * (`MinskyMCPServer` over the SDK's in-memory transport, as
 * `server-declared-identity-v2-ctx.test.ts` does) with the registered read tool
 * and observes what comes back: each declared conversation gets the rule once.
 *
 * Runs in its own process like every `src/mcp` suite (see CLAUDE.md §Tests).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { AGENT_ID_META_KEY } from "@minsky/domain/agent-identity/layer2";
import {
  createMemoryShownStore,
  createScopedRuleDelivery,
} from "@minsky/domain/session/scoped-rule-delivery";
import { defaultScopedRuleLoader } from "@minsky/domain/session/scoped-rules";
import { registerSessionWorkspaceTools } from "../adapters/mcp/session-workspace";
import { CommandMapper } from "./command-mapper";
import { createTestServer } from "./test-support/create-test-server";

const SESSION_ID = "test-session";
const FIRST_CHAT = "com.anthropic.claude-code:conv:11111111-1111-4111-8111-111111111111";
const SECOND_CHAT = "com.anthropic.claude-code:conv:22222222-2222-4222-8222-222222222222";
const DOMAIN_FILE = "packages/domain/src/tasks/service.ts";
const RULE_NAME = "efficient-database-queries";

interface ReadAnswer {
  success?: boolean;
  content?: string;
  scopedRules?: { rules: Array<{ name: string }> };
}

describe("the server gives the workspace file tools the caller's conversation (mt#6159)", () => {
  let dir: string;

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "mt6159-server-")));
    const put = (path: string, text: string) => {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    };
    put(DOMAIN_FILE, "export const answer = 42;\n");
    put(
      `.claude/rules/${RULE_NAME}.md`,
      "---\npaths: ['packages/domain/src/**']\n---\nNever do database I/O in a loop.\n"
    );
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test.each([
    ["codex-mcp-client", true],
    ["codex", true],
    ["codex-tui", true],
    ["codex_vscode", true],
    ["claude-code", false],
    ["custom-codex", false],
  ] as const)("selects file guidance for %s from the connection only", async (name, codex) => {
    const server = createTestServer({
      name: "Scoped rules",
      version: "1.0.0",
      transportType: "stdio",
      projectContext: { repositoryPath: dir },
    });
    const provider = {
      getSession: async () => ({ session: SESSION_ID }),
      getRepoPath: async () => dir,
    };
    const container = { has: (key: string) => key === "sessionProvider", get: () => provider };
    const views: unknown[] = [];
    registerSessionWorkspaceTools(new CommandMapper(server), container as never, () => ({
      deliver(request) {
        views.push(request.view);
        return null;
      },
      workerStarting() {},
    }));
    const [local, remote] = InMemoryTransport.createLinkedPair();
    await server.connectTransport(remote);
    const client = new Client({ name, version: "1.0.0" });
    try {
      await client.connect(local);
      const result = await client.callTool({
        name: "session.read_file",
        arguments: { sessionId: SESSION_ID, path: DOMAIN_FILE, codexRuleView: !codex },
      });
      expect(result.isError).not.toBe(true);
      expect(views).toEqual([codex ? "codex" : undefined]);
    } finally {
      await client.close();
      await server.close();
    }
  });

  test("two conversations each get the rule once, and a caller cannot name itself", async () => {
    const server = createTestServer({
      name: "Test Server",
      version: "1.0.0",
      transportType: "stdio",
      projectContext: { repositoryPath: dir },
    });
    const provider = {
      getSession: async () => ({ session: SESSION_ID }),
      getRepoPath: async () => dir,
    };
    const container = { has: (key: string) => key === "sessionProvider", get: () => provider };
    const delivery = createScopedRuleDelivery({
      loader: defaultScopedRuleLoader,
      store: createMemoryShownStore(),
      now: Date.now,
      disabled: () => false,
    });
    registerSessionWorkspaceTools(new CommandMapper(server), container as never, () => delivery);

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connectTransport(serverTransport);
    const client = new Client({ name: "test-client", version: "1.0.0" });
    await client.connect(clientTransport);

    const read = async (chat: string, extra: Record<string, unknown> = {}): Promise<ReadAnswer> => {
      const { content } = await client.callTool({
        name: "session.read_file",
        arguments: { sessionId: SESSION_ID, path: DOMAIN_FILE, ...extra },
        _meta: { [AGENT_ID_META_KEY]: chat },
      });
      const text = (content as Array<{ type: string; text?: string }>)[0]?.text ?? "";
      return JSON.parse(text) as ReadAnswer;
    };
    const rulesOf = (answer: ReadAnswer) => answer.scopedRules?.rules.map((rule) => rule.name);

    const first = await read(FIRST_CHAT);
    expect(first.content).toBe("export const answer = 42;\n");
    expect(rulesOf(first)).toEqual([RULE_NAME]);
    expect(rulesOf(await read(FIRST_CHAT))).toBeUndefined();

    // Were the id not injected, both chats would share the one per-workspace
    // memory and the second would get nothing.
    expect(rulesOf(await read(SECOND_CHAT))).toEqual([RULE_NAME]);
    // A value the caller sends itself is overwritten by the resolved one.
    expect(rulesOf(await read(SECOND_CHAT, { callerActorId: FIRST_CHAT }))).toBeUndefined();
    expect(rulesOf(await read(FIRST_CHAT, { callerActorId: SECOND_CHAT }))).toBeUndefined();

    await client.close();
    await server.close();
  });
});
