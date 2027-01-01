import { findingsMatcher, submission } from "./claude-agent-review";
import { mkdtempSync, rmdirSync } from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { Observation } from "./claude-agent-evidence";

interface HookObserver extends Observation {
  beforePublication?(event: unknown): boolean | Promise<boolean>;
}

interface Bridge {
  settings: string;
  address: string;
  executable: string;
}

// The per-process command sees Claude's hook input. No prompt, tool result or grant goes on disk.
function receive(socket: Socket, decide: (event: unknown) => boolean | Promise<boolean>) {
  let input = "";
  socket.setEncoding("utf8");
  socket.on("data", (chunk) => {
    input += chunk;
  });
  socket.on("end", async () => {
    let ok = false;
    try {
      ok = await decide(JSON.parse(input));
    } catch {
      // intentional-swallow: untrusted hook data can contain the entire private assignment.
    }
    if (!socket.destroyed) socket.end(ok ? "continue" : "stop");
  });
}

function hookEvent(observer: HookObserver, event: unknown): boolean | Promise<boolean> {
  if (event === null || typeof event !== "object" || !("hook_event_name" in event)) return false;
  if (event.hook_event_name === "PreToolUse") {
    if (
      !observer.privateFindings &&
      observer.beforePublication &&
      "tool_name" in event &&
      typeof event.tool_name === "string" &&
      submission.test(event.tool_name)
    )
      return observer.beforePublication(event);
    return observer.beforeAgent(event);
  }
  if (
    observer.tool &&
    ["PostToolUse", "PostToolUseFailure", "PermissionDenied"].includes(
      String(event.hook_event_name)
    )
  ) {
    if (
      event.hook_event_name === "PostToolUse" &&
      "tool_name" in event &&
      event.tool_name === "Agent" &&
      !("agent_id" in event)
    )
      return true;
    observer.tool(event);
    return true;
  }
  if (event.hook_event_name !== "SubagentStart" && event.hook_event_name !== "SubagentStop")
    return false;
  observer.hook(event);
  return true;
}

function quote(argument: string) {
  return `'${argument.replaceAll("'", "'\\''")}'`;
}

/** Local pipe only. The hook adds a veto, never an allow response or any saved configuration. */
export async function withClaudeHooks<T>(
  observer: HookObserver,
  work: (bridge: Bridge) => Promise<T>
): Promise<T> {
  const directory = mkdtempSync(join(tmpdir(), "minsky-"));
  const address = join(directory, "a.sock");
  const executable = import.meta.path;
  const command = [process.execPath, executable, address].map(quote).join(" ");
  const listener = { type: "command", command };
  const settings = JSON.stringify({
    hooks: {
      PreToolUse: [
        {
          matcher:
            observer.privateFindings || observer.beforePublication
              ? findingsMatcher
              : "^(Agent|Task)$",
          hooks: [listener],
        },
      ],
      SubagentStart: [{ hooks: [listener] }],
      SubagentStop: [{ hooks: [listener] }],
      ...(observer.tool && {
        PostToolUse: [{ hooks: [listener] }],
        PostToolUseFailure: [{ hooks: [listener] }],
        PermissionDenied: [{ hooks: [listener] }],
      }),
    },
  });
  const sockets = new Set<Socket>();
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => socket.destroy());
    receive(socket, (event) => hookEvent(observer, event));
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(address, resolve);
    });
    return await work({ settings, address, executable });
  } finally {
    for (const socket of sockets) socket.destroy();
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    rmdirSync(directory);
  }
}

async function relay(address: string): Promise<boolean> {
  const data = await Bun.stdin.text();
  return new Promise<boolean>((resolve) => {
    const socket = createConnection(address);
    let answer = "";
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.end(data));
    socket.on("error", () => resolve(false));
    socket.on("data", (part) => {
      answer += part;
    });
    socket.on("end", () => resolve(answer === "continue"));
  });
}

if (import.meta.main) {
  let delivered = false;
  try {
    const address = Bun.argv[2];
    if (address && Bun.argv.length === 3) delivered = await relay(address);
  } catch {
    // intentional-swallow: never put private input or host paths on the hook error channel.
  }
  if (!delivered) {
    console.error("Claude handoff did not match the live assignment. Stop and reconcile.");
    process.exitCode = 2;
  }
}

/** Drain through EOF, even after a result. A later clean event never erases an earlier error. */
export async function readClaudeStream(
  stream: ReadableStream<Uint8Array>,
  observe: (event: unknown) => void
): Promise<boolean> {
  let valid = true;
  let rest = "";
  function line(value: string) {
    if (!value.trim()) return;
    try {
      observe(JSON.parse(value));
    } catch {
      // intentional-swallow: a malformed record remains private and invalidates the whole run.
      valid = false;
    }
  }
  const decoder = new TextDecoder("utf-8", { fatal: true });
  for await (const chunk of stream) {
    try {
      rest += decoder.decode(chunk, { stream: true });
    } catch {
      // intentional-swallow: keep draining malformed output. Never expose a partial reply.
      valid = false;
    }
    const lines = rest.split("\n");
    rest = lines.pop() ?? "";
    for (const row of lines) line(row);
  }
  line(rest + decoder.decode());
  return valid;
}
