#!/usr/bin/env bun
/**
 * Measures the Cockpit server's memory under a made-up load (mt#5909).
 *
 * Starts its own Cockpit on a free port, with a temporary home folder and a
 * throwaway Docker database, and fills both with invented rows and transcripts.
 * It never reads the user's configuration, transcripts or database. Then it runs
 * the chosen load and samples the server's memory with the quantity that the
 * tray compares with its limit.
 *
 *   bun scripts/verify-cockpit-memory.ts --load transcripts --seconds 120 --database-cpus 0.3
 *   bun scripts/verify-cockpit-memory.ts --load lists --seconds 60
 *   bun scripts/verify-cockpit-memory.ts --load all --seconds 3600 --append-every 15
 *
 * `transcripts` appends to every transcript at once, as many busy chats do. A low
 * `--database-cpus` adds the slow answers of a busy machine.
 * `lists` polls the list routes as three open pages do, finished tasks included.
 * `all` does both; `idle` does neither. Appends fill the 1 GB test database, so a
 * long run needs a higher `--append-every`.
 *
 * On macOS, --notification-probe 1 or 24 writes one assistant line per
 * generated chat 3 s after health and reports timing in ms from that write.
 * --after-startup waits 65 s instead. --replay-notification suppresses the
 * native callback and delivers a synthetic event 5 s after size detection.
 * Requires Swift. Use --physical-home for a private folder below the user's
 * home instead of the temporary directory. Both are discarded on exit.
 * The probe exits 1 on missing vnode evidence, a duplicate, or capture over 5 s.
 *
 * Exit 0: the peak stayed below `--max-mb` (default 2048, the tray's limit).
 * Exit 1: it did not, or the run failed. Without Docker it skips with exit 0.
 */
import "reflect-metadata";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { measureNotifications, startObserver } from "./lib/transcript-notifications";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import { runPostgresSchemaMigrations } from "@minsky/domain/persistence/postgres-migration-operations";
import { AgentTranscriptIngestService } from "@minsky/domain/transcripts/agent-transcript-ingest-service";
import { ClaudeCodeTranscriptSource } from "@minsky/domain/transcripts/claude-code-transcript-source";
import { BYTES_PER_MB } from "@minsky/shared/constants";
import { readProcessMemory } from "@minsky/shared/process-memory";
import { cockpitIndexHtml } from "../src/cockpit/web-dist";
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

/**
 * Megabytes per transcript: the 24 largest of the 101 files that real chats wrote to in one
 * hour of 2026-12-22, when the Cockpit was killed for its memory.
 */
const TRANSCRIPT_SIZES_MB = [
  50, 41, 35, 22, 21, 19, 19, 18, 17, 16, 14, 13, 13, 12, 12, 11, 11, 11, 11, 10, 10, 10, 9, 9,
];
const TASK_ROWS = 5_700;
const OPEN_ASK_ROWS = 100;
const CLOSED_ASK_ROWS = 7_000;
const POLL_EVERY_MS = 10_000;
const OPEN_PAGES = 3;
const SAMPLE_EVERY_MS = 1_000;
const REQUEST_TIMEOUT_MS = 60_000;
const START_TIMEOUT_MS = 90_000;

const LIST_ROUTES = [
  "/api/asks?project=all",
  "/api/widget/attention/data?project=all",
  "/api/widget/task-list/data?project=all&includeTerminal=true",
];

const WORDS =
  "the session reads a file and then writes the next part of the plan for the task in the queue".split(
    " "
  );

/** Invented prose of about `length` characters. The seed keeps every line different. */
function prose(length: number, seed: number): string {
  const parts: string[] = [];
  let size = 0;
  for (let i = 0; size < length; i++) {
    const word = `${WORDS[(seed * 31 + i * 7) % WORDS.length]}${(seed * 17 + i) % 997}`;
    parts.push(word);
    size += word.length + 1;
  }
  return parts.join(" ");
}

/** One exchange in the shape Claude Code writes: a tool result, a reply, an attachment, a marker. */
function exchangeLines(sessionId: string, index: number, at: Date): string {
  const timestamp = at.toISOString();
  const id = (kind: string) => `${sessionId}-${index}-${kind}`;
  const parent = index === 0 ? null : `${sessionId}-${index - 1}-user`;
  const common = { sessionId, timestamp, cwd: "/tmp/made-up-project", parentUuid: parent };
  const lines = [
    {
      ...common,
      type: "user",
      uuid: id("user"),
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: `tool-${sessionId}-${index - 1}`,
            content: prose(7_000, index),
          },
          // Real transcripts always hold a character above U+00FF. One such character makes
          // JavaScript keep the string that contains it at two bytes per character.
          { type: "text", text: `Made-up request ${index} \u2014 with a dash` },
        ],
      },
    },
    {
      ...common,
      type: "assistant",
      uuid: id("assistant"),
      message: {
        role: "assistant",
        model: "made-up-model",
        content: [
          { type: "text", text: prose(1_200, index + 1) },
          {
            type: "tool_use",
            id: `tool-${sessionId}-${index}`,
            name: "Read",
            input: { file_path: `/tmp/made-up-project/${index}.ts`, note: prose(1_500, index + 2) },
          },
        ],
      },
    },
    {
      ...common,
      type: "attachment",
      uuid: id("attachment"),
      attachment: { type: "note", content: prose(4_500, index + 3) },
    },
    { type: "last-prompt", leafUuid: id("user"), sessionId },
  ];
  return `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`;
}

interface MadeUpTranscript {
  path: string;
  sessionId: string;
  exchanges: number;
}

function writeTranscripts(projectsDir: string, sizes = TRANSCRIPT_SIZES_MB): MadeUpTranscript[] {
  const dir = join(projectsDir, "-tmp-made-up-project");
  mkdirSync(dir, { recursive: true });
  const start = Date.now() - 24 * 60 * 60 * 1000;
  return sizes.map((megabytes) => {
    const sessionId = crypto.randomUUID();
    const path = join(dir, `${sessionId}.jsonl`);
    writeFileSync(path, "");
    let exchanges = 0;
    for (let written = 0; written < megabytes * BYTES_PER_MB; ) {
      let part = "";
      while (part.length < BYTES_PER_MB) {
        part += exchangeLines(sessionId, exchanges, new Date(start + exchanges * 1_000));
        exchanges++;
      }
      appendFileSync(path, part);
      written += part.length;
    }
    return { path, sessionId, exchanges };
  });
}

async function fillDatabase(sql: postgres.Sql): Promise<void> {
  const [project] = await sql`
    INSERT INTO projects (slug, display_name) VALUES ('made-up/project', 'Made up') RETURNING id`;
  const projectId = project?.["id"] as string;
  await sql`
    INSERT INTO tasks (id, source_task_id, backend, title, status, project_id, created_at, updated_at)
    SELECT 'mt#' || n, 'mt#' || n, 'minsky', 'Made-up task ' || n || repeat(' with a title', 5),
           (CASE WHEN n % 6 = 0 THEN 'TODO' ELSE 'DONE' END)::task_status, ${projectId}::uuid, now(), now()
    FROM generate_series(1, ${TASK_ROWS}) AS n`;
  await sql`
    INSERT INTO asks (kind, classifier_version, state, requestor, title, question, routing_target, project_id)
    SELECT 'direction.decide', 'made-up', CASE WHEN n <= ${OPEN_ASK_ROWS} THEN 'suspended' ELSE 'closed' END,
           'made-up', 'Made-up ask ' || n, repeat('A made-up question. ', 200), 'operator', ${projectId}::uuid
    FROM generate_series(1, ${OPEN_ASK_ROWS + CLOSED_ASK_ROWS}) AS n`;
}

function freePort(): number {
  const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
  const port = probe.port;
  probe.stop(true);
  if (!port) throw new Error("no free port");
  return port;
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      load: { type: "string", default: "transcripts" },
      seconds: { type: "string", default: "120" },
      "max-mb": { type: "string", default: "2048" },
      "database-cpus": { type: "string", default: "2" },
      "append-every": { type: "string", default: "2" },
      "notification-probe": { type: "string" },
      "replay-notification": { type: "boolean" },
      "after-startup": { type: "boolean" },
      "physical-home": { type: "boolean" },
      log: { type: "string" },
    },
  });
  const probe = values["notification-probe"];
  if (probe !== undefined && (!["1", "24"].includes(probe) || process.platform !== "darwin")) {
    throw new Error("--notification-probe needs macOS and either 1 or 24 chats");
  }
  if (
    (values["after-startup"] || values["replay-notification"] || values["physical-home"]) &&
    !probe
  )
    throw new Error("Notification controls require --notification-probe");
  const load = values.load;
  const seconds = Number(values.seconds);
  const maxMb = Number(values["max-mb"]);
  const databaseCpus = Number(values["database-cpus"]);
  const appendEverySeconds = Number(values["append-every"]);
  const positive = [seconds, maxMb, databaseCpus, appendEverySeconds].every((value) => value > 0);
  if (!["transcripts", "lists", "all", "idle"].includes(load) || !positive) {
    throw new Error(
      "usage: --load transcripts|lists|all|idle --seconds N --max-mb N --database-cpus N " +
        "--append-every SECONDS [--log file]"
    );
  }

  try {
    preflight(pgvectorDocker);
  } catch (error) {
    console.log(`SKIP: ${getLoggableErrorSummary(error)}`);
    return 0;
  }

  const repo = resolve(import.meta.dir, "..");
  if (!existsSync(cockpitIndexHtml(import.meta.dir))) {
    throw new Error("the Cockpit page is not built: run `bun run cockpit:build` first");
  }

  const home = mkdtempSync(
    join(probe && values["physical-home"] ? homedir() : tmpdir(), "cockpit-memory-")
  );
  const handle = newHandle("cockpit-memory");
  let observer: Awaited<ReturnType<typeof startObserver>> | undefined;
  let cockpit: ReturnType<typeof Bun.spawn> | undefined;
  let sql: postgres.Sql | undefined;
  try {
    const database = await startThrowawayPostgres(
      handle,
      "cockpit-memory",
      "postgres",
      pgvectorDocker
    );
    const url = `postgresql://postgres@127.0.0.1:${database.port}/postgres`;
    sql = postgres(url, { max: 3, onnotice: () => {} });
    // The data directory is a 1 GB memory disk: keep the write-ahead log small, and clean up often.
    await sql`ALTER SYSTEM SET max_wal_size = '96MB'`;
    await sql`ALTER SYSTEM SET autovacuum_naptime = '5s'`;
    await sql`ALTER SYSTEM SET autovacuum_vacuum_cost_delay = 0`;
    await sql`ALTER SYSTEM SET fsync = off`;
    await sql`SELECT pg_reload_conf()`;
    await runPostgresSchemaMigrations(url, { dryRun: false });
    await fillDatabase(sql);

    const projectsDir = join(home, ".claude", "projects");
    const sizes = probe === "1" ? [80] : TRANSCRIPT_SIZES_MB;
    const transcripts = writeTranscripts(projectsDir, sizes);
    const totalMb = sizes.reduce((sum, size) => sum + size, 0);
    // Stored beforehand, so the run measures appends to known chats, not a first import.
    const stored = await new AgentTranscriptIngestService(
      drizzle(sql),
      new ClaudeCodeTranscriptSource({ claudeProjectsDir: projectsDir })
    ).ingestAll();
    const [size] = await sql`
      SELECT round(pg_database_size(current_database()) / 1048576.0) AS megabytes`;
    console.log(
      `made up: ${transcripts.length} transcripts, ${totalMb} MB; ${TASK_ROWS} tasks; ` +
        `${OPEN_ASK_ROWS} open and ${CLOSED_ASK_ROWS} closed asks; ` +
        `stored ${stored.totalIngested} lines, ${stored.sessionsErrored} errors, ` +
        `database ${size?.["megabytes"]} MB`
    );

    const port = freePort();
    const base = `http://127.0.0.1:${port}`;
    const logFile = Bun.file(values.log ?? join(home, "cockpit.log"));
    if (probe)
      observer = await startObserver(
        home,
        transcripts.map((t) => t.path)
      );
    cockpit = Bun.spawn(
      [
        process.execPath,
        ...(probe
          ? ["--no-env-file", "--preload", join(import.meta.dir, "lib", "transcript-timing.ts")]
          : []),
        join(repo, "src", "cli.ts"),
        "cockpit",
        "start",
        "--no-dev-chromium",
        "--port",
        String(port),
      ],
      {
        cwd: probe ? home : repo,
        env: {
          HOME: home,
          BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
          PATH: `${resolve(process.execPath, "..")}:/usr/bin:/bin:/usr/sbin:/sbin`,
          TMPDIR: home,
          LANG: "C",
          TRANSCRIPT_PROBE_REPLAY: values["replay-notification"] ? "1" : "0",
          MINSKY_STATE_DIR: join(home, "state"),
          MINSKY_PERSISTENCE_BACKEND: "postgres",
          MINSKY_POSTGRES_URL: url,
          MINSKY_PERSISTENCE_POSTGRES_URL: url,
        },
        stdout: logFile,
        stderr: logFile,
      }
    );
    const { pid } = cockpit;
    const startDeadline = performance.now() + START_TIMEOUT_MS;
    for (;;) {
      const healthy = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(2_000) })
        .then((response) => response.ok)
        // intentional-swallow: a refused connection means "not up yet"; the deadline reports it
        .catch(() => false);
      if (healthy) break;
      if (cockpit.exitCode !== null) throw new Error(`Cockpit exited with ${cockpit.exitCode}`);
      if (performance.now() > startDeadline) throw new Error("Cockpit did not become healthy");
      await Bun.sleep(probe ? 50 : 500);
    }

    // A busy machine answers slowly. The limit is only ever lowered below the container's own.
    if (databaseCpus < 2) {
      const limited = docker(["update", "--cpus", String(databaseCpus), database.id]);
      if (!limited.ok) throw new Error(`could not slow the database down: ${limited.stderr}`);
    }

    if (observer) {
      const writes = transcripts.map(({ path, sessionId: id, exchanges }) => {
        const assistant = exchangeLines(id, exchanges, new Date()).split("\n")[1];
        if (!assistant) throw new Error("Missing synthetic assistant line");
        return { path, id, line: `${assistant}\n`, uuid: JSON.parse(assistant).uuid as string };
      });
      return await measureNotifications({
        home,
        pid,
        sql,
        writes,
        observer,
        maxMb,
        afterStartup: values["after-startup"],
        replay: values["replay-notification"],
      });
    }
    const samples: number[] = [];
    let appends = 0;
    let requests = 0;
    let failedRequests = 0;
    let slowestMs = 0;
    const end = performance.now() + seconds * 1_000;
    const running = () => performance.now() < end;
    const every = async (ms: number, work: () => Promise<void> | void) => {
      while (running()) {
        await work();
        await Bun.sleep(ms);
      }
    };

    const jobs: Promise<void>[] = [
      every(SAMPLE_EVERY_MS, () => {
        const reading = readProcessMemory(pid);
        if (!reading.ok) throw new Error(`cannot read the server's memory: ${reading.reason}`);
        samples.push(Math.round(reading.bytes / BYTES_PER_MB));
      }),
    ];
    if (load === "transcripts" || load === "all") {
      jobs.push(
        every(appendEverySeconds * 1_000, () => {
          for (const transcript of transcripts) {
            const lines = exchangeLines(transcript.sessionId, transcript.exchanges++, new Date());
            appendFileSync(transcript.path, lines);
            appends++;
          }
        })
      );
    }
    if (load === "lists" || load === "all") {
      // One loop per page and route: a page never asks again while its last answer is outstanding.
      for (let page = 0; page < OPEN_PAGES; page++) {
        for (const route of LIST_ROUTES) {
          jobs.push(
            every(POLL_EVERY_MS, async () => {
              const startedAt = performance.now();
              requests++;
              try {
                const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
                const response = await fetch(`${base}${route}`, { signal });
                await response.arrayBuffer();
                if (!response.ok) failedRequests++;
              } catch {
                // intentional-swallow: counted and printed below
                failedRequests++;
              }
              slowestMs = Math.max(slowestMs, performance.now() - startedAt);
            })
          );
        }
      }
    }
    await Promise.all(jobs);

    const health = (await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(30_000) })
      .then((response) => response.json())
      .catch((error: unknown) => ({ unavailable: getLoggableErrorSummary(error) }))) as Record<
      string,
      unknown
    >;
    const peak = Math.max(...samples);
    const sorted = [...samples].sort((a, b) => a - b);
    console.log(
      JSON.stringify({
        load,
        seconds,
        databaseCpus,
        peakMb: peak,
        medianMb: sorted[Math.floor(sorted.length / 2)],
        lastMb: samples.at(-1),
        samplesMb: samples,
        appends,
        requests,
        failedRequests,
        slowestRequestMs: Math.round(slowestMs),
        transcriptWatcher: health["transcriptWatcher"],
      })
    );
    const passed = peak < maxMb;
    console.log(`${passed ? "PASS" : "FAIL"}: peak ${peak} MB, limit ${maxMb} MB`);
    return passed ? 0 : 1;
  } finally {
    if (observer) {
      observer.kill();
      await observer.exited;
    }
    if (cockpit) {
      cockpit.kill("SIGTERM");
      await Promise.race([cockpit.exited, Bun.sleep(5_000)]);
      if (cockpit.exitCode === null) cockpit.kill("SIGKILL");
    }
    await sql?.end({ timeout: 5 });
    removeThrowawayPostgres(handle);
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  }
}

try {
  process.exit(await main());
} catch (error) {
  console.error(`FAIL: ${getLoggableErrorSummary(error)}`);
  process.exit(1);
}
