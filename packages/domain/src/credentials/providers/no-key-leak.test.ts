/**
 * mt#6381: no registered credential provider puts the key it checks, or the
 * address it asked, into a result, a log line or a thrown error.
 *
 * It runs over the registry, so a new provider is covered without a new test.
 * Every check goes through a stand-in `fetch`. Requests to an address that the
 * configuration can change (supabase-service-role, morph) reach a real server on
 * this machine; the other providers' addresses are fixed in code, so the same
 * handler answers them in process. A network failure throws an error that
 * quotes the whole request, which is the worst a runtime can do.
 */
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { _resetConfigurationForTests, initializeConfiguration } from "../../configuration";
import type { CredentialCheckResult } from "../types";
import { KNOWN_PROVIDER_IDS, getCredentialProvider } from "./index";

/** No vendor issues anything of this shape. */
const MARKER = "made-up-marker-rye-loaf";

/** Checks a value's shape only and sends nothing. */
const SENDS_NOTHING = new Set(["claude-code-token"]);

const STATUSES = [400, 401, 403, 404, 409, 429, 500];
const CONSOLE_METHODS = ["log", "info", "warn", "error", "debug"] as const;

type Mode =
  | { kind: "object" | "name-is-key" | "list" | "refusal-in-body" | "not-json"; status: 200 }
  | { kind: "status"; status: number }
  | { kind: "unreachable" | "timeout"; status: 0 }
  | { kind: "body-stalls"; status: 200 };

const MODES: Array<[string, Mode]> = [
  ["success with an object", { kind: "object", status: 200 }],
  ["success naming the account after the key", { kind: "name-is-key", status: 200 }],
  ["success with a list", { kind: "list", status: 200 }],
  ["a refusal inside a success", { kind: "refusal-in-body", status: 200 }],
  ["a body that is not JSON", { kind: "not-json", status: 200 }],
  ...STATUSES.map((status): [string, Mode] => [`HTTP ${status}`, { kind: "status", status }]),
  ["a network failure", { kind: "unreachable", status: 0 }],
  ["a timeout", { kind: "timeout", status: 0 }],
  ["a timeout while the body is read", { kind: "body-stalls", status: 200 }],
];

let mode: Mode = { kind: "object", status: 200 };
let requests: string[] = [];
let logged: string[] = [];

/** The request written out: address, headers and body. */
async function quoteRequest(request: Request): Promise<string> {
  const headers = [...request.headers].map(([name, value]) => `${name}: ${value}`).join("; ");
  return `${request.method} ${request.url} [${headers}] ${await request.text()}`;
}

async function answer(request: Request): Promise<Response> {
  const echo = await quoteRequest(request);
  const init = { status: mode.status, statusText: `refused ${echo}`.replace(/[\r\n]/g, " ") };
  if (mode.kind === "not-json") return new Response(echo, init);
  if (mode.kind === "list") return Response.json([{ id: echo, name: echo }], init);
  if (mode.kind === "refusal-in-body") {
    return Response.json({ ok: false, errors: [{ message: echo }], description: echo }, init);
  }
  // Every field a provider reads a name or a count from carries the echo, or the
  // bare key, which has the shape of a name.
  const value = mode.kind === "name-is-key" ? MARKER : echo;
  const named = { login: value, name: value, email: value, username: value, first_name: value };
  return Response.json(
    { ...named, ok: true, data: { me: named }, models: [echo], result: named, error: echo },
    init
  );
}

/** Headers arrive; reading the body then runs into the check's deadline. */
function stalledBody(echo: string): Response {
  const error = new Error(`body of ${echo} did not finish`);
  error.name = "TimeoutError";
  return new Response(new ReadableStream({ start: (stream) => stream.error(error) }));
}

const realFetch = globalThis.fetch;
const realConsole = CONSOLE_METHODS.map((name) => [name, console[name]] as const);
const realWrites = [process.stdout, process.stderr].map((s) => [s, s.write] as const);
let server: ReturnType<typeof Bun.serve>;

beforeAll(async () => {
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: answer });
  const local = `http://127.0.0.1:${server.port}`;
  await initializeConfiguration({
    createProvider: async () =>
      ({
        getConfig: () => ({
          supabase: { url: local },
          ai: { providers: { morph: { baseUrl: `${local}/v1` } } },
        }),
      }) as never,
  });

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input as string, init);
    requests.push(request.url);
    if (mode.kind === "unreachable" || mode.kind === "timeout") {
      const error = new Error(`could not send ${await quoteRequest(request)}`);
      if (mode.kind === "timeout") error.name = "TimeoutError";
      throw error;
    }
    if (mode.kind === "body-stalls") return stalledBody(await quoteRequest(request));
    if (request.url.startsWith(local)) {
      const reply = await realFetch(request);
      // The reason phrase does not survive the wire, so put it back.
      return new Response(await reply.arrayBuffer(), {
        status: reply.status,
        statusText: `refused ${request.url}`,
        headers: reply.headers,
      });
    }
    return answer(request);
  }) as typeof fetch;
});

afterAll(() => {
  globalThis.fetch = realFetch;
  _resetConfigurationForTests();
  server.stop(true);
});

/** Run `check` with the console and both output streams recorded. */
async function recordingLogs<T>(check: () => Promise<T>): Promise<T> {
  logged = [];
  for (const [name] of realConsole) {
    console[name] = (...parts: unknown[]) => void logged.push(parts.map(String).join(" "));
  }
  for (const [stream] of realWrites) {
    stream.write = ((chunk: unknown) => {
      logged.push(String(chunk));
      return true;
    }) as typeof stream.write;
  }
  try {
    return await check();
  } finally {
    for (const [name, method] of realConsole) console[name] = method;
    for (const [stream, write] of realWrites) stream.write = write;
  }
}

/** Everything a caller can see of one check: its result or error, and the logs. */
async function seenBy(check: () => Promise<CredentialCheckResult>): Promise<string> {
  const outcome = await recordingLogs(async () => {
    try {
      return JSON.stringify(await check());
    } catch (error) {
      const { message, stack, cause } = error as Error;
      return `thrown: ${message} ${stack} ${String(cause)}`;
    }
  });
  return [outcome, ...logged].join("\n");
}

describe.each([...KNOWN_PROVIDER_IDS])("%s", (id) => {
  const provider = getCredentialProvider(id);
  if (!provider) throw new Error(`no provider for ${id}`);

  for (const stage of ["validate", "test"] as const) {
    test(`${stage} repeats neither the key nor the address`, async () => {
      const faults: string[] = [];
      for (const [label, next] of MODES) {
        mode = next;
        requests = [];
        const seen = await seenBy(() => provider[stage](MARKER));

        // A check that never left would pass without having been tried.
        expect(requests.length > 0).toBe(!SENDS_NOTHING.has(id));
        if (seen.includes(MARKER)) faults.push(`${label}: repeats the key`);
        const addresses = requests.map((url) => url.split("?")[0] as string);
        if (addresses.some((address) => seen.includes(address))) {
          faults.push(`${label}: repeats the request address`);
        }
      }

      expect(faults).toEqual([]);
    });
  }
});

describe.each(KNOWN_PROVIDER_IDS.filter((id) => !SENDS_NOTHING.has(id)))("%s", (id) => {
  test("a stalled body is reported as a timeout", async () => {
    mode = { kind: "body-stalls", status: 200 };

    const result = await recordingLogs(async () => getCredentialProvider(id)?.validate(MARKER));

    expect(result).toEqual({ ok: false, detail: "network error: timed out" });
  });
});
