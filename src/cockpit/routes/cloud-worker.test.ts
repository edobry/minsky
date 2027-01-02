import { afterEach, describe, expect, test } from "bun:test";
import { createServer, type Server } from "http";
import express from "express";

import {
  CLOUD_WORKER_TOOLS,
  CLOUD_WORKER_TOOLS_PATH,
} from "@minsky/domain/session/cloud/worker-tools";
import { createCockpitServer } from "../server";
import {
  CLOUD_WORKER_DEPS_LOCAL,
  type CloudWorkerDeps,
  createDaemonToolCaller,
  mountCloudWorkerRoutes,
} from "./cloud-worker";

const TAG = "tag:worker";
const ADDRESS = "100.64.0.7";
const SESSION = "cse_01InventedSession00000000";
const CONVERSATION = "com.anthropic.claude-code:conv:session_01InventedSession00000000";
const MACHINE = "claude-cloud-ab12";
const TOKEN = "invented-local-token";
const SECRET = "invented-argument-value";
const TOOL = "tasks_spec_get";
const JSON_TYPE = "application/json";

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers
      .splice(0)
      .map((server) => new Promise<void>((resolve) => void server.close(() => resolve())))
  );
});

async function listen(app: express.Express): Promise<string> {
  const server = createServer(app);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("unexpected address");
  return `http://127.0.0.1:${address.port}`;
}

function deps(over: Partial<CloudWorkerDeps> = {}) {
  const asked: string[] = [];
  const calls: { tool: string; args: unknown; agentId: string }[] = [];
  const lines: unknown[] = [];
  const made: CloudWorkerDeps = {
    whois: async (address) => {
      asked.push(address);
      return address === ADDRESS ? { name: MACHINE, tags: [TAG] } : null;
    },
    callTool: async (tool, args, agentId) => {
      calls.push({ tool, args, agentId });
      return { isError: false, text: "the spec" };
    },
    workerTags: async () => [TAG],
    log: (entry) => void lines.push(entry),
    ...over,
  };
  return { made, asked, calls, lines };
}

/** `peer` stands in for the address the request came from; `null` is a request without one. */
async function start(made: CloudWorkerDeps, peer?: string | null): Promise<string> {
  const app = express();
  if (peer !== undefined) {
    app.use((req, _res, next) => {
      const value = peer ?? undefined;
      Object.defineProperty(req.socket, "remoteAddress", { value, configurable: true });
      next();
    });
  }
  app.use(express.json());
  mountCloudWorkerRoutes(app, made);
  return await listen(app);
}

async function post(
  url: string,
  tool: string = TOOL,
  body: unknown = { args: { taskId: "mt#1" }, session: SESSION },
  headers: Record<string, string> = { "x-forwarded-for": ADDRESS }
) {
  const response = await fetch(`${url}${CLOUD_WORKER_TOOLS_PATH}${tool}`, {
    method: "POST",
    headers: { "content-type": JSON_TYPE, ...headers },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

describe("the list of tools", () => {
  test("holds exactly the tools a cloud worker may call", () => {
    expect([...CLOUD_WORKER_TOOLS]).toEqual([
      "tasks_get",
      "tasks_spec_get",
      "tasks_search",
      "tasks_list",
      "tasks_children",
      "tasks_parent",
      "tasks_status_get",
      "refs_status",
      "memory_search",
      "memory_get",
      "rules_get",
      "rules_search",
      "knowledge_search",
      "knowledge_fetch",
      "asks_get",
      "asks_list",
      "session_get",
      "session_pr_get",
      "session_pr_checks",
      "session_pr_wait-for-review",
      "session_pr_review_context",
      "changeset_get",
      "tasks_spec_patch",
      "tasks_spec_search_replace",
      "memory_create",
      "memory_patch",
      "asks_create",
      "session_update",
      "session_pr_create",
      "session_pr_edit",
    ]);
  });
});

describe("a cloud worker's call", () => {
  test("is passed on once, with its arguments and the cloud conversation", async () => {
    const d = deps();
    const url = await start(d.made);

    const reply = await post(url);

    expect(reply).toEqual({ status: 200, body: { ok: true, text: "the spec" } });
    expect(d.asked).toEqual([ADDRESS]);
    expect(d.calls).toEqual([{ tool: TOOL, args: { taskId: "mt#1" }, agentId: CONVERSATION }]);
  });

  test.each([[undefined], ["not-a-session"], [7]])(
    "without a valid session is recorded under the machine's name: %p",
    async (session) => {
      const d = deps();
      const url = await start(d.made);

      await post(url, TOOL, { args: {}, session });

      expect(d.calls[0]?.agentId).toBe(`com.anthropic.claude-code:conv:${MACHINE}`);
    }
  );

  const refused: [
    string,
    Record<string, string>,
    Partial<CloudWorkerDeps>,
    string | null | undefined,
  ][] = [
    ["no X-Forwarded-For", {}, {}, undefined],
    ["two addresses", { "x-forwarded-for": `${ADDRESS}, 100.64.0.8` }, {}, undefined],
    ["an unknown address", { "x-forwarded-for": "100.64.0.9" }, {}, undefined],
    [
      "a node without the label",
      { "x-forwarded-for": ADDRESS },
      { whois: async () => ({ name: "laptop", tags: ["tag:other"] }) },
      undefined,
    ],
    ["an unset label", { "x-forwarded-for": ADDRESS }, { workerTags: async () => [] }, undefined],
    ["a request from another computer", { "x-forwarded-for": ADDRESS }, {}, "192.168.1.20"],
    ["a request without a peer address", { "x-forwarded-for": ADDRESS }, {}, null],
    [
      "a Cockpit token instead of the label",
      { "x-forwarded-for": "100.64.0.9", authorization: "Bearer test-token" },
      {},
      undefined,
    ],
  ];

  test.each(refused)("is refused for %s", async (_name, headers, over, peer) => {
    const d = deps(over);
    const url = await start(d.made, peer);

    const reply = await post(url, TOOL, { args: {} }, headers);

    expect(reply.status).toBe(403);
    expect(reply.body["ok"]).toBe(false);
    expect(d.calls).toHaveLength(0);
  });

  test("an unset label names the setting", async () => {
    const d = deps({ workerTags: async () => [] });
    const url = await start(d.made);

    expect((await post(url)).body["error"]).toContain("claudeCloud.workerTag");
  });

  test("a check of the caller that breaks refuses", async () => {
    const d = deps({
      whois: async () => {
        throw new Error("broken");
      },
    });
    const url = await start(d.made);

    expect((await post(url)).status).toBe(403);
    expect(d.calls).toHaveLength(0);
  });

  test.each([
    ["session_exec"],
    ["session_write_file"],
    ["git_push"],
    ["session_pr_merge"],
    ["config_get"],
    ["session_tailnet_key"],
    ["invented_name"],
  ])("cannot reach %s", async (tool) => {
    const d = deps();
    const url = await start(d.made);

    const reply = await post(url, tool);

    expect(reply.status).toBe(403);
    expect(reply.body["error"]).toContain("Files, commands and Git");
    expect(d.calls).toHaveLength(0);
  });

  test.each([["bodyPath"], ["repo"], ["workspace"], ["workspacePath"]])(
    "cannot name a path on the Mac with %s",
    async (name) => {
      const d = deps();
      const url = await start(d.made);

      const reply = await post(url, "session_pr_create", { args: { [name]: "/etc/hosts" } });

      expect(reply.status).toBe(403);
      expect(reply.body["error"]).toContain(name);
      expect(d.calls).toHaveLength(0);
    }
  );

  test.each([[{}], [{ args: [] }], [{ args: "x" }]])(
    "needs its arguments as an object: %p",
    async (body) => {
      const d = deps();
      const url = await start(d.made);

      expect((await post(url, TOOL, body)).status).toBe(400);
      expect(d.calls).toHaveLength(0);
    }
  );

  test("a tool's error is a 422 with its text", async () => {
    const d = deps({ callTool: async () => ({ isError: true, text: "no such task" }) });
    const url = await start(d.made);

    expect(await post(url)).toEqual({ status: 422, body: { ok: false, error: "no such task" } });
  });

  test("an unreachable server is a 502 that quotes nothing", async () => {
    const d = deps({
      callTool: async () => {
        throw new Error(`refused ${TOKEN} ${SECRET}`);
      },
    });
    const url = await start(d.made);

    const reply = await post(url, TOOL, { args: { value: SECRET } });

    expect(reply.status).toBe(502);
    expect(reply.body["ok"]).toBe(false);
    expect(JSON.stringify([reply.body, d.lines])).not.toContain(TOKEN);
    expect(JSON.stringify([reply.body, d.lines])).not.toContain(SECRET);
  });

  test("logs tool, machine and outcome, never arguments or answers", async () => {
    const d = deps({ callTool: async () => ({ isError: false, text: SECRET }) });
    const url = await start(d.made);

    await post(url, TOOL, { args: { value: SECRET } });

    expect(d.lines).toEqual([{ tool: TOOL, machine: MACHINE, outcome: "ok" }]);
  });
});

describe("passing the call to the Mac's server", () => {
  /** A server that answers as the daemon does, or with `reply` for the call itself. */
  function daemon(reply: object = { result: { content: [{ type: "text", text: "done" }] } }) {
    const requests: { method: string; authorization: string | null; message?: any }[] = [];
    const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const message = init?.body ? JSON.parse(String(init.body)) : undefined;
      requests.push({
        method: init?.method ?? "GET",
        authorization: headers.get("authorization"),
        message,
      });
      if (init?.method === "DELETE" || message?.id === undefined) {
        return new Response(null, { status: 202 });
      }
      const body = message.method === "initialize" ? { result: {} } : reply;
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: message.id, ...body }), {
        headers: { "content-type": JSON_TYPE, "mcp-session-id": "s1" },
      });
    }) as typeof fetch;
    return { requests, fetchImpl };
  }

  const caller = (fetchImpl: typeof fetch) =>
    createDaemonToolCaller({ fetchImpl, readToken: () => TOKEN, retryWindowMs: 0 });

  test("initializes, calls once under the conversation and closes", async () => {
    const { requests, fetchImpl } = daemon();

    const answer = await caller(fetchImpl)(TOOL, { taskId: "mt#1" }, CONVERSATION);

    expect(answer).toEqual({ isError: false, text: "done" });
    expect(requests.map((r) => r.message?.method ?? r.method)).toEqual([
      "initialize",
      "notifications/initialized",
      "tools/call",
      "DELETE",
    ]);
    expect(requests.every((r) => r.authorization === `Bearer ${TOKEN}`)).toBe(true);
    expect(requests[2]?.message.params).toEqual({
      name: TOOL,
      arguments: { taskId: "mt#1" },
      _meta: { "io.minsky/agent_id": CONVERSATION },
    });
  });

  // What `tasks_spec_search_replace` answered on the live server, 31 December: no `isError`.
  const REFUSAL = JSON.stringify({ success: false, error: "Search text not found" }, null, 2);
  const SUCCESS = '{"success": true}';
  const content = (text: string) => ({ content: [{ type: "text", text }] });

  test.each([
    [content(REFUSAL), 422, { ok: false, error: REFUSAL }],
    [{ ...content("bad input"), isError: true }, 422, { ok: false, error: "bad input" }],
    [content(SUCCESS), 200, { ok: true, text: SUCCESS }],
  ])("the route says whether the tool refused: %p", async (result, status, body) => {
    const { fetchImpl } = daemon({ result });
    const url = await start(deps({ callTool: caller(fetchImpl) }).made);

    expect(await post(url)).toEqual({ status, body });
  });

  test("answers although the connection's end never does", async () => {
    const { fetchImpl } = daemon();
    const hanging = (async (url: string, init?: RequestInit) =>
      init?.method === "DELETE"
        ? await new Promise<Response>(() => {})
        : await fetchImpl(url, init)) as typeof fetch;

    expect(await caller(hanging)(TOOL, {}, CONVERSATION)).toEqual({
      isError: false,
      text: "done",
    });
  });

  test.each([
    [{ result: { content: [{ type: "text", text: "bad input" }], isError: true } }],
    [{ error: { code: -32602, message: "bad input" } }],
  ])("a tool's error is an error answer: %p", async (reply) => {
    const { fetchImpl } = daemon(reply);

    expect(await caller(fetchImpl)(TOOL, {}, CONVERSATION)).toEqual({
      isError: true,
      text: "bad input",
    });
  });

  test("a server that cannot be reached throws", async () => {
    const fetchImpl = (async () => {
      // Model a refused connection. Message text alone cannot rule out delivery.
      throw Object.assign(new Error("ECONNREFUSED"), { code: "ECONNREFUSED" });
    }) as unknown as typeof fetch;

    await expect(caller(fetchImpl)(TOOL, {}, CONVERSATION)).rejects.toThrow("unreachable");
  });

  test("a refusal message after delivery cannot repeat the call", async () => {
    const server = daemon();
    const fetchImpl = (async (...args: Parameters<typeof fetch>) => {
      const response = await server.fetchImpl(...args);
      if (server.requests.at(-1)?.message?.method === "tools/call") {
        throw new Error("ECONNREFUSED");
      }
      return response;
    }) as typeof fetch;
    const call = createDaemonToolCaller({ fetchImpl, readToken: () => TOKEN, retryWindowMs: 1000 });

    await expect(call(TOOL, {}, CONVERSATION)).rejects.toMatchObject({ kind: "unknown" });
    expect(server.requests.filter((r) => r.message?.method === "tools/call")).toHaveLength(1);
  });
});

describe("on the assembled Cockpit server", () => {
  const forwarded = { "x-forwarded-for": ADDRESS };

  async function cockpit(options: Parameters<typeof createCockpitServer>[0] = {}) {
    const d = deps();
    const app = createCockpitServer({ overrideToken: "test-token", ...options });
    app.locals[CLOUD_WORKER_DEPS_LOCAL] = d.made;
    return { ...d, url: await listen(app) };
  }

  test("the route works without the Cockpit's token", async () => {
    const { url, calls } = await cockpit();

    expect((await post(url)).status).toBe(200);
    expect(calls).toHaveLength(1);
  });

  test("every other write from the same machine is still refused", async () => {
    const { url } = await cockpit();

    const response = await fetch(`${url}/api/memories/bulk/delete`, {
      method: "POST",
      headers: { "content-type": JSON_TYPE, ...forwarded },
      body: JSON.stringify({ ids: [] }),
    });

    expect(response.status).toBe(401);
  });

  test("the route does not answer on a public deployment", async () => {
    const { url, calls } = await cockpit({ isPublicDeployment: true });

    const response = await fetch(`${url}${CLOUD_WORKER_TOOLS_PATH}${TOOL}`, {
      method: "POST",
      headers: { "content-type": JSON_TYPE, ...forwarded },
      body: JSON.stringify({ args: {} }),
    });

    expect(response.status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  test("a foreign web page is still refused", async () => {
    const { url, calls } = await cockpit();

    const reply = await post(
      url,
      TOOL,
      { args: {} },
      {
        ...forwarded,
        origin: "https://elsewhere.example.invalid",
      }
    );

    expect(reply.status).toBe(403);
    expect(calls).toHaveLength(0);
  });
});
