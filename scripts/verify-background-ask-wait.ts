#!/usr/bin/env bun
/**
 * Proves with real processes that a stopped chat's wait ends when its ask is answered (mt#5980).
 *
 * Starts its own Minsky server on a free port, with a temporary home folder and a throwaway
 * Docker database. Files an ask the way a Claude chat does, corrects its question the way that chat
 * would, and runs the command the chat is given with that edit.
 * Then it cuts that command's database connections, restarts the server and answers the ask. It
 * never reads the user's configuration or database, and reaches no other machine.
 *
 *   bun scripts/verify-background-ask-wait.ts [--expected-image-id=sha256:…]
 * The optional full local image ID must match the cached tag before any container is created.
 *
 * Exit 0: the command ended within a minute of the answer without printing it, and only the chat
 * that asked could take the answer, once. Exit 1: something else happened. Without Docker it skips
 * with exit 0.
 *
 * It does not show that Claude Code wakes a chat when the command ends. That takes a real chat.
 */
import "reflect-metadata";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { AGENT_ID_META_KEY } from "@minsky/domain/agent-identity/layer2";
import { DrizzleAskRepository } from "@minsky/domain/ask/repository";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import { runPostgresSchemaMigrations } from "@minsky/domain/persistence/postgres-migration-operations";
import {
  docker,
  newHandle,
  preflight,
  removeThrowawayPostgres,
  startThrowawayPostgres,
} from "./lib/throwaway-postgres";
import {
  fixtureImage,
  tookAnswer,
  withheldAnswer,
  verifyContainer,
  verifyRemoved,
  type FixtureResult,
} from "./lib/background-ask-fixture";

/** The schema needs pgvector. */
const IMAGE = "pgvector/pgvector:pg17";
const PURPOSE = "background-ask-wait";
/** Protects nothing: the server listens on 127.0.0.1 for a minute, over a made-up database. */
const TOKEN = "made-up-token";
const CLI = resolve(import.meta.dir, "..", "src", "cli.ts");
const ASKING_CHAT = "com.anthropic.claude-code:conv:1b2c3d4e-0000-4000-8000-0000000000a1";
const OTHER_CHAT = "com.anthropic.claude-code:conv:1b2c3d4e-0000-4000-8000-0000000000b2";
const ANSWER = { chosen: "made-up-answer" };
const ANSWER_NOTE = "Use the first example only.\nLeave the other one unchanged.";
const START_TIMEOUT_MS = 90_000;
/** Longer than one nap of the wait, so that it has looked at least twice before the answer. */
const WAIT_BEFORE_ANSWER_MS = 40_000;
const WAKE_LIMIT_MS = 60_000;

function check(condition: boolean, what: string): void {
  if (!condition) throw new Error(what);
  console.log(`ok: ${what}`);
}

function freePort(): number {
  const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
  const { port } = probe;
  probe.stop(true);
  if (!port) throw new Error("no free port");
  return port;
}

async function closeAll(stops: Array<Promise<unknown> | undefined>) {
  const results = await Promise.allSettled(stops);
  const failure = results.find((result) => result.status === "rejected");
  if (failure) throw failure.reason;
}

async function stopChild(child: ReturnType<typeof Bun.spawn> | undefined) {
  if (!child) return;
  if (child.exitCode === null) child.kill();
  await child.exited;
}

async function startServer(env: Record<string, string>, project: string, port: number) {
  const logPath = join(env["HOME"] as string, `server-${performance.now()}.log`);
  const child = Bun.spawn(
    // eslint-disable-next-line custom/require-isolated-service-start -- `main` builds the environment, with its own home folder and a throwaway database
    [process.execPath, CLI, "mcp", "start", "--local-daemon", `--port=${port}`],
    { cwd: project, env, stdout: Bun.file(logPath), stderr: Bun.file(logPath) }
  );
  const base = `http://127.0.0.1:${port}`;
  const deadline = performance.now() + START_TIMEOUT_MS;
  const isUp = () =>
    fetch(`${base}/health`, { signal: AbortSignal.timeout(5_000) }).then(
      (reply) => reply.ok,
      // intentional-swallow: a refused connection means "not up yet"; the deadline reports it
      () => false
    );
  const client = new Client({ name: "claude-code", version: "0.0.0" });
  const stop = async () => {
    try {
      await client.close();
    } finally {
      await stopChild(child);
    }
  };
  try {
    while (!(await isUp())) {
      if (child.exitCode !== null || performance.now() > deadline)
        throw new Error("The isolated server did not start");
      await Bun.sleep(250);
    }
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${TOKEN}` } },
      })
    );
  } catch (error) {
    await stop();
    throw error;
  }
  return {
    call: async <T>(chat: string, name: string, args: Record<string, unknown>): Promise<T> => {
      const reply = await client.callTool({
        name,
        arguments: args,
        _meta: { [AGENT_ID_META_KEY]: chat },
      });
      const [first] = reply.content as Array<{ text?: string }>;
      if (reply.isError) throw new Error(`${name}: ${first?.text}`);
      return JSON.parse(first?.text ?? "{}") as T;
    },
    stop,
  };
}

async function main(): Promise<number> {
  try {
    preflight(docker, IMAGE);
  } catch (error) {
    console.log(`SKIP: ${getLoggableErrorSummary(error)}`);
    return 0;
  }

  const image = fixtureImage(docker, IMAGE, process.argv.slice(2));
  const home = mkdtempSync(join(tmpdir(), "background-ask-wait-"));
  const handle = newHandle(PURPOSE);
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  let wait: ReturnType<typeof Bun.spawn> | undefined;
  let sql: ReturnType<typeof postgres> | undefined;
  let containerId: string | undefined;
  try {
    const database = await startThrowawayPostgres(handle, PURPOSE, "postgres", docker, {
      image,
    });
    containerId = database.id;
    console.log("fixture", containerId, handle.name, PURPOSE);
    verifyContainer({ ...database, handle, image, purpose: PURPOSE }, docker);
    const url = `postgresql://postgres@127.0.0.1:${database.port}/postgres`;
    await runPostgresSchemaMigrations(url, { dryRun: false });
    sql = postgres(url, { max: 1, onnotice: () => {} });

    const project = join(home, "project");
    mkdirSync(join(project, ".minsky"), { recursive: true });
    for (const [name, content] of Object.entries({
      "config.yaml": "version: 1\ntasks:\n  backend: minsky\n",
      "config.local.yaml": `workspace:\n  mainPath: ${project}\n`,
    })) {
      writeFileSync(join(project, ".minsky", name), content);
    }
    const env = {
      HOME: home,
      BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
      PATH: `${resolve(process.execPath, "..")}:/usr/bin:/bin:/usr/sbin:/sbin`,
      TMPDIR: home,
      LANG: "C",
      MINSKY_STATE_DIR: join(home, ".local", "state", "minsky"),
      MINSKY_LOCAL_MCP_TOKEN_PATH: join(home, "token"),
      MINSKY_PERSISTENCE_BACKEND: "postgres",
      MINSKY_POSTGRES_URL: url,
      MINSKY_PERSISTENCE_POSTGRES_URL: url,
    };
    writeFileSync(env.MINSKY_LOCAL_MCP_TOKEN_PATH, TOKEN, { mode: 0o600 });

    const port = freePort();
    server = await startServer(env, project, port);
    const filed = await server.call<{ id: string; waiterId: string; waitCommand: string }>(
      ASKING_CHAT,
      "asks_create",
      {
        kind: "direction.decide",
        title: "Made-up question",
        question: "Choose one of these two made-up options.",
        whyOperator: "This checks a preference reserved to the mock operator.",
        whyNow: "The background wait fixture needs a choice before it can finish.",
        whyNotCovered: "A made-up question has no request behind it. Searched this script.",
        options: [
          { label: "First", value: "made-up-answer" },
          { label: "Second", value: "other" },
        ],
      }
    );
    const { id } = filed;
    check(Boolean(filed.waitCommand), "the synthetic filer received a wait command");

    // The chat corrects its question. The receipt is bound to the wording, so the edit ends
    // it, and the chat goes on with the receipt and the command that the edit returns.
    const edited = await server.call<{ waiterId?: string; waitCommand?: string }>(
      ASKING_CHAT,
      "asks_edit",
      {
        id,
        question: "Choose one of these two made-up options. Neither of them does anything.",
        options: [
          { label: "First", value: "made-up-answer", description: "Made up" },
          { label: "Second", value: "other" },
        ],
      }
    );
    const { waiterId = "", waitCommand = "" } = edited;
    check(
      waiterId !== "" && waiterId !== filed.waiterId && waitCommand.includes(waiterId),
      "the chat's own edit gives it a new receipt and command"
    );
    const stale = Bun.spawnSync([process.execPath, CLI, ...filed.waitCommand.split(" ").slice(1)], {
      cwd: project,
      env,
      timeout: START_TIMEOUT_MS,
    });
    check(
      stale.exitCode === 0 && JSON.parse(stale.stdout.toString()).status === "edited",
      "the command with the receipt from before the edit ends as edited"
    );
    const strangers = await server.call<{ waiterId?: string; receipt?: string }>(
      OTHER_CHAT,
      "asks_edit",
      { id, metadata: { note: "made-up note" } }
    );
    check(
      strangers.waiterId === undefined && strangers.receipt === undefined,
      "another chat's note on the ask leaves the receipt alone"
    );

    // A receipt is computed from the Ask as it was read. The statement that stores it has
    // to refuse an Ask that has changed since, and only a real database runs that statement.
    const asks = new DrizzleAskRepository(drizzle(sql));
    const asRead = await asks.getById(id);
    if (!asRead) throw new Error("the ask is not in the database");
    const receipt = {
      expected: String(asRead.metadata["blockingWaitDigest"]),
      next: "made-up-receipt",
    };
    const written = await asks.updateContentAndReceipt(
      id,
      { title: "Made-up title" },
      { ...receipt, scope: { ...asRead, title: "A title it never had" } }
    );
    check(
      written === null && (await asks.getById(id))?.title === asRead.title,
      "an edit that was read before the ask changed writes nothing"
    );

    const [program, ...words] = waitCommand.split(" ");
    check(program === "minsky", "the chat is given a minsky command");
    const output = join(home, "wait.log");
    wait = Bun.spawn([process.execPath, CLI, ...words], {
      cwd: project,
      env,
      stdout: Bun.file(output),
      stderr: Bun.file(`${output}.err`),
    });
    await Bun.sleep(WAIT_BEFORE_ANSWER_MS / 2);
    await sql`
      SELECT pg_terminate_backend(pid) FROM pg_stat_activity
      WHERE datname = current_database() AND pid <> pg_backend_pid()`;
    await server.stop();
    server = undefined;
    await Bun.sleep(WAIT_BEFORE_ANSWER_MS / 2);
    check(
      wait.exitCode === null,
      "it still waits after its connection was cut and the server stopped"
    );
    const memory = Bun.spawnSync(["ps", "-o", "rss=", "-p", String(wait.pid)], {
      timeout: 5000,
    }).stdout.toString();
    console.log(`memory of the waiting command: ${Math.round(Number(memory) / 1024)} MB`);

    server = await startServer(env, project, port);
    const response = { responder: "operator", payload: ANSWER, note: ANSWER_NOTE };
    const expected = { id, approved: false, payload: ANSWER, note: ANSWER_NOTE };
    await new DrizzleAskRepository(drizzle(sql)).respondAndClose(id, { response }, { response });
    const answered = performance.now();
    const code = await Promise.race([wait.exited, Bun.sleep(WAKE_LIMIT_MS)]);
    const text = readFileSync(output, "utf8");
    const errors = readFileSync(`${output}.err`, "utf8");
    check(code === 0, "it ended without an error within a minute of the answer");
    console.log(`${Math.round((performance.now() - answered) / 1000)} s after the answer`);
    const ended = JSON.parse(text) as FixtureResult;
    check(ended.id === id && ended.status === "ready", "it names the ask and says ready");
    check(
      withheldAnswer(ended, expected) &&
        [text, errors].every(
          (stream) =>
            !stream.includes(ANSWER.chosen) &&
            ANSWER_NOTE.split("\n").every((line) => !stream.includes(line))
        ),
      "the wake carries neither the answer nor its note"
    );

    const claim = (chat: string, receipt: string = waiterId) =>
      server?.call<FixtureResult>(chat, "asks_wait-for-response", {
        id,
        waiterId: receipt,
        claim: true,
      });
    const unarmed = (result: FixtureResult | undefined) =>
      result?.status === "unarmed" && withheldAnswer(result, expected);
    check(unarmed(await claim(OTHER_CHAT)), "another chat cannot take the answer");
    check(
      unarmed(await claim(ASKING_CHAT, filed.waiterId)),
      "the receipt from before the edit cannot take the answer"
    );
    check(
      tookAnswer(await claim(ASKING_CHAT), expected),
      "the owner receives the original choice and note together from the new server"
    );
    check(unarmed(await claim(ASKING_CHAT)), "nobody takes it twice");
  } finally {
    try {
      await closeAll([stopChild(wait), server?.stop(), sql?.end({ timeout: 5 })]);
    } finally {
      try {
        removeThrowawayPostgres(handle);
        verifyRemoved(handle, containerId, docker);
      } finally {
        rmSync(home, { recursive: true, force: true, maxRetries: 5 });
      }
    }
  }
  console.log("PASS");
  return 0;
}

process.exit(
  await main().catch((error) => {
    console.error(`FAIL: ${getLoggableErrorSummary(error)}`);
    return 1;
  })
);
