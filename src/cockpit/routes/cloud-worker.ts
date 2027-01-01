/**
 * `POST /api/cloud-worker/tools/:tool` (mt#7148): a cloud worker calls Minsky's tools on this
 * Mac over the private network, without a connector or a key.
 *
 * This is the one write route that asks for no Cockpit token (`../auth.ts`), so it checks its
 * caller itself. The request has to come from this computer, which is where Tailscale Serve
 * connects from, and the one address in `X-Forwarded-For`, which Serve sets and a caller cannot
 * forge through it, has to belong to a node with the worker label. No other header counts.
 *
 * The call goes to the local Minsky server with the local token. Arguments, answers and the
 * token are never logged.
 */

import type express from "express";

import { serializeAgentId } from "@minsky/domain/agent-identity/format";
import { KNOWN_KINDS } from "@minsky/domain/agent-identity/kinds";
import { AGENT_ID_META_KEY } from "@minsky/domain/agent-identity/layer2";
import { CustomConfigFactory } from "@minsky/domain/configuration";
import { isClaudeSessionId } from "@minsky/domain/session/cloud/claude-session";
import {
  CLOUD_WORKER_TOOLS,
  CLOUD_WORKER_TOOLS_PATH,
} from "@minsky/domain/session/cloud/worker-tools";
import { type TailnetNode, whoIs } from "@minsky/domain/tailscale/whois";
import { log } from "@minsky/shared/logger";
import { DaemonClient, daemonFailureKindOf, type DaemonClientOptions } from "../../mcp/shim/client";
import { DEFAULT_DAEMON_URL } from "../../mcp/shim/main";
import type { JsonRpcMessage } from "../../mcp/shim/protocol";
import { readAuthToken } from "../../mcp/shim/token";
import { isLoopbackPeer } from "../auth";

export interface ToolAnswer {
  isError: boolean;
  text: string;
}

/** Throws when the Minsky server gives no answer. */
export type CallTool = (
  tool: string,
  args: Record<string, unknown>,
  agentId: string
) => Promise<ToolAnswer>;

export interface CloudWorkerDeps {
  whois(address: string): Promise<TailnetNode | null>;
  callTool: CallTool;
  /** The labels whose nodes may call. */
  workerTags(): Promise<string[]>;
  log(entry: { tool: string; machine: string; outcome: string }): void;
}

/** Where a test of the assembled server puts its own dependencies. */
export const CLOUD_WORKER_DEPS_LOCAL = "cloudWorkerDeps";

const NOT_A_WORKER = "This route is only for a cloud worker on the private network.";
const NO_TAG = "No worker tag is set (claudeCloud.workerTag), so no machine may call.";
const NOT_LISTED =
  "A cloud worker cannot call this tool. Files, commands and Git belong on the worker's own " +
  "machine; `minsky.ts --list` names the tools.";
const NOT_AN_OBJECT = 'The body must be {"args": {…}, "session": "cse_…"}.';

/** Arguments that the server would take as a path on this Mac, `bodyPath` to read from. */
export const PATH_ARGUMENTS = ["bodyPath", "repo", "workspace", "workspacePath"];

/** Some tools answer a refusal as an ordinary result, `{"success": false}`, without `isError`. */
function saysItFailed(text: string): boolean {
  try {
    return (JSON.parse(text) as { success?: unknown } | null)?.success === false;
  } catch {
    // intentional-swallow: a text that is no JSON says nothing of the kind.
    return false;
  }
}

/** One client per call: `initialize`, the call, and the end of its connection. */
export function createDaemonToolCaller(
  options: Partial<Pick<DaemonClientOptions, "fetchImpl" | "retryWindowMs">> & {
    readToken?: () => string | null;
  } = {}
): CallTool {
  const { readToken = readAuthToken, ...transport } = options;
  return async (tool, args, agentId) => {
    const client = new DaemonClient({
      ...transport,
      url: DEFAULT_DAEMON_URL,
      authToken: readToken(),
      onLog: () => {},
    });
    const send = async (message: JsonRpcMessage) => {
      client.observeInbound(message);
      let reply: JsonRpcMessage | undefined;
      for await (const received of client.send(message)) {
        if (received.method === undefined) reply = received;
      }
      return reply;
    };
    try {
      const started = await send({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "minsky-cloud-worker", version: "1" },
        },
      });
      if (started?.error) throw new Error("The Minsky server refused the connection.");
      await send({ jsonrpc: "2.0", method: "notifications/initialized" });
      const reply = await send({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: tool, arguments: args, _meta: { [AGENT_ID_META_KEY]: agentId } },
      });
      if (reply?.error) return { isError: true, text: String(reply.error.message) };
      const result = (reply?.result ?? {}) as { content?: unknown; isError?: unknown };
      const content = Array.isArray(result.content) ? result.content : [];
      const text = content
        .flatMap((part) => ((part as { type?: unknown }).type === "text" ? [part.text] : []))
        .join("\n");
      return { isError: result.isError === true || saysItFailed(text), text };
    } finally {
      // Not waited for: the answer is there. It never rejects, and the server drops idle ones.
      void client.closeSession();
    }
  };
}

function realDeps(): CloudWorkerDeps {
  return {
    whois: (address) => whoIs(address),
    callTool: createDaemonToolCaller(),
    // Read at every call, so a label added later is found without a restart.
    workerTags: async () => {
      const provider = await new CustomConfigFactory().createProvider({
        workingDirectory: process.cwd(),
      });
      const tag = provider.getConfig().claudeCloud?.workerTag;
      return tag ? [tag] : [];
    },
    log: (entry) => log.info("[cockpit] cloud worker call", entry),
  };
}

/** The node that the request came from, if it is a worker's; else the sentence that says why not. */
async function callerOf(
  req: express.Request,
  deps: CloudWorkerDeps
): Promise<TailnetNode | string> {
  const forwarded = req.headers["x-forwarded-for"];
  const peer = req.socket.remoteAddress;
  // `isLoopbackPeer` takes a missing address for a local one; a caller has to show one here.
  if (peer === undefined || !isLoopbackPeer(peer)) return NOT_A_WORKER;
  // Node joins a second header onto the first with a comma.
  if (typeof forwarded !== "string" || forwarded.includes(",")) return NOT_A_WORKER;
  const labels = await deps.workerTags();
  if (labels.length === 0) return NO_TAG;
  const node = await deps.whois(forwarded.trim());
  return node?.tags.some((tag) => labels.includes(tag)) ? node : NOT_A_WORKER;
}

/** The cloud conversation that the call is recorded under. */
function agentIdOf(session: unknown, machine: string): string {
  // The machine knows its id as `cse_...`, this Minsky as `session_...`.
  const id = typeof session === "string" ? session.replace(/^cse_/, "session_") : "";
  const conversation = isClaudeSessionId(id) ? id : machine.replace(/[^\w.-]/g, "-");
  return serializeAgentId({ kind: KNOWN_KINDS.CLAUDE_CODE, scope: "conv", id: conversation }) ?? "";
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function mountCloudWorkerRoutes(app: express.Express, deps?: CloudWorkerDeps): void {
  const real = deps ?? realDeps();

  app.post(`${CLOUD_WORKER_TOOLS_PATH}:tool`, async (req, res) => {
    const used: CloudWorkerDeps = req.app.locals[CLOUD_WORKER_DEPS_LOCAL] ?? real;
    const tool = String(req.params["tool"]);
    let machine = "unknown";
    const answer = (
      status: number,
      outcome: string,
      body: { error: string } | { text: string }
    ) => {
      // The name comes from the caller, so only one of the list is written down.
      const listed = (CLOUD_WORKER_TOOLS as readonly string[]).includes(tool) ? tool : "unlisted";
      used.log({ tool: listed, machine, outcome });
      res.status(status).json({ ok: status === 200, ...body });
    };

    let caller: TailnetNode | string;
    try {
      caller = await callerOf(req, used);
    } catch (error) {
      log.warn("[cockpit] the check of a cloud worker failed", {
        reason: error instanceof Error ? error.name : "unknown",
      });
      caller = NOT_A_WORKER;
    }
    if (typeof caller === "string") return answer(403, "refused caller", { error: caller });
    machine = caller.name;

    if (!(CLOUD_WORKER_TOOLS as readonly string[]).includes(tool)) {
      return answer(403, "refused tool", { error: NOT_LISTED });
    }
    const body: unknown = req.body;
    const args = isObject(body) ? body["args"] : undefined;
    if (!isObject(body) || !isObject(args)) {
      return answer(400, "bad request", { error: NOT_AN_OBJECT });
    }
    const path = PATH_ARGUMENTS.find((name) => name in args);
    if (path !== undefined) {
      return answer(403, "refused argument", {
        error: `The argument "${path}" names a path on the Mac, which a cloud worker cannot use.`,
      });
    }

    try {
      const result = await used.callTool(tool, args, agentIdOf(body["session"], caller.name));
      if (result.isError) return answer(422, "tool error", { error: result.text });
      return answer(200, "ok", { text: result.text });
    } catch (error) {
      // The error can quote the server's reply, so only its kind goes on.
      const kind = daemonFailureKindOf(error);
      return answer(502, `no answer (${kind})`, {
        error:
          `The Minsky server on the Mac gave no answer (${kind}). A call that writes may have ` +
          "taken effect, so look before you repeat it.",
      });
    }
  });
}
