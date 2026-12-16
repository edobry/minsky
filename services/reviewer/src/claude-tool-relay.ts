/**
 * A per-review listener on the loopback interface that runs file-tool calls for the
 * `claude` CLI's MCP server.
 *
 * The MCP server is a separate process with no credentials. It forwards each tool call
 * here, and this process runs it with its own GitHub client. The GitHub token therefore
 * never reaches the CLI, its environment, its arguments or any file. Callers present a
 * random secret minted for this one review.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { LIST_DIRECTORY_TOOL, READ_FILE_TOOL } from "./file-tool-definitions";

/**
 * File-tool calls allowed in one review: three per round of the OpenAI loop's ten rounds.
 * A chosen value, not a measured one. Past it, calls get an error telling the model to
 * conclude, which bounds a run that would otherwise keep reading.
 */
export const DEFAULT_MAX_RELAY_CALLS = 30;

const RELAY_TOOLS = new Set<string>([READ_FILE_TOOL, LIST_DIRECTORY_TOOL]);
const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_UNAUTHORIZED = 401;
const HTTP_NOT_FOUND = 404;
const JSON_HEADERS = { "content-type": "application/json" };

export type FileToolExecutor = (name: string, args: Record<string, unknown>) => Promise<string>;

export interface ToolRelay {
  /** Where the MCP server posts tool calls. */
  url: string;
  /** Bearer secret the MCP server must present. */
  secret: string;
  /** Tool calls run so far, including ones that failed. Calls refused over budget are not counted. */
  callCount(): number;
  /** Stop listening. Resolves once the listener is closed. */
  stop(): Promise<void>;
}

function secretsMatch(presented: string, expected: string): boolean {
  const a = Buffer.from(presented);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function errorEnvelope(error: string): string {
  return JSON.stringify({ ok: false, error });
}

export function startToolRelay(
  execute: FileToolExecutor,
  maxCalls: number = DEFAULT_MAX_RELAY_CALLS
): ToolRelay {
  const secret = randomBytes(32).toString("hex");
  let calls = 0;

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (request.method !== "POST" || url.pathname !== "/tool") {
        return new Response("not found", { status: HTTP_NOT_FOUND });
      }
      const presented = (request.headers.get("authorization") ?? "").replace(/^Bearer /, "");
      if (!secretsMatch(presented, secret)) {
        return new Response("unauthorized", { status: HTTP_UNAUTHORIZED });
      }

      let name: unknown;
      let args: unknown;
      try {
        const body = (await request.json()) as { name?: unknown; arguments?: unknown };
        name = body.name;
        args = body.arguments;
      } catch {
        // intentional-swallow: a body that is not JSON is answered with 400 below.
        return new Response("bad request", { status: HTTP_BAD_REQUEST });
      }
      if (typeof name !== "string" || !RELAY_TOOLS.has(name)) {
        return new Response(errorEnvelope(`unknown_tool: ${String(name)}`), {
          status: HTTP_OK,
          headers: JSON_HEADERS,
        });
      }

      if (calls >= maxCalls) {
        return new Response(
          errorEnvelope(
            `tool_budget_exhausted: ${maxCalls} file-tool calls used. Conclude the review with what you have.`
          ),
          { status: HTTP_OK, headers: JSON_HEADERS }
        );
      }

      calls += 1;
      const safeArgs =
        args !== null && typeof args === "object" ? (args as Record<string, unknown>) : {};
      let envelope: string;
      try {
        envelope = await execute(name, safeArgs);
      } catch (err) {
        // The model gets the failure as a tool result and can carry on, as on the OpenAI path.
        envelope = errorEnvelope(err instanceof Error ? err.message : String(err));
      }
      return new Response(envelope, { status: HTTP_OK, headers: JSON_HEADERS });
    },
  });

  return {
    url: `http://127.0.0.1:${server.port}/tool`,
    secret,
    callCount: () => calls,
    stop: () => server.stop(true),
  };
}
