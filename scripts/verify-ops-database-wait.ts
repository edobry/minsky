#!/usr/bin/env bun
/**
 * Checks with real programs that `ops start --local-daemon` recovers by itself when it
 * starts before its database answers, and goes on after the database stops and comes
 * back (mt#6042).
 *
 * A real Ops daemon talks to a throwaway Postgres through a local forwarder. While the
 * forwarder is closed, Ops gets "connection refused", as it does when Docker is still
 * starting. Nothing configured is read: the daemon is started through
 * `createIsolatedServices` with an explicit address. Needs Docker and the `pgvector/pgvector:pg17` image. Takes about ten minutes.
 *
 *   bun scripts/verify-ops-database-wait.ts
 *
 * OPS_VERIFY_AWAY_MS      how long the database is away at the start (default 180000)
 * OPS_VERIFY_RECOVERY_MS  how long to wait for the jobs afterwards (default 120000)
 * OPS_VERIFY_INTERVAL_MS  interval of package-lifecycle (default 180000)
 * OPS_VERIFY_START_ONLY   "1" ends after the first part
 */
import { join } from "node:path";
import { createIsolatedServices, freePort } from "../src/utils/test-utils/isolated-services";
import {
  newHandle,
  preflight,
  removeThrowawayPostgres,
  startThrowawayPostgres,
} from "./lib/throwaway-postgres";

const PURPOSE = "ops-database-wait";
const IMAGE = "pgvector/pgvector:pg17";
const JOBS = ["package-lifecycle", "table-writes"];

const AWAY_MS = Number(process.env.OPS_VERIFY_AWAY_MS ?? 180_000);
const RECOVERY_MS = Number(process.env.OPS_VERIFY_RECOVERY_MS ?? 120_000);
const INTERVAL_MS = Number(process.env.OPS_VERIFY_INTERVAL_MS ?? 180_000);
const START_ONLY = process.env.OPS_VERIFY_START_ONLY === "1";

interface Loop {
  name: string;
  lastRunAt: string | null;
  lastErrorAt: string | null;
  errorCount: number;
  waitsForDatabase?: boolean;
}
interface Health {
  database?: { reachable: boolean; reason?: string; waitingJobs: string[] };
  loops: Loop[];
}

const startedAt = Date.now();
const say = (message: string) =>
  console.log(`+${String(Math.round((Date.now() - startedAt) / 1000)).padStart(4)}s ${message}`);
const failures: string[] = [];
const check = (ok: boolean, what: string) => {
  say(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures.push(what);
};

type Side = { peer?: Peer; waiting: Uint8Array[] };
type Peer = import("bun").Socket<Side>;

/** Write what arrived to the other side, keeping what it cannot take yet. */
function forward(to: Peer, chunk: Uint8Array): void {
  const queue = to.data.waiting;
  queue.push(new Uint8Array(chunk));
  flush(to);
}
function flush(to: Peer): void {
  const queue = to.data.waiting;
  while (queue.length > 0) {
    const [head] = queue;
    if (!head) return;
    const written = to.write(head);
    if (written < 0) return;
    if (written < head.length) {
      queue[0] = head.subarray(written);
      return;
    }
    queue.shift();
  }
}

/** The database as Ops sees it: a port that refuses, or forwards to the throwaway. */
function forwarder(port: number, target: number) {
  const open = new Set<Peer>();
  let server: import("bun").TCPSocketListener<Side> | undefined;
  const handlers = {
    data(socket: Peer, chunk: Buffer) {
      if (socket.data.peer) forward(socket.data.peer, chunk);
      else socket.data.waiting.push(new Uint8Array(chunk));
    },
    drain: (socket: Peer) => flush(socket),
    close(socket: Peer) {
      open.delete(socket);
      socket.data.peer?.end();
    },
    error() {},
  };
  return {
    open() {
      server = Bun.listen<Side>({
        hostname: "127.0.0.1",
        port,
        socket: {
          ...handlers,
          open(client) {
            client.data = { waiting: [] };
            open.add(client);
            void Bun.connect<Side>({
              hostname: "127.0.0.1",
              port: target,
              data: { peer: client, waiting: [] },
              socket: {
                ...handlers,
                open(upstream) {
                  open.add(upstream);
                  const early = client.data.waiting.splice(0);
                  client.data.peer = upstream;
                  for (const chunk of early) forward(upstream, chunk);
                },
              },
            }).catch(() => client.end());
          },
        },
      });
    },
    close() {
      server?.stop(true);
      server = undefined;
      for (const socket of open) socket.end();
      open.clear();
    },
  };
}

const services = createIsolatedServices();
const handle = newHandle(PURPOSE);

function environment(databasePort: number): Record<string, string> {
  return {
    MINSKY_LOG_MODE: "STRUCTURED",
    MINSKY_PERSISTENCE_BACKEND: "postgres",
    MINSKY_PERSISTENCE_POSTGRES_URL: `postgres://minsky@127.0.0.1:${databasePort}/minsky`,
    ADOPTION_SWEEPER_ENABLED: "false",
    PACKAGE_LIFECYCLE_INTERVAL_MS: String(INTERVAL_MS),
  };
}

let daemon: ReturnType<typeof services.start> | undefined;
let output = "";

function startOps(databasePort: number, healthPort: number): void {
  const record = join(services.stateDir(), "verify-loops.json");
  const child = services.start(
    ["ops", "start", "--local-daemon", "--port", String(healthPort), "--state-file", record],
    { env: environment(databasePort), stdio: ["ignore", "pipe", "pipe"] }
  );
  const collect = (chunk: Buffer) => {
    output += chunk.toString();
  };
  child.stdout?.on("data", collect);
  child.stderr?.on("data", collect);
  daemon = child;
}

async function stopOps(): Promise<void> {
  const child = daemon;
  daemon = undefined;
  if (!child || child.exitCode !== null) return;
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  child.kill("SIGTERM");
  await exited;
}

async function health(port: number): Promise<Health | undefined> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/health`, {
      signal: AbortSignal.timeout(3_000),
    });
    return (await response.json()) as Health;
  } catch {
    // intentional-swallow: not listening yet; the caller polls until its own deadline.
    return undefined;
  }
}

async function until(
  port: number,
  ms: number,
  done: (h: Health) => boolean
): Promise<Health | undefined> {
  const deadline = Date.now() + ms;
  let last: Health | undefined;
  while (Date.now() < deadline) {
    last = (await health(port)) ?? last;
    if (last && done(last)) return last;
    await Bun.sleep(2_000);
  }
  return last;
}

const jobs = (h: Health) => h.loops.filter((loop) => JOBS.includes(loop.name));
const show = (h: Health | undefined) =>
  say(
    JSON.stringify({
      database: h?.database ?? null,
      jobs: h ? jobs(h) : null,
    })
  );
const starts = (job: string) =>
  output
    .split("\n")
    .filter((line) => line.includes("ops_loop.tick_starting") && line.includes(`"${job}"`)).length;

try {
  preflight(undefined, IMAGE);
  const { port: databasePort } = await startThrowawayPostgres(
    handle,
    PURPOSE,
    "minsky",
    undefined,
    { image: IMAGE }
  );
  const migrate = services.run(["persistence", "migrate", "--execute"], {
    env: environment(databasePort),
    timeout: 600_000,
  });
  if (migrate.status !== 0) throw new Error(`migrate failed: ${migrate.stderr.slice(-2000)}`);
  say("throwaway database migrated");

  const gatePort = await freePort();
  const healthPort = await freePort();
  const gate = forwarder(gatePort, databasePort);
  try {
    say(`starting Ops; its database refuses connections for ${AWAY_MS / 1000}s`);
    startOps(gatePort, healthPort);
    await Bun.sleep(AWAY_MS);
    const away = await health(healthPort);
    show(away);
    check(away?.database?.reachable === false, "health says the database is not reachable");
    check(
      JOBS.every((job) => away?.database?.waitingJobs.includes(job)),
      "health names the jobs that wait"
    );

    gate.open();
    say("database answers now");
    const back = await until(healthPort, RECOVERY_MS, (h) =>
      jobs(h).every((loop) => loop.lastRunAt !== null)
    );
    show(back);
    for (const job of JOBS) {
      const loop = back?.loops.find((known) => known.name === job);
      check(Boolean(loop?.lastRunAt), `${job} succeeded within ${RECOVERY_MS / 1000}s`);
      check(starts(job) === 1, `${job} was started once (${starts(job)})`);
    }
    check(back !== undefined && back.database === undefined, "health no longer mentions it");

    if (!START_ONLY) {
      await stopOps();
      say("Ops restarted with the same record");
      startOps(gatePort, healthPort);
      await Bun.sleep(5_000);
      check(starts("table-writes") === 1, "a finished job did not run again after the restart");

      gate.close();
      say("database stopped");
      const stopped = await until(
        healthPort,
        INTERVAL_MS + 90_000,
        (h) =>
          h.database?.reachable === false && h.database.waitingJobs.includes("package-lifecycle")
      );
      show(stopped);
      check(stopped?.database?.reachable === false, "health says the database is not reachable");
      check(
        Boolean(stopped?.database?.waitingJobs.includes("package-lifecycle")),
        "health names package-lifecycle once it is due"
      );
      const before = stopped?.loops.find((l) => l.name === "package-lifecycle")?.lastRunAt ?? "";
      const reopened = new Date().toISOString();
      gate.open();
      say("database answers again");
      const again = await until(healthPort, RECOVERY_MS, (h) =>
        h.loops.some((l) => l.name === "package-lifecycle" && (l.lastRunAt ?? "") > reopened)
      );
      show(again);
      const after = again?.loops.find((l) => l.name === "package-lifecycle")?.lastRunAt ?? "";
      check(after > reopened && after !== before, "package-lifecycle went on");
      check(again !== undefined && again.database === undefined, "health no longer mentions it");
    }
  } finally {
    await stopOps();
    gate.close();
  }
} finally {
  removeThrowawayPostgres(handle);
  if (failures.length > 0) {
    console.log(`--- last lines of the Ops log ---\n${output.split("\n").slice(-40).join("\n")}`);
  }
  await services.stop();
}
say(failures.length === 0 ? "PASS" : `FAIL (${failures.length})`);
process.exit(failures.length === 0 ? 0 : 1);
