/* eslint-disable custom/no-real-fs-in-tests -- integration: real git, hook and process behavior */
/**
 * What becomes of a push when its caller cancels the call, or loses the connection (mt#3881).
 *
 * The whole local path is real: the shim's own code, a server behind a loopback HTTP listener, the
 * command mapper, the shared `git.push` command, and git with a `pre-push` hook. Only the
 * repository is a throwaway one.
 */
import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import express from "express";
import { mkdirSync, writeFileSync } from "fs";
import type { AddressInfo } from "net";
import { join } from "path";
import {
  git,
  hookRunning,
  letHooksGo,
  makePushFixture,
  markers,
  remoteHead,
  removePushFixtures,
  survivors,
  until,
  type PushFixture,
} from "@minsky/domain/git/test-utils/push-fixture";
import { registerGitCommandsWithMcp } from "../adapters/mcp/shared-command-integration";
import { registerGitCommands } from "../adapters/shared/commands/git";
import { CommandMapper } from "./command-mapper";
import { DaemonClient } from "./shim/client";
import { handleLine } from "./shim/main";
import type { JsonRpcMessage } from "./shim/protocol";
import { createTestServer } from "./test-support/create-test-server";

const cleanups: Array<() => Promise<void>> = [];
const startDirectory = process.cwd();

beforeAll(() => registerGitCommands());

/**
 * A clone that is also the current directory, set up as a Minsky project. The server refuses git
 * commands where `minsky setup` has not run, and a CI checkout is such a place.
 */
async function enterProjectFixture(): Promise<PushFixture> {
  const fixture = await makePushFixture();
  const config = join(fixture.work, ".minsky");
  mkdirSync(config);
  for (const name of ["config.yaml", "config.local.yaml"]) writeFileSync(join(config, name), "");
  process.chdir(fixture.work);
  return fixture;
}

afterEach(async () => {
  process.chdir(startDirectory);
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

  /** Resolves with what the tool returned, with `{ error }`, or with nothing without a reply. */
  const push = async (id: number, repo: string): Promise<Record<string, unknown> | undefined> => {
    const params = { name: "git.push", arguments: { repo } };
    await send({ jsonrpc: "2.0", id, method: "tools/call", params });
    const reply = written.find((message) => message.id === id) as
      | { result?: { content: Array<{ text: string }> }; error?: { message: string } }
      | undefined;
    if (reply?.error) return { error: reply.error.message };
    const text = reply?.result?.content[0]?.text;
    return text === undefined ? undefined : (JSON.parse(text) as Record<string, unknown>);
  };
  /** Starts a push whose hook then waits. The returned function waits for the call's end. */
  const startPush = async (id: number, fixture: PushFixture) => {
    const call = push(id, fixture.work);
    const endedEarly = call.then((result) => {
      throw new Error(`the push ended before its hook ran: ${JSON.stringify(result)}`);
    });
    await Promise.race([hookRunning(fixture), endedEarly]);
    return () => call;
  };
  return { server, send, push, startPush };
}

describe("a push whose call is cancelled", () => {
  test("ends with everything it started, and the next push is not refused", async () => {
    const fixture = await enterProjectFixture();
    const { send, push, startPush } = await connect();
    // Its reply is never awaited: the library sends none for a cancelled request.
    await startPush(1, fixture);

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
});

describe("a push whose connection the server closes", () => {
  test("goes on and lands", async () => {
    const fixture = await enterProjectFixture();
    const { server, startPush } = await connect();
    const cutOff = await startPush(1, fixture);

    // What a shutdown does, and what a client gets that has been gone for the idle limit.
    await server.close();
    expect((await cutOff())?.error).toContain("server closed the connection");
    await Bun.sleep(500);
    expect(survivors(fixture)).toHaveLength(2);

    letHooksGo(fixture);
    await until("the push has ended", () => markers(fixture).length === 0);
    expect(remoteHead(fixture)).toBe(git(fixture.work, "rev-parse", "HEAD"));
  }, 40_000);
});
