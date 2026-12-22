#!/usr/bin/env bun
/**
 * Runs every Minsky program at the same time against one throwaway database, each with its
 * own login from deploy/minikube/logins.sql, and lets each do real work (mt#6014).
 *
 *   bun scripts/verify-programs-on-own-logins.ts [--keep-logs]
 *
 * One line per program: the work it did, how many rows it wrote as its own login, and every
 * right that the database refused it. The writes and refusals come from the database's own
 * log, so an error that a program swallows still counts.
 *
 * Then the switch, with the real command `select-local-database.ts`: a second database stands
 * in for the old one. During a hold, a write by hand through the command line, a workspace
 * script and a hook is refused, and the old database refuses a program that knows no hold.
 * Afterwards the same three write to the new one, and `restore` leads back.
 *
 * Nothing reaches the network: GitHub and `claude` are stand-ins, and all data is generated.
 * Skips when Docker or the image is missing.
 */
import "reflect-metadata";
import { createHmac, generateKeyPairSync } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import postgres from "postgres";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import { runPostgresSchemaMigrations } from "@minsky/domain/persistence/postgres-migration-operations";
import {
  assert,
  command,
  IMAGE,
  lab,
  labPreflight,
  operator,
  quietly,
  ROOT,
  startLab,
  stopLab,
  urlOf,
} from "./lib/database-logins-lab";
import {
  docker,
  newHandle,
  removeThrowawayPostgres,
  startThrowawayPostgres,
} from "./lib/throwaway-postgres";

const CLI = join(ROOT, "src/cli.ts");
const TOKEN = "made-up-token";
const WEBHOOK_SECRET = "made-up-webhook-secret";
const START_TIMEOUT_MS = 60_000;
const WORK_TIMEOUT_MS = 60_000;
const REPO = "made-up/project";

const children: ReturnType<typeof Bun.spawn>[] = [];
const logs = join(lab.home, "logs");
const bin = join(lab.home, "bin");
const project = join(lab.home, "project");
let failures = 0;

async function until(what: string, timeoutMs: number, done: () => unknown): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!(await done())) {
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(200);
  }
}

function freePort(): number {
  const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
  const { port } = probe;
  probe.stop(true);
  assert(port, "no free port");
  return port;
}

const baseEnv = (): Record<string, string> => ({
  HOME: lab.home,
  XDG_CONFIG_HOME: join(lab.home, ".config"),
  MINSKY_STATE_DIR: join(lab.home, ".local/state/minsky"),
  MINSKY_LOCAL_MCP_TOKEN_PATH: join(lab.home, "token"),
  TMPDIR: lab.home,
  PATH: `${bin}:${join(process.execPath, "..")}:/usr/bin:/bin:/usr/sbin:/sbin`,
  LANG: "C",
  OPENAI_API_KEY: "made-up",
  OPENAI_BASE_URL: `http://127.0.0.1:${network.port}/v1`,
});

/** What the tray sets for a service (cockpit-tray/src-tauri/src/supervisor/service_db.rs). */
function serviceEnv(login: string): Record<string, string> {
  const url = urlOf(login);
  return {
    MINSKY_PERSISTENCE_BACKEND: "postgres",
    MINSKY_POSTGRES_URL: url,
    MINSKY_PERSISTENCE_POSTGRES_URL: url,
    MINSKY_POSTGRES_SESSION_URL: url,
    MINSKY_PERSISTENCE_POSTGRES_TLS_DIR: join(lab.clients, login),
    MINSKY_AUTO_MIGRATE: "false",
  };
}

const tail = (text: string): string => text.trim().split("\n").slice(-15).join("\n");

const logOf = (name: string): string => {
  const file = join(logs, `${name}.log`);
  return readFileSync(file, "utf8");
};

/** Start a long-running program and wait until it answers. */
async function start(
  name: string,
  args: string[],
  env: Record<string, string>,
  health: string,
  cwd = project
): Promise<void> {
  const log = Bun.file(join(logs, `${name}.log`));
  const child = Bun.spawn([process.execPath, "--no-env-file", ...args], {
    cwd,
    env: { ...baseEnv(), ...env },
    stdin: "ignore",
    stdout: log,
    stderr: log,
  });
  children.push(child);
  await until(`${name} to answer\n${name}`, START_TIMEOUT_MS, async () => {
    if (child.exitCode !== null) throw new Error(`${name} ended:\n${tail(logOf(name))}`);
    try {
      return (await fetch(health, { signal: AbortSignal.timeout(2_000) })).ok;
    } catch {
      // intentional-swallow: not listening yet; the deadline above reports it
      return false;
    }
  });
}

/** Run a program to its end. */
function run(name: string, args: string[], env: Record<string, string> = {}, stdin = ""): string {
  const input = join(lab.home, "stdin");
  writeFileSync(input, stdin);
  const shell = ["/bin/sh", "-c", 'in="$1"; shift; exec "$@" <"$in"', "sh", input];
  const result = Bun.spawnSync([...shell, process.execPath, "--no-env-file", ...args], {
    cwd: project,
    env: { ...baseEnv(), ...env },
    stdout: "pipe",
    stderr: "pipe",
    timeout: WORK_TIMEOUT_MS,
  });
  const output = `${result.stdout}\n${result.stderr}`;
  writeFileSync(join(logs, `${name}.log`), output);
  if (!result.success) throw new Error(`${name} failed:\n${tail(output)}`);
  return result.stdout.toString();
}

const databaseLog = (login: string): string[] => {
  const all = Bun.spawnSync(["docker", "logs", lab.container], { stdout: "pipe", stderr: "pipe" });
  return all.stderr
    .toString()
    .split("\n")
    .filter((line) => line.startsWith(`${login}|`));
};

/** Do the work, then read from the database's log what the login wrote and was refused. */
async function check(program: string, login: string, work: () => unknown): Promise<void> {
  const problems: string[] = [];
  let note = "";
  try {
    note = String((await work()) ?? "");
  } catch (error) {
    problems.push(getLoggableErrorSummary(error));
  }
  const lines = databaseLog(login);
  const refused = new Set(
    lines.flatMap((line) => /ERROR: {2}(permission denied.*|must be owner.*)/.exec(line)?.[1] ?? [])
  );
  problems.push(...[...refused].map((what) => `the database refused: ${what}`));
  const writes = lines.filter((line) => /\b(insert into|update|delete from)\b/i.test(line)).length;
  if (problems.length > 0) failures++;
  const status = problems.length > 0 ? "FAIL" : "PASS";
  console.log(`${status}  ${program} as ${login}: ${note || "no work done"}, ${writes} writes`);
  for (const problem of problems) console.log(`      ${problem}`);
}

const count = (table: string, where = "true"): number =>
  Number(operator(`SELECT count(*) FROM public.${table} WHERE ${where}`));

// --- Stand-ins ---------------------------------------------------------------

const HEAD = "a".repeat(40);
let merged = false;
const repository = { name: "project", full_name: REPO, owner: { login: "made-up" } };
const pull = () => ({
  number: 7,
  title: "feat(mt#2): Made up",
  body: "<!-- minsky:tier=3 -->\nMade up",
  state: merged ? "closed" : "open",
  draft: false,
  merged,
  merged_at: merged ? new Date().toISOString() : null,
  merge_commit_sha: merged ? "c".repeat(40) : null,
  changed_files: 1,
  user: { login: "made-up-author" },
  head: { sha: HEAD, ref: "task/mt-2", repo: repository },
  base: { sha: "b".repeat(40), ref: "main", repo: repository },
});

/** GitHub and the embeddings service. */
const network = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request) {
    const { pathname } = new URL(request.url);
    if (pathname === "/v1/embeddings") {
      const { input } = (await request.json()) as { input: string | string[] };
      const embedding = Array.from({ length: 1536 }, (_, i) => (i === 0 ? 1 : 0));
      const data = [input].flat().map((_, index) => ({ index, embedding }));
      return Response.json({
        data,
        model: "made-up",
        usage: { prompt_tokens: 1, total_tokens: 1 },
      });
    }
    if (pathname.endsWith("/access_tokens")) {
      const expires = new Date(Date.now() + 3_600_000).toISOString();
      return Response.json({ token: TOKEN, expires_at: expires }, { status: 201 });
    }
    if (pathname === "/app") return Response.json({ slug: "made-up-reviewer" });
    if (pathname.endsWith("/pulls/7")) {
      return request.headers.get("accept")?.includes("diff")
        ? new Response(
            "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new\n"
          )
        : Response.json(pull());
    }
    if (pathname.endsWith("/pulls/7/files")) {
      const patch = "@@ -1 +1 @@\n-old\n+new";
      const file = { filename: "a.ts", status: "modified", additions: 1, deletions: 1, patch };
      return Response.json([file]);
    }
    if (pathname === "/graphql") {
      const reviewThreads = { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } };
      return Response.json({ data: { repository: { pullRequest: { reviewThreads } } } });
    }
    if (pathname.endsWith("/check-runs") && request.method === "GET") {
      return Response.json({ total_count: 0, check_runs: [] });
    }
    if (request.method === "GET") return Response.json([]);
    const review = { id: 1, state: "COMMENTED", commit_id: HEAD, html_url: "https://x.invalid" };
    return Response.json(review, { status: 201 });
  },
});

function writeStandIns(): void {
  for (const dir of [logs, bin, project]) mkdirSync(dir, { recursive: true });
  const claude = {
    subtype: "success",
    is_error: false,
    usage: { input_tokens: 1, output_tokens: 1 },
    structured_output: {
      findings: [
        {
          severity: "NON-BLOCKING",
          file: "a.ts",
          line: 1,
          summary: "Made up",
          details: "Made up",
        },
      ],
      spec_verifications: [],
      documentation_impact: { kind: "no-update-needed", evidence: "Made up." },
      conclude: { event: "COMMENT", summary: "Made up." },
    },
  };
  const answer = JSON.stringify(JSON.stringify(claude));
  writeFileSync(
    join(bin, "claude"),
    `#!${process.execPath}\nawait Bun.stdin.text();\nconsole.log(${answer});\n`
  );
  // A watch shows a notification on the Mac's screen. Not from a test.
  for (const name of ["osascript", "terminal-notifier", "afplay"]) {
    writeFileSync(join(bin, name), "#!/bin/sh\nexit 0\n");
  }
  for (const name of readdirSync(bin)) chmodSync(join(bin, name), 0o755);
  writeFileSync(
    join(lab.home, "preload.ts"),
    `const real = globalThis.fetch;
globalThis.fetch = Object.assign((input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.hostname === "127.0.0.1") return real(input, init);
  if (url.hostname !== "api.github.com") throw new Error("no network, asked for " + url.hostname);
  return real("http://127.0.0.1:${network.port}" + url.pathname + url.search, init);
}, real);\n`
  );
  writeFileSync(join(lab.home, "token"), TOKEN, { mode: 0o600 });
  mkdirSync(join(project, ".minsky"), { recursive: true });
  writeFileSync(
    join(project, ".minsky/config.yaml"),
    `version: 1\ntasks:\n  backend: minsky\nrepository:\n  backend: github\n` +
      `  url: https://github.com/${REPO}.git\n  github:\n    owner: made-up\n    repo: project\n`
  );
  writeFileSync(join(project, ".minsky/config.local.yaml"), `workspace:\n  mainPath: ${project}\n`);
  command(["git", "init", "--quiet", project]);
  command(["git", "-C", project, "remote", "add", "origin", `https://github.com/${REPO}.git`]);
}

// --- The programs --------------------------------------------------------------

const SPEC =
  "## Summary\n\nMade up.\n\n## Success Criteria\n\n- [ ] Made up.\n\n## Scope\n\nMade up.\n\n" +
  "## Acceptance Tests\n\n- Made up.\n\n## Context\n\nDuplicate check: no candidates found.\n";

async function minskyServer(): Promise<string> {
  const port = freePort();
  const base = `http://127.0.0.1:${port}`;
  const args = [CLI, "mcp", "start", "--local-daemon", `--port=${port}`];
  await start("mcp", args, serviceEnv("minsky_mcp"), `${base}/health`);
  const client = new Client({ name: "made-up-client", version: "0.0.0" });
  const requestInit = { headers: { authorization: `Bearer ${TOKEN}` } };
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit }));
  const done: string[] = [];
  const call = async (name: string, args: Record<string, unknown>) => {
    const reply = await client.callTool({ name, arguments: args }, { timeout: 60_000 });
    const [first] = reply.content as Array<{ text?: string }>;
    if (reply.isError) throw new Error(`${name}: ${first?.text}`);
    done.push(name);
    return JSON.parse(first?.text ?? "{}") as Record<string, unknown>;
  };
  await call("tasks_create", { title: "Made up by the server", spec: SPEC });
  await call("tasks_create", { title: "Another one", spec: SPEC });
  await call("tasks_status_set", { taskId: "mt#2", status: "PLANNING" });
  await call("tasks_deps_add", { task: "mt#3", dependsOn: "mt#2" });
  await call("tasks_deps_rm", { task: "mt#3", dependsOn: "mt#2" });
  await call("tasks_delete", { taskId: "mt#3", force: true });
  await call("tasks_list", {});
  await call("asks_list", {});
  await call("events_list", {});
  const memory = { type: "project", name: "made_up", description: "Made up", content: "Made up" };
  const { id } = (await call("memory_create", memory)) as { id: string };
  await call("memory_search", { query: "made up" });
  await call("memory_delete", { id });
  await call("session_list", {});
  await client.close();
  return `${done.length} tool calls`;
}

async function cockpit(): Promise<string> {
  const port = freePort();
  const base = `http://127.0.0.1:${port}`;
  const args = [CLI, "cockpit", "start", `--port=${port}`, "--no-dev-chromium"];
  await start("cockpit", args, serviceEnv("minsky_cockpit"), `${base}/api/health`);
  const paths = [
    "tasks",
    "tasks/mt%232",
    "asks",
    "activity",
    "projects",
    "follow-ups",
    "work-packages",
    "engprod/proposals",
    "embeddings/overview",
    "conversations/search?q=made",
    "driven-session",
    "widgets",
  ];
  let answered = 0;
  for (const path of paths) {
    const reply = await fetch(`${base}/api/${path}`, { signal: AbortSignal.timeout(30_000) });
    await reply.text();
    if (reply.ok) answered++;
  }
  // What the browser gets with the page, and sends back with every change.
  const page = await fetch(base, { signal: AbortSignal.timeout(30_000) });
  await page.text();
  const cookie = (page.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  const headers = { "content-type": "application/json", origin: base, cookie };
  const post = async (path: string, body: object) => {
    const init = { method: "POST", headers, body: JSON.stringify(body) };
    const reply = await fetch(`${base}/api/${path}`, init);
    assert(reply.ok, `${path} was answered with ${reply.status}: ${await reply.text()}`);
  };
  const dueAt = new Date(Date.now() + 3_600_000).toISOString();
  await post("follow-ups", { message: "Made up", dueAt });
  assert(answered === paths.length, `only ${answered} of ${paths.length} addresses answered`);
  return `${answered} addresses read, a follow-up saved`;
}

async function ops(
  name: string,
  login: string,
  env: Record<string, string>,
  cwd = project
): Promise<string> {
  const port = freePort();
  const state = join(lab.home, `${name}.json`);
  const args = [
    CLI,
    "ops",
    "start",
    "--local-daemon",
    "--port",
    String(port),
    "--state-file",
    state,
  ];
  const health = `http://127.0.0.1:${port}/health`;
  await start(name, args, { ...serviceEnv(login), ...env }, health, cwd);
  let ran: string[] = [];
  await until(`the jobs of ${name}`, 90_000, async () => {
    const body = (await (await fetch(health)).json()) as {
      loops: { name: string; enabled: boolean; mode: string; lastRunAt: string | null }[];
    };
    const enabled = body.loops.filter((loop) => loop.enabled);
    ran = enabled.filter((loop) => loop.lastRunAt).map((loop) => `${loop.name} (${loop.mode})`);
    return enabled.length > 0 && ran.length === enabled.length;
  });
  return `ran ${ran.join(", ")}`;
}

async function reviewer(login: string): Promise<string> {
  const port = freePort();
  const base = `http://127.0.0.1:${port}`;
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
  });
  const env = {
    ...serviceEnv(login),
    PORT: String(port),
    MINSKY_REVIEWER_MIGRATIONS: "verify",
    MINSKY_REVIEWER_APP_ID: "1",
    MINSKY_REVIEWER_INSTALLATION_ID: "1",
    MINSKY_REVIEWER_PRIVATE_KEY: privateKey,
    MINSKY_REVIEWER_WEBHOOK_SECRET: WEBHOOK_SECRET,
    MINSKY_REVIEWER_TIER2_ENABLED: "true",
    REVIEWER_PROVIDER: "anthropic",
    REVIEWER_ANTHROPIC_AUTH: "subscription",
    REVIEWER_DISABLE_STALENESS_EXIT: "1",
    MINSKY_MCP_AUTH_TOKEN: TOKEN,
    SWEEPER_REPO_OWNER: "made-up",
    SWEEPER_REPO_NAME: "project",
    MERGE_STATE_SWEEPER_INTERVAL_MS: "2000",
    ...(login === "minsky_reviewer" ? { REVIEWER_WORKSPACE_CLEANUP: "false" } : {}),
    PR_WATCH_POLL_INTERVAL_MS: "2000",
    ASKS_RECONCILE_ENABLED: "true",
    ASKS_RECONCILE_POLL_INTERVAL_MS: "2000",
  };
  const server = join(ROOT, "services/reviewer/src/server.ts");
  const args = ["--preload", join(lab.home, "preload.ts"), server];
  await start(login, args, env, `${base}/health`);
  const send = async (action: string) => {
    const body = JSON.stringify({ action, number: 7, pull_request: pull(), repository });
    const signature = createHmac("sha256", WEBHOOK_SECRET).update(body).digest("hex");
    const reply = await fetch(`${base}/webhook`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "pull_request",
        "x-github-delivery": `${login}-${action}`,
        "x-hub-signature-256": `sha256=${signature}`,
      },
      body,
      signal: AbortSignal.timeout(10_000),
    });
    assert(reply.ok, `the webhook was answered with ${reply.status}`);
  };
  // One merged task with its workspace, and one watch that waits for the merge.
  merged = false;
  operator("UPDATE public.tasks SET status = 'IN-REVIEW' WHERE id = 'mt#2'");
  operator(
    `INSERT INTO public.sessions (session, repo_name, repo_url, created_at, task_id, status)
     VALUES ('${crypto.randomUUID()}', '${REPO}', 'https://github.com/${REPO}.git', now(),
             'mt#2', 'PR_OPEN')`
  );
  operator(
    `INSERT INTO public.pr_watches (pr_owner, pr_repo, pr_number, event, keep, watcher_id, parent_session_id)
     VALUES ('made-up', 'project', 7, 'merged', false, 'made-up', 'made-up')`
  );
  const reviews = count("review_timing");
  const messages = count("wake_pending");
  await send("synchronize");
  await until("the review", WORK_TIMEOUT_MS, () => count("review_timing") > reviews);
  merged = true;
  await send("closed");
  await until("the merged task", WORK_TIMEOUT_MS, () =>
    count("tasks", "id = 'mt#2' AND status = 'DONE'")
  );
  await until("the watch", WORK_TIMEOUT_MS, () => count("pr_watches") === 0);
  await until("the watch's message", WORK_TIMEOUT_MS, () => count("wake_pending") > messages);
  const kept = count("sessions", "task_id = 'mt#2'");
  operator("DELETE FROM public.sessions WHERE task_id = 'mt#2'");
  // One more round of each background search.
  await Bun.sleep(3_000);
  return `reviewed, closed the merged task, sent a watch's message, workspace record ${kept ? "kept" : "removed"}`;
}

/** Point the clients somewhere, with the command that the move uses. */
function select(...args: string[]): string {
  const script = join(ROOT, "scripts/select-local-database.ts");
  return run(`select-${args[0]}`, [script, ...args, "--execute"]);
}

const byHand = {
  "command line": (title: string) =>
    run("cli", [CLI, "tasks", "create", "--title", title, "--spec", SPEC, "--json"]),
  "workspace script": (title: string) => run("script", [join(lab.home, "script.ts"), title]),
  hook: (title: string) => run("hook", [join(lab.home, "hook.ts"), title]),
};

/** A script and a hook that open the database the way those in this repository do. */
function writeHandWriters(): void {
  const from = (path: string) => JSON.stringify(join(ROOT, path));
  const write = `
const result = await resolvePersistenceProviderOrError();
if (!result.ok) { console.error(result.error); process.exit(1); }
const db = await result.provider.getDatabaseConnection();
await db.execute(sql\`INSERT INTO system_events (event_type, payload) VALUES ('task.auto_created', \${JSON.stringify({ title: process.argv[2] })}::jsonb)\`);
process.exit(0);
`;
  const imports = `import "reflect-metadata";
import { sql } from ${from("node_modules/drizzle-orm")};
import { resolvePersistenceProviderOrError } from ${from("packages/domain/src/persistence/factory")};
`;
  writeFileSync(
    join(lab.home, "script.ts"),
    `${imports}import { setupConfiguration } from ${from("packages/domain/src/config-setup")};
await setupConfiguration();${write}`
  );
  writeFileSync(
    join(lab.home, "hook.ts"),
    `${imports}import { ensureHookDomainBootstrap } from ${from(".minsky/hooks/domain-bootstrap")};
const ready = await ensureHookDomainBootstrap();
if (!ready.ok) { console.error(ready.error); process.exit(1); }${write}`
  );
}

function commandLine(): string {
  for (const write of Object.values(byHand)) write("Made up by hand");
  run("cli-list", [CLI, "tasks", "list", "--json"]);
  return "a task from the command line, an event from a script and one from a hook";
}

/** The move as a program started by hand sees it. */
async function theSwitch(): Promise<void> {
  const oldHandle = newHandle("db-old");
  const step = async (label: string, work: () => unknown) => {
    try {
      const note = await work();
      console.log(`PASS  ${label}${note ? `: ${note}` : ""}`);
    } catch (error) {
      failures++;
      console.log(`FAIL  ${label}: ${getLoggableErrorSummary(error)}`);
    }
  };
  try {
    const old = await startThrowawayPostgres(oldHandle, "db-old", "postgres", docker, {
      image: IMAGE,
    });
    const psql = (sql: string, database = "minsky") =>
      command([
        ...["docker", "exec", old.id, "psql", "-U", "postgres", "-d", database],
        ...["-v", "ON_ERROR_STOP=1", "-qAtc", sql],
      ]);
    psql("CREATE DATABASE minsky", "postgres");
    const url = `postgres://postgres@127.0.0.1:${old.port}/minsky`;
    await quietly(() => runPostgresSchemaMigrations(url, { dryRun: false }));
    const rows = () =>
      Number(
        psql(
          `SELECT (SELECT count(*) FROM tasks) + (SELECT count(*) FROM system_events)
                + (SELECT count(*) FROM asks)`
        )
      );
    const newRows = () => count("tasks") + count("system_events");
    // As on this Mac today: the user's configuration names the old database.
    mkdirSync(join(lab.home, ".config/minsky"), { recursive: true });
    writeFileSync(
      join(lab.home, ".config/minsky/config.yaml"),
      JSON.stringify({ persistence: { backend: "postgres", postgres: { connectionString: url } } }),
      { mode: 0o600 }
    );
    select("restore");

    await step("before the switch all three write to the old database", () => {
      const before = rows();
      for (const write of Object.values(byHand)) write("Before");
      assert(rows() >= before + 3, "the old database did not get the rows");
    });

    select("hold");
    const held = rows();
    // A script of the Reviewer starts the same way as the Reviewer, which no hold stops.
    const ask = join(ROOT, "services/reviewer/scripts/smoke-circuit-breaker-ask.ts");
    const duringHold = { ...byHand, "Reviewer script": () => run("reviewer-script", [ask]) };
    for (const [name, write] of Object.entries(duringHold)) {
      await step(`during the hold a write by ${name} is refused`, () => {
        // Some programs report the refusal and end normally.
        let message = "";
        try {
          message = write("During");
        } catch (error) {
          message = String(error);
        }
        assert(message.includes("maintenance hold is active"), message || "it was not refused");
        assert(rows() === held, "the old database changed");
        return "Local database maintenance hold is active";
      });
    }
    await step("the closed old database refuses a program that knows no hold", async () => {
      psql("ALTER DATABASE minsky ALLOW_CONNECTIONS false", "postgres");
      const open =
        "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = 'minsky'";
      psql(open, "postgres");
      const client = postgres(url, { max: 1 });
      const refusal =
        await client`INSERT INTO system_events (event_type) VALUES ('pr.merged')`.then(
          () => "",
          (error) => String(error)
        );
      await client.end({ timeout: 5 });
      psql("ALTER DATABASE minsky ALLOW_CONNECTIONS true", "postgres");
      assert(refusal.includes("not currently accepting connections"), refusal || "it wrote");
      assert(rows() === held, "the old database changed");
      return "also as superuser";
    });

    select("use", "--clients", lab.clients, "--port", String(lab.port));
    await step("after the switch all three write to the new database only", () => {
      const before = newRows();
      for (const write of Object.values(byHand)) write("After");
      assert(newRows() >= before + 3, "the new database did not get the rows");
      assert(rows() === held, "the old database changed");
    });
    select("restore");
    await step("restore leaves none of the files that it wrote", () => {
      const left = [
        join(lab.home, ".local/state/minsky/local-cli.json"),
        join(lab.home, ".local/state/minsky/local-service-database.json"),
        join(lab.clients, "minsky_mcp/dsn"),
      ].filter((file) => existsSync(file));
      assert(left.length === 0, `still there: ${left.join(", ")}`);
    });
    await step("the way back leads to the old database again", () => {
      byHand["command line"]("Back");
      assert(rows() > held, "the old database did not get the row");
    });
  } finally {
    removeThrowawayPostgres(oldHandle);
  }
}

// --- Run -------------------------------------------------------------------------

try {
  labPreflight();
} catch (error) {
  console.log(`SKIP: ${getLoggableErrorSummary(error)}`);
  process.exit(0);
}
try {
  await startLab();
  writeStandIns();
  writeHandWriters();
  operator("ALTER SYSTEM SET log_line_prefix = '%u|'");
  operator("ALTER SYSTEM SET log_statement = 'mod'");
  operator("SELECT pg_reload_conf()");

  select("use", "--clients", lab.clients, "--port", String(lab.port), "--with-reviewer");
  await check("Minsky server", "minsky_mcp", minskyServer);
  await check("Cockpit", "minsky_cockpit", cockpit);
  await check("Ops on the Mac", "minsky_native_ops", () =>
    // In the checkout, because the adoption sweeper searches Minsky's own code. It only plans.
    ops(
      "ops-native",
      "minsky_native_ops",
      {
        REMAINDER_EXPIRY_ENABLED: "true",
        REMAINDER_EXPIRY_EXECUTE: "true",
        PACKAGE_LIFECYCLE_EXECUTE: "true",
      },
      ROOT
    )
  );
  await check("Ops in Minikube", "minsky_ops", () =>
    ops("ops-pod", "minsky_ops", {
      // As deploy/minikube/chart.ts sets them.
      ADOPTION_SWEEPER_ENABLED: "false",
      TABLE_WRITES_ENABLED: "false",
      PACKAGE_LIFECYCLE_ENABLED: "true",
      PACKAGE_LIFECYCLE_EXECUTE: "false",
    })
  );
  await check("Reviewer on the Mac", "minsky_native_reviewer", () =>
    reviewer("minsky_native_reviewer")
  );
  await check("Reviewer in Minikube", "minsky_reviewer", () => reviewer("minsky_reviewer"));
  await check("Command line, script and hook", "minsky_cli", commandLine);
  await theSwitch();
} catch (error) {
  failures++;
  console.error(`FAIL  ${getLoggableErrorSummary(error)}`);
} finally {
  for (const child of children) child.kill();
  await Promise.all(children.map((child) => child.exited));
  await network.stop(true);
  if (process.argv.includes("--keep-logs")) {
    const kept = `${lab.home}-logs`;
    cpSync(logs, kept, { recursive: true });
    const all = Bun.spawnSync(["docker", "logs", lab.container], { stderr: "pipe" });
    writeFileSync(join(kept, "database.log"), all.stderr);
    console.log(`logs kept in ${kept}`);
  }
  stopLab();
}
console.log(failures === 0 ? "All checks passed." : `${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
