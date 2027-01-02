#!/usr/bin/env bun
/**
 * Checks chats whose Claude process runs only while it replies (mt#7117, ADR-047), with the real
 * server of the Cockpit, its real WebSocket and a real database.
 *
 *   bun scripts/verify-claude-per-reply.ts           a stand-in agent, no cost
 *   bun scripts/verify-claude-per-reply.ts --live    the real `claude` on haiku: 5 short replies
 *                                                    on your own sign-in
 *   ... --live --measure                             also times 10 replies with each transport
 *
 * Both use a private home and state folder and a throwaway Postgres in Docker, never the Cockpit
 * that runs on this machine. Needs Docker with the image pgvector/pgvector:pg17. Without it, or
 * without `claude` for --live, it says SKIP and exits 0. A failed check exits 1.
 *
 * What the page shows is computed here with the page's own code from the frames the server sends.
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import { safeTruncate } from "@minsky/shared/safe-truncate";
import { WebSocket } from "ws";
import { ChatFolder } from "../src/cockpit/claude-reply-folder";
import {
  allDrivenBlocks,
  createInitialDrivenAccumulatorState,
  foldDrivenSessionEvent,
} from "../src/cockpit/web/lib/driven-session-accumulator";
import { createIsolatedServices, freePort } from "../src/utils/test-utils/isolated-services";
import {
  docker,
  IMAGE,
  newHandle,
  preflight,
  removeThrowawayPostgres,
  startThrowawayPostgres,
  type Docker,
} from "./lib/throwaway-postgres";

const LIVE = process.argv.includes("--live");
const MEASURE = LIVE && process.argv.includes("--measure");
const PGVECTOR = "pgvector/pgvector:pg17";
const PER_REPLY = "claude-per-reply";
const PRESENT = "claude-stream-json";
const REPLIES = 10;

const withVector: Docker = (args) => docker(args.map((arg) => (arg === IMAGE ? PGVECTOR : arg)));

function skip(reason: string): never {
  console.log(`SKIP: ${reason}`);
  process.exit(0);
}

const realClaude = Bun.which("claude");
if (LIVE && !realClaude) skip("claude is not on PATH");
if (!existsSync(join(import.meta.dir, "../src/cockpit/web/dist/index.html"))) {
  skip("the page is not built. Run `bun run cockpit:build` first");
}
try {
  preflight(docker, PGVECTOR);
} catch (err) {
  skip(err instanceof Error ? err.message : String(err));
}

const services = createIsolatedServices();
const { cwd: home } = services.place();
const work = join(home, "work");
const bin = join(home, "bin");
const claudeHome = join(home, ".claude");
for (const dir of [work, bin, join(claudeHome, "projects"), join(home, ".config", "minsky")]) {
  mkdirSync(dir, { recursive: true });
}
writeFileSync(
  join(home, ".config", "minsky", "config.yaml"),
  "version: 1\ncockpit:\n  drivenSession:\n    processPerReply: true\n"
);
/** Claude's own folder for the conversations of this run. Removed at the end. */
let conversations: string | undefined;
if (LIVE) {
  // The real one needs your home and your user name for its sign-in. The server keeps its own home, and sees only the
  // conversations of this run, through a link.
  const slug = work.replace(/^\/var\//, "/private/var/").replace(/[^A-Za-z0-9]/g, "-");
  const real = join(homedir(), ".claude", "projects", slug);
  mkdirSync(real, { recursive: true });
  conversations = real;
  symlinkSync(real, join(claudeHome, "projects", slug));
  writeFileSync(
    join(bin, "claude"),
    `#!/bin/sh\nHOME='${homedir()}' USER='${userInfo().username}' exec '${realClaude}' "$@"\n`
  );
} else {
  const agent = join(import.meta.dir, "../src/cockpit/__fixtures__/stand-in-claude.ts");
  writeFileSync(
    join(bin, "claude"),
    `#!/bin/sh\nCLAUDE_CONFIG_DIR='${claudeHome}' exec '${process.execPath}' '${agent}' "$@"\n`
  );
}
chmodSync(join(bin, "claude"), 0o700);

const end = (text: string) => safeTruncate(text.trim(), 3000);

let failures = 0;
function check(what: string, ok: boolean, detail: unknown = ""): void {
  if (!ok) failures += 1;
  console.log(
    `${ok ? "PASS" : "FAIL"} ${what}${detail === "" ? "" : ` ${JSON.stringify(detail)}`}`
  );
}

async function until<T>(what: string, look: () => T | Promise<T>, ms = 60_000) {
  const end = performance.now() + ms;
  for (;;) {
    const found = await look();
    if (found) return found;
    if (performance.now() > end) throw new Error(`Never happened: ${what}`);
    await Bun.sleep(20);
  }
}

// ---------------------------------------------------------------------------------------------
// The server and a page
// ---------------------------------------------------------------------------------------------

async function startServer(database: Record<string, string>) {
  const port = await freePort();
  const env = { ...database, PATH: `${bin}:${process.env["PATH"] ?? ""}` };
  const args = ["cockpit", "start", "--port", String(port), "--no-dev-chromium"];
  const child = services.start(args, { env, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) {
    stream?.on("data", (chunk: unknown) => (output += String(chunk)));
  }
  const url = `http://127.0.0.1:${port}`;
  await until(
    "the server answers",
    async () => {
      if (child.exitCode !== null) throw new Error(`The server ended: ${end(output)}`);
      try {
        const health = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(2000) });
        return health.ok;
      } catch {
        // intentional-swallow: not listening yet
        return false;
      }
    },
    90_000
  );
  const token = readFileSync(join(services.stateDir(), "cockpit-token"), "utf8").trim();
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  return {
    url,
    headers,
    kill: async () => {
      const exited = new Promise((resolve) => child.on("exit", resolve));
      child.kill("SIGKILL");
      await exited;
    },
  };
}
type Server = Awaited<ReturnType<typeof startServer>>;

interface ChatSummary {
  sessionId: string;
  harnessSessionId: string | null;
  pid?: number;
  status: string;
}

async function newChat(server: Server, transportId?: string): Promise<string> {
  const response = await fetch(`${server.url}/api/driven-session`, {
    method: "POST",
    headers: server.headers,
    body: JSON.stringify({ cwd: work, ...(LIVE ? { model: "haiku" } : {}), transportId }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`Could not start a chat: ${await response.text()}`);
  return ((await response.json()) as ChatSummary).sessionId;
}

async function summaryOf(server: Server, chat: string): Promise<ChatSummary | undefined> {
  const response = await fetch(`${server.url}/api/driven-session`, {
    headers: server.headers,
    signal: AbortSignal.timeout(10_000),
  });
  const { sessions } = (await response.json()) as { sessions: ChatSummary[] };
  return sessions.find(({ sessionId }) => sessionId === chat);
}

/** What the newest replies left, for a check that failed. */
function printReplies(): void {
  const root = join(services.stateDir(), "drives");
  const chats = existsSync(root) ? readdirSync(root).filter((name) => !name.startsWith(".")) : [];
  for (const chat of chats) {
    for (const n of readdirSync(join(root, chat)).filter((name) => /^\d+$/.test(name))) {
      const dir = join(root, chat, n);
      console.log(`--- reply ${n} of ${chat}: ${readdirSync(dir).join(" ")}`);
      for (const name of ["pid", "end.json", "err.txt", "out.jsonl"]) {
        const path = join(dir, name);
        if (existsSync(path)) console.log(`${name}: ${end(readFileSync(path, "utf8"))}`);
      }
    }
  }
}

/** A page that is opened on a chat. It connects again until the server lets it in. */
async function openPage(server: Server, chat: string) {
  let state = createInitialDrivenAccumulatorState();
  const frames: Array<{ at: number; payload: Record<string, unknown> }> = [];
  const connect = () =>
    new Promise<WebSocket | null>((resolve) => {
      const address = `${server.url.replace("http", "ws")}/api/driven-session/${chat}/ws`;
      const socket = new WebSocket(address, {
        headers: { authorization: server.headers.authorization },
      });
      socket.on("message", (data: unknown) => {
        const payload = JSON.parse(String(data)) as Record<string, unknown>;
        frames.push({ at: performance.now(), payload });
        state = foldDrivenSessionEvent(state, payload);
      });
      socket.on("open", () => resolve(socket));
      socket.on("error", () => resolve(null));
    });
  const socket = await until("the page connects", connect);
  const count = (type: string) => frames.filter(({ payload }) => payload["type"] === type).length;
  return {
    frames,
    count,
    send: (text: string) => {
      const sentAt = performance.now();
      socket.send(JSON.stringify({ text }));
      return sentAt;
    },
    stop: () => socket.send(JSON.stringify({ type: "stop" })),
    close: () => socket.close(),
    /** The texts of the chat in order, as the page has them. */
    texts: (): string[] =>
      allDrivenBlocks(state).flatMap(({ rawJsonlType, content }) => {
        const parts = (content as { content?: unknown }).content;
        const list = Array.isArray(parts) ? parts : [{ type: "text", text: parts }];
        return list
          .filter((part: { type?: string }) => part.type === "text")
          .map((part: { text?: string }) => `${rawJsonlType}: ${part.text}`);
      }),
    awaitsInput: () => state.interactionState === "awaiting-input",
  };
}
type Page = Awaited<ReturnType<typeof openPage>>;

// ---------------------------------------------------------------------------------------------
// Processes
// ---------------------------------------------------------------------------------------------

interface Row {
  pid: number;
  parent: number;
  kb: number;
  command: string;
}

function processes(): Row[] {
  const ps = Bun.spawnSync(["ps", "-axo", "pid=,ppid=,rss=,comm="], { timeout: 5000 });
  return ps.stdout
    .toString()
    .split("\n")
    .flatMap((line) => {
      const [, pid, parent, kb, command] = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line) ?? [];
      return pid
        ? [{ pid: Number(pid), parent: Number(parent), kb: Number(kb), command: command ?? "" }]
        : [];
    });
}

function familyOf(pid: number): Row[] {
  const all = processes();
  const family = all.filter((row) => row.pid === pid);
  for (const member of family) family.push(...all.filter((row) => row.parent === member.pid));
  return family;
}

const chatDir = (chat: string) => join(services.stateDir(), "drives", chat);
const isRunning = (pid: number) => processes().some((row) => row.pid === pid);

/** The process of the chat's newest reply, which may have ended. */
function replyPid(chat: string): number {
  const dir = join(services.stateDir(), "drives", chat);
  const replies = existsSync(dir) ? readdirSync(dir).filter((name) => /^\d+$/.test(name)) : [];
  const newest = Math.max(0, ...replies.map(Number));
  const path = join(dir, String(newest), "pid");
  return existsSync(path) ? parseInt(readFileSync(path, "utf8"), 10) : 0;
}

const seenPids = new Set<number>();
function watchPid(chat: string): number {
  const pid = replyPid(chat);
  if (pid > 0) seenPids.add(pid);
  return pid;
}

/** The newest reply of the chat is over and settled, and its process is gone. */
const settled = (chat: string, atLeast = 1) =>
  until(`reply ${atLeast} is over`, () => {
    watchPid(chat);
    const dir = join(services.stateDir(), "drives", chat);
    const newest = Math.max(
      0,
      ...readdirSync(dir)
        .filter((name) => /^\d+$/.test(name))
        .map(Number)
    );
    return newest >= atLeast && existsSync(join(dir, String(newest), "end.json"));
  });

// ---------------------------------------------------------------------------------------------
// The checks
// ---------------------------------------------------------------------------------------------

/** The numbers of the cost rows of a chat, from the database. */
let costRows: (chat: string) => number[] = () => [];

const LONG = LIVE
  ? "Run the shell command `sleep 12; echo WALNUT` with your Bash tool in the foreground. Then reply with exactly: WALNUT done"
  : "slow 60";
const LONG_ANSWER = LIVE ? /assistant: .*WALNUT done/ : /assistant: answer to slow 60/;
const STUCK = LIVE
  ? "Run the shell command `sleep 611` with your Bash tool in the foreground."
  : "child";

/** Long enough into the reply that a process works on it. */
async function underWay(page: Page): Promise<void> {
  await until("the reply is under way", () => page.count(LIVE ? "assistant" : "stream_event") > 0);
}

/** A chat of two days ago with a message that was never sent. Returns its folder. */
function leaveOldMessage(): string {
  const root = join(services.stateDir(), "drives");
  const folder = new ChatFolder("nobody-knows", root);
  folder.open(crypto.randomUUID());
  folder.enqueue({ id: crypto.randomUUID(), text: "old", line: "{}" });
  const then = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
  const paths = readdirSync(folder.dir, { recursive: true }).map((name) =>
    join(folder.dir, String(name))
  );
  for (const path of [...paths, folder.dir]) utimesSync(path, then, then);
  return folder.dir;
}

async function checkRestart(database: Record<string, string>, first: Server): Promise<Server> {
  const chat = await newChat(first);
  const page = await openPage(first, chat);
  page.send(LIVE ? "Reply with exactly: first" : "first");
  await until("the first answer", () =>
    page.texts().some((text) => /^assistant: .*first/.test(text))
  );
  await settled(chat);
  check("no process between replies", !isRunning(watchPid(chat)));
  page.send(LONG);
  await until("the next reply", () => replyPid(chat) > 0 && isRunning(replyPid(chat)));
  await underWay(page);
  await Bun.sleep(1500);
  const pid = watchPid(chat);
  await first.kill();
  check("the reply runs on when the server is killed", isRunning(pid), { pid });
  await Bun.sleep(1000);

  const unknown = leaveOldMessage();
  const second = await startServer(database);
  await until("the database is asked about an old chat nobody knows", () => !existsSync(unknown));
  check("a message of a chat the database does not know is removed after its time", true);
  const again = await openPage(second, chat);
  await until("the whole reply", () => again.texts().some((text) => LONG_ANSWER.test(text)));
  await settled(chat, 2);
  const texts = again.texts();
  const count = (pattern: RegExp) => texts.filter((text) => pattern.test(text)).length;
  check("after the restart the page shows the reply once", count(LONG_ANSWER) === 1, texts);
  check("and its question once", texts.filter((text) => text === `user: ${LONG}`).length === 1);
  check("and the turn before it once", count(/^assistant: .*first/) === 1);
  check("no agent was started again", watchPid(chat) === pid);
  check("its process is gone", !isRunning(pid));
  again.send(LIVE ? "Which word did the command print? One word." : "after");
  await until("an answer after the restart", () => {
    return again
      .texts()
      .some((text) => (LIVE ? /assistant: .*WALNUT\W*$/i : /answer to after/).test(text));
  });
  await settled(chat, 3);
  // Three replies, the second of them reported by two servers.
  const rows = await until("the cost rows", () => {
    const found = costRows(chat);
    return found.length >= 3 ? found : null;
  });
  check("each reply has one cost row, numbered on", rows.join() === "0,1,2", rows);
  again.close();
  return second;
}

async function checkStop(server: Server): Promise<void> {
  const chat = await newChat(server);
  const page = await openPage(server, chat);
  page.send(STUCK);
  const pid = await until("a process", () => watchPid(chat));
  const command = await until("its command", () =>
    familyOf(pid).find((row) => /sleep/.test(row.command))
  );
  page.stop();
  await settled(chat);
  check("a stop ends the process", !isRunning(pid));
  check("and the command it ran", !isRunning(command.pid));
  await until("the composer opens", () => page.awaitsInput());
  page.send(LIVE ? "Reply with exactly: onward" : "onward");
  await until("an answer after the stop", () =>
    page.texts().some((text) => /^assistant: .*onward/.test(text))
  );
  check("the chat goes on after a stop", true);
  await settled(chat, 2);
  page.close();
}

/** One server owns the chats. The other says so, and takes them over when the first is killed. */
async function checkTwoOwners(database: Record<string, string>, first: Server): Promise<void> {
  const second = await startServer(database);
  const chat = await newChat(first);
  const left = await openPage(first, chat);
  left.send("slow 60");
  const pid = await until("a process", () => watchPid(chat));
  await underWay(left);

  const right = await openPage(second, chat);
  const says = () =>
    right.frames.some(({ payload }) => /Another Cockpit/.test(String(payload["message"])));
  await until("the reason", says);
  check("the page of the other server says who runs the chat", says());
  const stop = await fetch(`${second.url}/api/driven-session/${chat}/stop`, {
    method: "POST",
    headers: second.headers,
    signal: AbortSignal.timeout(10_000),
  });
  check("it does not stop the reply", stop.status === 409 && isRunning(pid), stop.status);
  const other = await newChat(second);
  check("a new chat there gets the present transport", !existsSync(chatDir(other)));
  right.close();

  await first.kill();
  const again = await until("the other server takes over", async () => {
    const page = await openPage(second, chat);
    if (page.frames.every(({ payload }) => payload["type"] !== "minsky_error")) return page;
    page.close();
    await Bun.sleep(1000);
    return null;
  });
  await until("the whole reply", () => again.texts().some((text) => LONG_ANSWER.test(text)));
  again.send("after");
  await until("the next answer", () => again.texts().some((text) => /answer to after/.test(text)));
  await settled(chat, 2);
  check("the other server took the chat over with its reply", !isRunning(pid));
  again.close();
  await second.kill();
}

const median = (values: number[]) =>
  [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0;

async function measure(server: Server, transportId: string) {
  const chat = await newChat(server, transportId);
  const page = await openPage(server, chat);
  const firstWords: number[] = [];
  const idleMb: number[] = [];
  for (let i = 1; i <= REPLIES; i++) {
    const from = page.frames.length;
    const sentAt = page.send(`Reply with exactly: word ${i}`);
    const words = await until("the first words", () =>
      page.frames.slice(from).find(({ payload }) => {
        const event = payload["event"] as { delta?: { type?: string } } | undefined;
        return event?.delta?.type === "text_delta";
      })
    );
    firstWords.push(Math.round(words.at - sentAt));
    await until("the result", () =>
      page.frames.slice(from).some(({ payload }) => payload["type"] === "result")
    );
    if (transportId === PER_REPLY) await settled(chat, i);
    await Bun.sleep(1500);
    const pid = transportId === PER_REPLY ? watchPid(chat) : (await summaryOf(server, chat))?.pid;
    const family = pid ? familyOf(pid) : [];
    idleMb.push(Math.round(family.reduce((sum, row) => sum + row.kb, 0) / 1024));
  }
  page.stop();
  page.close();
  return {
    transportId,
    replies: REPLIES,
    firstWordsMs: { median: median(firstWords), all: firstWords },
    idleMb: { median: median(idleMb), all: idleMb },
  };
}

// ---------------------------------------------------------------------------------------------

const handle = newHandle("claude-per-reply");
const summary: Record<string, unknown> = { mode: LIVE ? "live" : "stand-in" };
try {
  const { id, port } = await startThrowawayPostgres(
    handle,
    "claude-per-reply",
    "postgres",
    withVector
  );
  const vector = docker(["exec", id, "psql", "-U", "postgres", "-c", "CREATE EXTENSION vector"]);
  if (!vector.ok) throw new Error(`Could not add pgvector: ${vector.stderr}`);
  costRows = (chat) => {
    const sql = `SELECT turn_index FROM driven_session_cost WHERE local_id = '${chat}' ORDER BY 1`;
    const { stdout } = docker(["exec", id, "psql", "-U", "postgres", "-Atc", sql]);
    return stdout.trim().split("\n").filter(Boolean).map(Number);
  };
  const database = {
    MINSKY_PERSISTENCE_BACKEND: "postgres",
    MINSKY_PERSISTENCE_POSTGRES_URL: `postgresql://postgres@127.0.0.1:${port}/postgres`,
  };
  const migrated = services.run(["persistence", "migrate", "--execute"], {
    env: database,
    timeout: 120_000,
  });
  if (migrated.status !== 0) throw new Error(`Migration failed: ${end(migrated.stderr)}`);

  const server = await checkRestart(database, await startServer(database));
  await checkStop(server);
  if (MEASURE) {
    summary["measurements"] = [await measure(server, PRESENT), await measure(server, PER_REPLY)];
  }
  if (!LIVE) await checkTwoOwners(database, server);
  check("no process of a reply is left", ![...seenPids].some(isRunning), [...seenPids].length);
} catch (err) {
  failures += 1;
  console.log(`FAIL ${getLoggableErrorSummary(err)}`);
  printReplies();
} finally {
  // Only processes this run started: their pids were read from its own state folder.
  for (const pid of seenPids) {
    for (const row of isRunning(pid) ? familyOf(pid) : []) process.kill(row.pid, "SIGKILL");
  }
  await services.stop();
  if (conversations) rmSync(conversations, { recursive: true, force: true });
  removeThrowawayPostgres(handle);
}
summary["failures"] = failures;
console.log(JSON.stringify(summary, null, 2));
process.exit(failures > 0 ? 1 : 0);
