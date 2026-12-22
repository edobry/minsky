#!/usr/bin/env bun
/**
 * Live check of what happens to running calls when the local MCP server takes on new code (mt#5927).
 *
 * Starts a real `minsky mcp start --local-daemon` the way the tray does (one child, started again
 * when it exits), begins a commit whose hook takes minutes, then moves the checkout's HEAD so the
 * server becomes stale. It reports whether the commit's own reply arrived, what a second client saw
 * in the meantime, and when the new code answered.
 *
 * Isolation: its own port, state directory, token, config directory and git repositories, all in a
 * fresh temp directory, and no database. It never touches the live server.
 *
 * Usage:
 *   bun scripts/verify-local-mcp-restart.ts [--port 48893] [--call-seconds 180] [--cli <src/cli.ts>]
 *   bun scripts/verify-local-mcp-restart.ts --never-ending     # takes about 32 minutes
 *
 * `--cli` points the same check at another checkout, for example one without the change.
 * Exit code is 0 only when every check passes.
 */

import { execFileSync, spawn, type ChildProcess } from "child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";
import { DaemonClient } from "../src/mcp/shim/client";
import type { JsonRpcMessage } from "../src/mcp/shim/protocol";

const NEVER_SECONDS = 24 * 60 * 60;
/** The tray polls every 5 seconds, so that is how soon it notices an exit. */
const TRAY_POLL_MS = 5_000;
const SECOND_CLIENT_INTERVAL_MS = 1_000;
const BOOT_LIMIT_MS = 180_000;
/** How long the new code may take to answer once the last old call has ended. */
const REPLACED_WITHIN_MS = 60_000;
const COMMIT_MESSAGE = "fix: commit with a slow hook";

const args = process.argv.slice(2);
const option = (name: string): string | undefined => {
  const at = args.indexOf(name);
  return at === -1 ? undefined : args[at + 1];
};
const neverEnding = args.includes("--never-ending");
const port = Number(option("--port") ?? 48893);
const callSeconds = neverEnding ? NEVER_SECONDS : Number(option("--call-seconds") ?? 180);
const cli = resolve(option("--cli") ?? join(import.meta.dir, "..", "src", "cli.ts"));
if (port === 48765) throw new Error("48765 is the live server's port");

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
const started = Date.now();
const say = (line: string) =>
  process.stdout.write(`${((Date.now() - started) / 1000).toFixed(1).padStart(7)}s  ${line}\n`);

const root = mkdtempSync(join(tmpdir(), "minsky-restart-"));
const git = (repo: string, ...rest: string[]) =>
  execFileSync("git", ["-C", repo, ...rest], { env, timeout: 30_000, encoding: "utf8" }).trim();

function isolatedEnv(): NodeJS.ProcessEnv {
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !/^(MINSKY_|PG|GIT_|SUPABASE_)|DATABASE|POSTGRES/.test(name)
    )
  );
  return {
    ...inherited,
    MINSKY_STATE_DIR: join(root, "state"),
    MINSKY_LOCAL_MCP_TOKEN_PATH: join(root, "token"),
    XDG_CONFIG_HOME: join(root, "config"),
    MINSKY_MCP_DISABLE_NEVER_CONNECTED_EXIT: "1",
    GIT_CONFIG_GLOBAL: join(root, "gitconfig"),
  };
}
const env = isolatedEnv();

function createRepo(name: string): string {
  const repo = join(root, name);
  mkdirSync(join(repo, "src"), { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "src", "a.ts"), "export const a = 1;\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "first");
  return repo;
}

/** What the tray does: one child, started again at the first poll that finds it gone. */
function superviseLikeTheTray(checkout: string) {
  const logPath = join(root, "server.log");
  const log = openSync(logPath, "a");
  const exits: Array<number | null> = [];
  let child: ChildProcess;
  let stopped = false;
  const start = () => {
    child = spawn(
      "bun",
      ["run", cli, "mcp", "start", "--local-daemon", "--port", String(port), "--repo", checkout],
      { cwd: resolve(cli, "..", ".."), env, stdio: ["ignore", log, log], detached: true }
    );
    child.on("exit", (code) => {
      if (stopped) return;
      exits.push(code);
      say(`supervised process ${child.pid} exited with ${code}`);
      setTimeout(() => !stopped && start(), TRAY_POLL_MS);
    });
  };
  start();
  return {
    exits,
    logPath,
    stop() {
      stopped = true;
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch {
        // intentional-swallow: the group is already gone.
      }
    },
  };
}

interface Health {
  pid?: number;
  startedAt?: string;
  commit?: string;
}

async function readHealth(): Promise<Health | null> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/health`, {
      signal: AbortSignal.timeout(2_000),
      headers: { connection: "close" },
    });
    return (await response.json()) as Health;
  } catch {
    // intentional-swallow: "no answer" is the finding.
    return null;
  }
}

function listeners(): number[] {
  try {
    return execFileSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"], {
      encoding: "utf8",
      timeout: 10_000,
    })
      .split(/\s+/)
      .filter(Boolean)
      .map(Number);
  } catch {
    // intentional-swallow: lsof exits 1 when nothing listens.
    return [];
  }
}

let nextId = 1;
async function connect(name: string) {
  const client = new DaemonClient({
    url: `http://127.0.0.1:${port}/mcp`,
    authToken: readFileSync(env.MINSKY_LOCAL_MCP_TOKEN_PATH as string, "utf8").trim(),
    onLog: () => {},
  });
  const send = async (message: JsonRpcMessage): Promise<JsonRpcMessage | undefined> => {
    client.observeInbound(message);
    return (await Array.fromAsync(client.send(message))).at(-1);
  };
  await send({
    jsonrpc: "2.0",
    id: nextId++,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name, version: "1" },
    },
  });
  await send({ jsonrpc: "2.0", method: "notifications/initialized" });
  return (tool: string, toolArgs: Record<string, unknown>) =>
    send({
      jsonrpc: "2.0",
      id: nextId++,
      method: "tools/call",
      params: { name: tool, arguments: toolArgs },
    });
}

const results: Array<{ passed: boolean; name: string; detail: string }> = [];
function check(name: string, passed: boolean, detail: string): void {
  results.push({ passed, name, detail });
}

async function run(server: ReturnType<typeof superviseLikeTheTray>, checkout: string) {
  let first: Health | null = null;
  while (first === null) {
    if (Date.now() - started > BOOT_LIMIT_MS) throw new Error("the server did not start");
    await sleep(500);
    first = await readHealth();
  }
  say(`server up, answering process ${first.pid}`);

  const target = createRepo("target");
  const hook = join(target, ".git", "hooks", "pre-commit");
  writeFileSync(hook, `#!/bin/sh\nsleep ${callSeconds}\n`);
  chmodSync(hook, 0o755);
  writeFileSync(join(target, "src", "a.ts"), "export const a = 2;\n");

  const commit = await connect("long-call");
  const second = await connect("second-client");
  const callStarted = Date.now();
  let callEnded = 0;
  const call = commit("git_commit", { message: COMMIT_MESSAGE, all: true, repo: target })
    .then(
      (reply) => ({ reply, error: null }),
      (error: unknown) => ({ reply: undefined, error: String(error) })
    )
    .finally(() => (callEnded = Date.now()));
  await sleep(1_000);
  say(`commit started, its hook takes ${callSeconds}s`);

  writeFileSync(join(checkout, "src", "a.ts"), "export const a = 3;\n");
  git(checkout, "commit", "-qam", "new code");
  const staleAt = Date.now();
  say("checkout moved: the server is now stale");

  // A second client that never stops calling, until the new code has answered it.
  let answered = 0;
  const failed: string[] = [];
  let newAnswersAfterMs: number | null = null;
  let mostListeners = 0;
  const sinceStale = () => Date.now() - staleAt;
  while (
    callEnded === 0 ||
    (newAnswersAfterMs === null && Date.now() < callEnded + REPLACED_WITHIN_MS)
  ) {
    const reply = await second("debug_echo", { message: "hello" }).catch((error: unknown) => {
      failed.push(`${(sinceStale() / 1000).toFixed(1)}s: ${String(error).slice(0, 120)}`);
      return undefined;
    });
    if (reply?.result !== undefined) answered++;
    else if (reply !== undefined) failed.push(JSON.stringify(reply).slice(0, 160));
    const health = await readHealth();
    if (newAnswersAfterMs === null && health !== null && health.pid !== first.pid) {
      newAnswersAfterMs = sinceStale();
      say(`new process ${health.pid} answers, started ${health.startedAt}`);
    }
    mostListeners = Math.max(mostListeners, listeners().length);
    await sleep(SECOND_CLIENT_INTERVAL_MS);
  }

  const outcome = await call;
  const took = ((callEnded - callStarted) / 1000).toFixed(1);
  const shown = JSON.stringify(outcome.reply ?? outcome.error).slice(0, 420);
  say(`the commit's caller got, after ${took}s: ${shown}`);

  if (neverEnding) {
    check(
      "a call that never ends gets an error at the limit that says it may have taken effect",
      /may\s+have taken effect/.test(JSON.stringify(outcome.reply?.error ?? "")),
      `after ${took}s`
    );
    let gone = false;
    try {
      process.kill(first.pid as number, 0);
    } catch {
      // intentional-swallow: a signal that cannot be delivered means the process ended.
      gone = true;
    }
    check("the old server is gone after that", gone, `process ${first.pid}`);
  } else {
    const head = git(target, "log", "-1", "--format=%s");
    check(
      "the running commit finished and its own reply arrived",
      outcome.reply?.result !== undefined && head === COMMIT_MESSAGE,
      `after ${took}s; the repository's last commit is "${head}"`
    );
  }
  check(
    `new code answers within ${REPLACED_WITHIN_MS / 1000}s of the running call's end`,
    newAnswersAfterMs !== null,
    newAnswersAfterMs === null
      ? "never"
      : `${((staleAt + newAnswersAfterMs - callEnded) / 1000).toFixed(1)}s after it, ` +
          `${(newAnswersAfterMs / 1000).toFixed(1)}s after the checkout moved`
  );
  check(
    "the second client was answered every time",
    failed.length === 0 && answered > 0,
    `${answered} answered, ${failed.length} failed${failed[0] ? ` (first: ${failed[0]})` : ""}`
  );
  check(
    "never more than one listener on the port",
    mostListeners === 1,
    `at most ${mostListeners}`
  );
  check(
    "the supervised process exited once, cleanly",
    server.exits.length === 1 && server.exits[0] === 0,
    `exit codes: ${server.exits.join(", ") || "none"}`
  );
}

if (listeners().length > 0) throw new Error(`port ${port} is in use; pass --port`);
mkdirSync(join(root, "config"), { recursive: true });
writeFileSync(join(root, "gitconfig"), "[user]\n\tname = Check\n\temail = check@example.com\n");
say(`checking ${cli} in ${root}`);
const checkout = createRepo("checkout");
const server = superviseLikeTheTray(checkout);
try {
  await run(server, checkout);
} catch (error) {
  check("the check itself ran", false, String(error));
} finally {
  server.stop();
}
await sleep(6_000);
check("nothing listens after the stop", listeners().length === 0, `port ${port}`);

process.stdout.write("\n");
for (const { passed, name, detail } of results) {
  process.stdout.write(`[${passed ? "PASS" : "FAIL"}] ${name}: ${detail}\n`);
}
const allPassed = results.every((result) => result.passed);
if (allPassed) rmSync(root, { recursive: true, force: true });
else process.stdout.write(`\nServer log: ${server.logPath}\n`);
process.exit(allPassed ? 0 : 1);
