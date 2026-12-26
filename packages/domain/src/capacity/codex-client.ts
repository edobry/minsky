/**
 * One local Codex app-server exchange. Its caller supplies the deadline and must validate
 * and reduce the result in memory. Neither a thread nor a turn is needed to read limits.
 */
import { delimiter, isAbsolute, normalize, sep } from "node:path";
import { parsePlanType } from "./plan-evidence";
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

// Bun adds workspace .bin directories ahead of the user's installed tools. The
// transitive Codex used by ACP can lack the ordinary-usage permission field.
export function installedCodex(
  search: string | undefined,
  find: (path: string) => string | null
): string | null {
  const installed = (value: string) =>
    isAbsolute(value) &&
    !normalize(value)
      .split(sep)
      .some((part) => part.toLowerCase() === "node_modules");
  const path = search?.split(delimiter).filter(installed).join(delimiter);
  if (!path) return null;
  const file = find(path);
  return file && installed(file) ? file : null;
}

function startClient(): Client {
  const executable = installedCodex(process.env.PATH, (path) => Bun.which("codex", { PATH: path }));
  if (!executable) throw new CapacitySourceError("unavailable");
  // Discard diagnostics at the source. An unread pipe can fill and block the server.
  return Bun.spawn([executable, "app-server"], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
}

async function exchange(
  input: Client["stdin"],
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
  planOnly: boolean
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
      await send(
        planOnly
          ? { id: expected, method: "account/read", params: { refreshToken: false } }
          : { id: expected, method: "account/rateLimits/read" }
      );
    }
  }
}

/** Never propagate a path, diagnostic, RPC payload or abort reason on failure. */
async function readAccountResponse(
  signal: AbortSignal,
  spawn: () => Client,
  planOnly: boolean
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
      return await Promise.race([exchange(child.stdin, reader, signal, planOnly), aborted.promise]);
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

export function readCodexLimits(signal: AbortSignal, spawn: () => Client = startClient) {
  return readAccountResponse(signal, spawn, false);
}

/** The account response also carries personal details. Only the verified tier may leave here. */
export async function readCodexPlan(signal: AbortSignal, spawn: () => Client = startClient) {
  const result = await readAccountResponse(signal, spawn, true);
  if (!result || typeof result !== "object" || !("account" in result)) return null;
  const { account } = result;
  if (
    !account ||
    typeof account !== "object" ||
    !("type" in account) ||
    account.type !== "chatgpt" ||
    !("planType" in account)
  )
    return null;
  return account.planType === "promax" ? "promax" : parsePlanType(account.planType, "openai");
}
