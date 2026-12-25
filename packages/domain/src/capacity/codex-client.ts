/**
 * One local Codex app-server exchange. Its caller supplies the deadline and must validate
 * and reduce the result in memory. Neither a thread nor a turn is needed to read limits.
 */
import { CapacitySourceError } from "./collector";

// Use the local rate-limit event's 256 KiB budget for the entire exchange, including notices.
const MAX_REPLY_BYTES = 256 * 1024;
const INITIALIZE_ID = 1;
const LIMITS_ID = 2;

interface Client {
  readonly stdin: {
    write(line: string): number | Promise<number>;
    flush(): number | Promise<number>;
    end(): number | Promise<number>;
  };
  readonly stdout: ReadableStream<Uint8Array>;
  kill(signal: "SIGKILL"): void;
}

function startClient(): Client {
  // Discard diagnostics at the source. An unread pipe can fill and block the server.
  return Bun.spawn(["codex", "app-server"], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
}

async function exchange(
  input: Client["stdin"],
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal
): Promise<unknown> {
  async function send(message: unknown) {
    signal.throwIfAborted();
    await input.write(`${JSON.stringify(message)}\n`);
    await input.flush();
  }

  await send({
    id: INITIALIZE_ID,
    method: "initialize",
    params: { clientInfo: { name: "minsky", title: "Minsky", version: "1" } },
  });
  let expected = INITIALIZE_ID;
  let bytes = 0;
  let pending = "";
  const decoder = new TextDecoder("utf-8", { fatal: true });
  for (;;) {
    const { done, value } = await reader.read();
    if (done) throw new CapacitySourceError("interrupted");
    bytes += value.byteLength;
    if (bytes > MAX_REPLY_BYTES) throw new CapacitySourceError("too-large");

    const lines = decoder.decode(value, { stream: true }).split("\n");
    lines[0] = pending + lines[0];
    pending = lines.pop() ?? "";
    for (const line of lines) {
      const message: unknown = JSON.parse(line);
      if (!message || typeof message !== "object") throw new CapacitySourceError("malformed");
      if (!("id" in message) && "method" in message) continue; // notification
      if (
        !("id" in message) ||
        message.id !== expected ||
        "method" in message ||
        "error" in message ||
        !("result" in message)
      ) {
        throw new CapacitySourceError("malformed");
      }
      if (expected === LIMITS_ID) return message.result;
      await send({ method: "initialized", params: {} });
      expected = LIMITS_ID;
      await send({ id: expected, method: "account/rateLimits/read" });
    }
  }
}

/** Never propagate a path, diagnostic, RPC payload or abort reason on failure. */
export async function readCodexLimits(
  signal: AbortSignal,
  spawn: () => Client = startClient
): Promise<unknown> {
  try {
    signal.throwIfAborted();
    const child = spawn();
    const reader = child.stdout.getReader();
    const aborted = Promise.withResolvers<never>();
    const interrupt = () => aborted.reject(new CapacitySourceError("interrupted"));
    signal.addEventListener("abort", interrupt, { once: true });
    try {
      signal.throwIfAborted();
      return await Promise.race([exchange(child.stdin, reader, signal), aborted.promise]);
    } finally {
      signal.removeEventListener("abort", interrupt);
      // A blocked flush or a pipe held by a descendant must not delay the caller's deadline.
      void Promise.allSettled([reader.cancel(), Promise.resolve().then(() => child.stdin.end())]);
      child.kill("SIGKILL");
    }
  } catch {
    throw new CapacitySourceError("unavailable");
  }
}
