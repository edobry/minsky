/** Synthetic App Server fixture. No access to the caller's home or account is requested. */
import { mkdtempSync, lstatSync, rmSync, writeFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { OnCall } from "@minsky/domain/mesh/authenticated-delivery/host";
import { deliveryTools } from "@minsky/domain/mesh/authenticated-delivery/host";

export const SERVER_VERSION = "0.180.0-alpha.5.1";
const BINARY =
  "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex";
const LOOPBACK = "127.0.0.1";
const CLOSED = "http://127.0.0.1:1";
const PROVIDER = "inert_fixture";
const MODEL = "gpt-5.4";
const STAGE_LIMIT_MS = 15_000; // Bound for each local RPC, matching the focused test budget.
const COMPLETED = "turn/completed";
const ITEM = "item/completed";
const SHUTDOWN_MS = 5000;
export type Path = "v2" | "unsupported";

type FunctionCall = { name: string; call_id: string; arguments: string };
type Bag = Record<string, unknown>;
type Packet = {
  id?: number;
  method?: string;
  result?: Bag;
  error?: { code?: number };
  params?: Bag;
};
function asObject(v: unknown): Bag {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw Error("invalid result shape");
  return v as Bag;
}
function objectField(value: unknown, key: string) {
  return asObject(asObject(value)[key]);
}
function stringField(value: unknown, key: string) {
  const field = asObject(value)[key];
  if (typeof field !== "string" || field.length === 0) throw Error(`invalid ${key} field`);
  return field;
}

const SUMMARY = "SYNTHETIC_BRIEF_NO_MESSAGE_TEXT";
const OPAQUE = "SYNTHETIC_OPAQUE_NO_MESSAGE_TEXT";
function sse(seq: number, isCompact: boolean, path: Path, dynamic?: FunctionCall) {
  const id = `resp_local_${seq}`;
  const item = dynamic
    ? { type: "function_call", id: `fc_test_${seq}`, status: "completed", ...dynamic }
    : isCompact && path === "v2"
      ? { type: "compaction", encrypted_content: OPAQUE }
      : {
          type: "message",
          id: `msg_${seq}`,
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: isCompact ? SUMMARY : "OK" }],
        };
  const events = [
    { type: "response.created", response: { id, status: "in_progress", output: [] } },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id,
        status: "completed",
        output: [item],
        usage: {
          input_tokens: 12,
          input_tokens_details: { cached_tokens: 0 },
          output_tokens: 1,
          output_tokens_details: { reasoning_tokens: 0 },
          total_tokens: 13,
        },
      },
    },
  ];
  return new Response(
    events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream", "cache-control": "no-store" } }
  );
}

function scriptedServer(path: Path) {
  const sent: unknown[][] = [];
  let compact = false;
  let request: FunctionCall | undefined;
  let pause: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  let release: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  let failed = false;
  const route = `/${crypto.randomUUID()}`;
  const server = Bun.serve({
    hostname: LOOPBACK,
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (
        url.hostname !== LOOPBACK ||
        req.method !== "POST" ||
        url.pathname !== `${route}/v1/responses` ||
        req.headers.has("authorization")
      ) {
        failed = true;
        return new Response(null, { status: 403 });
      }
      const data = asObject(await req.json());
      if (!Array.isArray(data.input) || data.model !== MODEL) {
        failed = true;
        return new Response(null, { status: 400 });
      }
      sent.push(data.input);
      if (pause && release) {
        pause.resolve();
        const wait = release;
        pause = undefined;
        const timeout = setTimeout(() => {
          failed = true;
          wait.resolve();
        }, STAGE_LIMIT_MS);
        try {
          await wait.promise;
        } finally {
          clearTimeout(timeout);
        }
      }
      const call = request;
      request = undefined;
      return sse(sent.length, compact, path, call);
    },
  });
  const config = [
    `model_provider = "${PROVIDER}"`,
    `model = "${MODEL}"`,
    "check_for_update_on_startup = false",
    "analytics.enabled = false",
    "feedback.enabled = false",
    "features.plugins = false",
    "features.memories = false",
    `[model_providers.${PROVIDER}]`,
    'name = "Local fixture"',
    `base_url = "http://${LOOPBACK}:${server.port}${route}/v1"`,
    'wire_api = "responses"',
    "request_max_retries = 0",
    "stream_max_retries = 0",
    "requires_openai_auth = false",
    "supports_websockets = false",
    `capabilities.remote_compaction = "${path}"`,
    "capabilities.external_web_access = false",
  ].join("\n");

  return {
    config,
    sent,
    failed: () => failed,
    stop() {
      release?.resolve();
      server.stop(true);
    },
    pause(call?: FunctionCall) {
      if (release) throw new Error("Overlapping provider holds");
      request = call;
      pause = Promise.withResolvers<void>();
      release = Promise.withResolvers<void>();
      return pause.promise;
    },
    resume() {
      release?.resolve();
      release = undefined;
    },
    begin(isCompact: boolean) {
      compact = isCompact;
    },
  };
}

export function fixture(path: Path) {
  const home = mkdtempSync(join(realpathSync(tmpdir()), "minsky-delivery-"));
  const initial = lstatSync(home);
  const dispose = () => {
    const current = lstatSync(home);
    if (
      !current.isDirectory() ||
      current.ino !== initial.ino ||
      current.dev !== initial.dev ||
      current.uid !== process.getuid?.() ||
      realpathSync(home) !== home
    )
      throw new Error("Fixture path changed");
    rmSync(home, { recursive: true });
  };
  let server: ReturnType<typeof scriptedServer> | undefined;
  try {
    const provider = scriptedServer(path);
    server = provider;
    writeFileSync(join(home, "config.toml"), provider.config, { flag: "wx", mode: 0o600 });
    return {
      ...provider,
      home,
      close() {
        provider.stop();
        dispose();
      },
    };
  } catch (error) {
    server?.stop();
    dispose();
    throw error;
  }
}

type Fixture = ReturnType<typeof fixture>;
export function openClient(fixture: Fixture, side: "sender" | "recipient") {
  const { home } = fixture;
  const env = {
    PATH: "/usr/bin:/bin",
    HOME: home,
    CODEX_HOME: home,
    TMPDIR: home,
    NO_PROXY: LOOPBACK,
    HTTP_PROXY: CLOSED,
    HTTPS_PROXY: CLOSED,
    ALL_PROXY: CLOSED,
  };
  const version = Bun.spawnSync([BINARY, "--version"], {
    cwd: home,
    env,
    timeout: SHUTDOWN_MS,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (
    version.exitCode !== 0 ||
    version.stdout.toString().trim() !== `codex-cli ${SERVER_VERSION}`
  ) {
    throw new Error("Unexpected bundled App Server version");
  }
  const child = Bun.spawn([BINARY, "app-server", "--listen", "stdio://"], {
    cwd: home,
    env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const errors = new Response(child.stderr).text();
  const events: Packet[] = [];
  let id = 0;
  let handler: OnCall | undefined;
  const dynamicTools = deliveryTools(side);
  let active: string | undefined;
  let ended = false;
  let problem = "";
  const waiters = new Set<() => void>();
  const wake = () => {
    for (const done of waiters) done();
  };
  const read = (async () => {
    const decode = new TextDecoder();
    let buf = "";
    for await (const chunk of child.stdout) {
      buf += decode.decode(chunk, { stream: true });
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        const event: Packet = JSON.parse(line);
        if (event.method === "turn/started") active = stringField(event.params?.turn, "id");
        if (event.method === "turn/completed") active = undefined;
        if (event.id !== undefined && event.method === "item/tool/call" && handler) {
          handler(event, (result) => send({ id: event.id, result })).catch(() => {
            problem = "dynamic callback failed";
            wake();
          });
          continue;
        }
        if (event.id !== undefined && event.method) {
          problem = "unexpected server request";
        }
        if (event.id !== undefined || [COMPLETED, ITEM, "error"].includes(event.method ?? "")) {
          events.push(event);
          wake();
        }
      }
    }
  })()
    .catch(() => {
      problem = "unreadable local RPC output";
    })
    .finally(() => {
      ended = true;
      wake();
    });
  async function receive(criterion: (event: Packet) => boolean, label: string) {
    const limit = AbortSignal.timeout(STAGE_LIMIT_MS);
    while (true) {
      if (problem) throw Error(problem);
      const i = events.findIndex(criterion);
      const event = i >= 0 ? events.splice(i, 1)[0] : undefined;
      if (event) return event;
      if (ended || limit.aborted) throw Error(`${label}: ${ended ? "exit" : "timeout"}`);
      await new Promise<void>((resolve) => {
        const done = () => {
          waiters.delete(done);
          limit.removeEventListener("abort", done);
          resolve();
        };
        waiters.add(done);
        limit.addEventListener("abort", done, { once: true });
      });
    }
  }
  const send = (body: object) => {
    child.stdin.write(`${JSON.stringify(body)}\n`);
    child.stdin.flush();
  };
  async function call(method: string, params: Bag) {
    const request = ++id;
    send({ id: request, method, params });
    const reply = await receive((v) => v.id === request, method);
    if (reply.error) throw Error(`${method}: RPC ${reply.error.code}`);
    return asObject(reply.result);
  }
  async function initialize(previous?: string) {
    await call("initialize", {
      clientInfo: { name: "minsky_local_fixture", title: "Local fixture", version: "1.0.0" },
      capabilities: { experimentalApi: true },
    });
    send({ method: "initialized", params: {} });
    const params = {
      cwd: home,
      model: MODEL,
      modelProvider: PROVIDER,
      approvalPolicy: "never",
      sandbox: "read-only",
      baseInstructions: "Synthetic fixture. Return OK.",
    };
    const start = previous
      ? await call("thread/resume", { ...params, threadId: previous })
      : await call("thread/start", { ...params, ephemeral: false, dynamicTools });
    if (start.modelProvider !== PROVIDER || start.model !== MODEL) throw Error("provider mismatch");
    const thread = objectField(start, "thread");
    const threadId = stringField(thread, "id");
    if (previous && previous !== threadId) throw Error("wrong resumed thread");
    return threadId;
  }
  async function advance(threadId: string, params?: Bag) {
    const offset = fixture.sent.length;
    fixture.begin(!params);
    const reply = params
      ? await call("turn/start", { ...params, threadId })
      : await call("thread/compact/start", { threadId });
    const started = params ? stringField(objectField(reply, "turn"), "id") : null;
    const done = await receive(
      (v) =>
        v.method === COMPLETED &&
        v.params?.threadId === threadId &&
        (!started || objectField(v.params, "turn").id === started),
      COMPLETED
    );
    const turn = objectField(done.params, "turn");
    const turnId = stringField(turn, "id");
    const items = events
      .filter((v) => v.method === ITEM && v.params?.turnId === turnId)
      .map((v) => objectField(v.params, "item"));
    if (turn.status !== "completed" || events.some((v) => v.method === "error"))
      throw Error(`unsuccessful turn ${turn.status}, requests ${fixture.sent.length - offset}`);
    if (!params && !items.some((v) => v.type === "contextCompaction"))
      throw Error("no completed compaction item");
    if (fixture.sent.length < offset + 1) throw Error("ambiguous number of requests");
    return turnId;
  }
  async function close() {
    if (!ended) child.stdin.end();
    const timer = setTimeout(() => {
      if (child.exitCode === null) child.kill();
    }, SHUTDOWN_MS);
    const exitCode = await child.exited;
    clearTimeout(timer);
    await read;
    const diagnostic = await errors;
    if (exitCode !== 0 || problem || diagnostic.toLowerCase().includes("invalid configuration")) {
      throw Error("Unclean fixture exit");
    }
  }
  return {
    initialize,
    advance,
    call,
    close,
    active: () => active,
    onRequest(fn: OnCall) {
      if (handler) throw new Error("Already listening");
      handler = fn;
      return () => {
        handler = undefined;
      };
    },
  };
}
