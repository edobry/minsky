#!/usr/bin/env bun
/**
 * Proves that the MCP server answers other callers while it starts and deletes a workspace
 * (mt#5905).
 *
 * Starts its own server on a free port, with a temporary home folder, a throwaway Docker database
 * and a made-up repository whose install takes some seconds and writes many files. Then it calls
 * `session_start` and `session_delete` and asks for `/health` ten times a second meanwhile. It
 * never reads the user's configuration, workspaces or database, and reaches no other machine.
 *
 *   bun scripts/verify-server-stays-responsive.ts
 *   bun scripts/verify-server-stays-responsive.ts --source /path/to/another/checkout
 *
 * Exit 0: no answer took longer than `--max-ms` (default 2000). Exit 1: one did, or the run
 * failed. Without Docker it skips with exit 0.
 */
import "reflect-metadata";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import { runPostgresSchemaMigrations } from "@minsky/domain/persistence/postgres-migration-operations";
import {
  docker,
  IMAGE,
  newHandle,
  preflight,
  removeThrowawayPostgres,
  startThrowawayPostgres,
  type Docker,
} from "./lib/throwaway-postgres";

/** The schema needs pgvector. Same container limits, labels and clean-up as the plain image. */
const PGVECTOR_IMAGE = "pgvector/pgvector:pg17";
const pgvectorDocker: Docker = (args) =>
  docker(args.map((arg) => (arg === IMAGE ? PGVECTOR_IMAGE : arg)));

const PURPOSE = "server-responsive";
/** Protects nothing: the server listens on 127.0.0.1 for a minute, over a made-up database. */
const TOKEN = "made-up-token";
const REPO_URL = "https://github.com/made-up/project.git";
const ASK_EVERY_MS = 100;
const START_TIMEOUT_MS = 90_000;
const CALL_TIMEOUT_MS = 5 * 60_000;

/** What the made-up package does when it is installed: wait, then write as many files as a real one. */
const POSTINSTALL = `
import { mkdirSync, writeFileSync } from "node:fs";
await Bun.sleep(6_000);
for (let d = 0; d < 600; d++) {
  mkdirSync(\`node_modules/made-up/\${d}\`, { recursive: true });
  for (let f = 0; f < 60; f++) writeFileSync(\`node_modules/made-up/\${d}/\${f}.js\`, "// made up");
}
`;

function run(command: string[], cwd: string, env: Record<string, string>): void {
  const result = Bun.spawnSync(command, { cwd, env, stdout: "pipe", stderr: "pipe" });
  if (!result.success) throw new Error(`${command.join(" ")}: ${result.stderr.toString()}`);
}

/** A repository, and an "origin" that git finds on this disk instead of at the made-up address. */
function makeProject(home: string, env: Record<string, string>): string {
  const project = join(home, "project");
  const origin = join(home, "origin.git");
  mkdirSync(join(project, ".minsky"), { recursive: true });
  const files = {
    [join(home, ".gitconfig")]:
      `[user]\n name = Made Up\n email = made-up@example.invalid\n[init]\n defaultBranch = main\n` +
      `[url "${origin}"]\n insteadOf = ${REPO_URL}\n`,
    [join(project, ".gitignore")]: "node_modules\n",
    [join(project, ".minsky", "config.yaml")]:
      `version: 1\ntasks:\n  backend: minsky\nrepository:\n  backend: github\n  url: ${REPO_URL}\n` +
      `  github:\n    owner: made-up\n    repo: project\n`,
    [join(project, ".minsky", "config.local.yaml")]: `workspace:\n  mainPath: ${project}\n`,
    [join(project, "package.json")]: JSON.stringify({
      name: "made-up",
      scripts: { postinstall: "bun postinstall.ts" },
    }),
    [join(project, "bun.lock")]: JSON.stringify({
      lockfileVersion: 1,
      workspaces: { "": { name: "made-up" } },
      packages: {},
    }),
    [join(project, "postinstall.ts")]: POSTINSTALL,
  };
  for (const [path, content] of Object.entries(files)) writeFileSync(path, content);
  run(["git", "init", "--quiet", "--bare", origin], home, env);
  run(["git", "init", "--quiet"], project, env);
  run(["git", "add", "--all"], project, env);
  run(["git", "commit", "--quiet", "--message", "Made up"], project, env);
  run(["git", "remote", "add", "origin", REPO_URL], project, env);
  run(["git", "push", "--quiet", "origin", "main"], project, env);
  return project;
}

function freePort(): number {
  const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
  const { port } = probe;
  probe.stop(true);
  if (!port) throw new Error("no free port");
  return port;
}

/** Milliseconds until `/health` answers. A refused connection rejects. */
async function askHealth(base: string): Promise<number> {
  const asked = performance.now();
  await (await fetch(`${base}/health`, { signal: AbortSignal.timeout(CALL_TIMEOUT_MS) })).text();
  return performance.now() - asked;
}

/** Run `job` and ask for `/health` all the while. Resolves with the slowest answer. */
async function whileAsking<T>(base: string, job: () => Promise<T>) {
  const answers: Promise<number>[] = [];
  const timer = setInterval(() => answers.push(askHealth(base)), ASK_EVERY_MS);
  const started = performance.now();
  try {
    const result = await job();
    const jobMs = performance.now() - started;
    return { result, jobMs, slowestMs: Math.max(...(await Promise.all(answers))) };
  } finally {
    clearInterval(timer);
  }
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      source: { type: "string", default: resolve(import.meta.dir, "..") },
      "max-ms": { type: "string", default: "2000" },
    },
  });
  const maxMs = Number(values["max-ms"]);
  if (!(maxMs > 0)) throw new Error("usage: [--source checkout] [--max-ms N]");

  try {
    preflight(pgvectorDocker);
  } catch (error) {
    console.log(`SKIP: ${getLoggableErrorSummary(error)}`);
    return 0;
  }

  const home = mkdtempSync(join(tmpdir(), "server-responsive-"));
  const handle = newHandle(PURPOSE);
  let server: ReturnType<typeof Bun.spawn> | undefined;
  try {
    const database = await startThrowawayPostgres(handle, PURPOSE, "postgres", pgvectorDocker);
    const url = `postgresql://postgres@127.0.0.1:${database.port}/postgres`;
    await runPostgresSchemaMigrations(url, { dryRun: false });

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
    const project = makeProject(home, env);
    writeFileSync(env.MINSKY_LOCAL_MCP_TOKEN_PATH, TOKEN, { mode: 0o600 });
    const port = freePort();
    const base = `http://127.0.0.1:${port}`;
    const logPath = join(home, "server.log");
    const cli = join(values.source, "src", "cli.ts");
    server = Bun.spawn(
      // eslint-disable-next-line custom/require-isolated-service-start -- `env` above holds its own home folder and a throwaway database
      [process.execPath, cli, "mcp", "start", "--local-daemon", `--port=${port}`],
      { cwd: project, env, stdout: Bun.file(logPath), stderr: Bun.file(logPath) }
    );
    const deadline = performance.now() + START_TIMEOUT_MS;
    // intentional-swallow: a refused connection means "not up yet"; the deadline reports it
    while (!(await askHealth(base).catch(() => 0))) {
      if (server.exitCode !== null || performance.now() > deadline) {
        throw new Error(
          `the server did not start:\n${readFileSync(logPath, "utf8").slice(-2_000)}`
        );
      }
      await Bun.sleep(250);
    }

    const client = new Client({ name: "made-up-client", version: "0.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${TOKEN}` } },
      })
    );
    const call = async (name: string, args: Record<string, unknown>) => {
      const reply = await client.callTool({ name, arguments: args }, { timeout: CALL_TIMEOUT_MS });
      const [first] = reply.content as Array<{ text?: string }>;
      if (reply.isError) throw new Error(`${name}: ${first?.text}`);
      return JSON.parse(first?.text ?? "{}") as Record<string, unknown>;
    };

    const start = await whileAsking(base, () =>
      call("session_start", { description: "Made-up task" })
    );
    const session = start.result["session"] as { sessionId: string; dependencies?: unknown };
    const remove = await whileAsking(base, () =>
      call("session_delete", {
        sessionId: session.sessionId,
        overrideReason: "made-up workspace of a test run",
      })
    );
    await client.close();

    console.log(`dependencies: ${JSON.stringify(session.dependencies)}`);
    console.log(`deleted: ${JSON.stringify(remove.result)}`);
    for (const [name, { jobMs, slowestMs }] of Object.entries({ start, delete: remove })) {
      console.log(
        `session_${name}: took ${Math.round(jobMs)} ms, ` +
          `slowest /health answer meanwhile ${Math.round(slowestMs)} ms`
      );
    }
    for (const line of readFileSync(logPath, "utf8").split("\n")) {
      if (line.includes("[event-loop-stall]")) console.log(`server log: ${line}`);
    }
    const slowest = Math.max(start.slowestMs, remove.slowestMs);
    console.log(slowest <= maxMs ? "PASS" : `FAIL: an answer took longer than ${maxMs} ms`);
    return slowest <= maxMs ? 0 : 1;
  } finally {
    server?.kill();
    await server?.exited;
    removeThrowawayPostgres(handle);
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  }
}

process.exit(
  await main().catch((error) => {
    console.error(`FAIL: ${getLoggableErrorSummary(error)}`);
    return 1;
  })
);
