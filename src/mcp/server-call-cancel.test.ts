/**
 * What a client's cancel does to the push it asked for (mt#3881).
 *
 * The whole local path is real: the shim's own code, a server behind a loopback HTTP listener, the
 * command mapper, the shared `git.push` command, and git with a `pre-push` hook. Only the
 * repository is a throwaway one.
 */
import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import express from "express";
import type { AddressInfo } from "net";
import {
  hookRunning,
  letHooksGo,
  makePushFixture,
  markers,
  removePushFixtures,
  survivors,
  until,
} from "@minsky/domain/git/test-utils/push-fixture";
import { registerGitCommandsWithMcp } from "../adapters/mcp/shared-command-integration";
import { registerGitCommands } from "../adapters/shared/commands/git";
import { CommandMapper } from "./command-mapper";
import { DaemonClient } from "./shim/client";
import { handleLine } from "./shim/main";
import type { JsonRpcMessage } from "./shim/protocol";
import { createTestServer } from "./test-support/create-test-server";

const cleanups: Array<() => Promise<void>> = [];

beforeAll(() => registerGitCommands());

afterEach(async () => {
  await removePushFixtures();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A server with the git commands, and a connected shim in front of it. */
async function connect() {
  const server = createTestServer({
    name: "Call Cancel Test Server",
    version: "1.0.0",
    transportType: "http",
    projectContext: { repositoryPath: "/mock/test-repo" },
  });
  registerGitCommandsWithMcp(new CommandMapper(server));
  const app = express();
  app.use(express.json());
  app.all("/mcp", (req, res) => void server.handleHttpRequest(req, res));
  const httpServer = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => httpServer.on("listening", () => resolve()));
  cleanups.push(async () => {
    await server.close();
    httpServer.closeAllConnections();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  });

  const { port } = httpServer.address() as AddressInfo;
  const client = new DaemonClient({ url: `http://127.0.0.1:${port}/mcp`, authToken: null });
  const written: JsonRpcMessage[] = [];
  const context = {
    client,
    conversationAgentId: null,
    stdout: {
      write: (frame: string) => {
        written.push(JSON.parse(frame) as JsonRpcMessage);
        return true;
      },
    },
    stderr: { write: () => true },
    failureLogDeps: { resolvePath: () => "/mock/failure-log", append: () => {} },
  } as Parameters<typeof handleLine>[1];
  const send = (message: JsonRpcMessage) => handleLine(JSON.stringify(message), context);

  await send({
    jsonrpc: "2.0",
    id: "init",
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "call-cancel-test", version: "1" },
    },
  });
  await send({ jsonrpc: "2.0", method: "notifications/initialized" });

  const push = async (id: number, repo: string): Promise<Record<string, unknown> | undefined> => {
    const params = { name: "git.push", arguments: { repo } };
    await send({ jsonrpc: "2.0", id, method: "tools/call", params });
    const reply = written.find((message) => message.id === id) as
      | { result?: { content: Array<{ text: string }> } }
      | undefined;
    const text = reply?.result?.content[0]?.text;
    return text === undefined ? undefined : (JSON.parse(text) as Record<string, unknown>);
  };
  return { server, send, push };
}

describe("a push whose call is cancelled", () => {
  test("ends with everything it started, and the next push is not refused", async () => {
    const fixture = await makePushFixture();
    const { send, push } = await connect();
    // Never answered: the library drops the reply to a cancelled request.
    void push(1, fixture.work);
    await hookRunning(fixture);

    const refused = await push(2, fixture.work);
    expect(refused).toMatchObject({ success: false, pushState: "in-flight" });

    // What the MCP client library sends when its caller aborts a request or its time is up.
    await send({
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: 1, reason: "the caller gave up" },
    });
    await until("the push has ended", () => survivors(fixture).length === 0);
    await until("the branch is free", () => markers(fixture).length === 0);

    letHooksGo(fixture);
    expect(await push(3, fixture.work)).toMatchObject({ success: true, pushState: "landed" });
  }, 40_000);

  test("ends with everything it started when the server closes the connection", async () => {
    const fixture = await makePushFixture();
    const { server, push } = await connect();
    const abandoned = push(1, fixture.work);
    await hookRunning(fixture);

    // The same close that the server gives a client that has been gone for the idle limit.
    await server.close();

    await until("the push has ended", () => survivors(fixture).length === 0);
    expect(await abandoned).toBeUndefined();
  }, 40_000);
});
