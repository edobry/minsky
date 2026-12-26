#!/usr/bin/env bun
/**
 * Manual evidence capture only. Keep the four sources independent even when the daemon hangs.
 * See docs/incidents/2026-12-25-local-cluster-stall.md for interpretation and response.
 */
import { compare, observation } from "./incident-handoff";
import { homedir } from "node:os";
import { join } from "node:path";
import { MINUTE, PRODUCTION, SECOND } from "./backup-alarm";

// One watcher healthcheck timeout (backup.compose.yaml) for the entire capture, without retries.
export const DEADLINE_MS = 10 * SECOND;
const SAMPLE_BYTES = 1024 ** 2;
const STALE = 2 * MINUTE; // BACKUP.md
const RECENT = 5 * MINUTE; // MOVE.md's recovery check
const MONITOR = "monitor.log";
const ROTATIONS = 2; // The incident spanned two monitor rotations.

export type Run = (args: string[], signal: AbortSignal) => Promise<string>;
type Reading = { status: "ok" | "timeout" | "failed"; raw: string };
type Read = (args: string[]) => Promise<Reading>;

const iso = (ms: number) => new Date(ms).toISOString();
const positive = (n: unknown): n is number =>
  typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
const record = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Never pass through a Docker field. A listed node and a responsive node are separate facts. */
function docker(list: Reading, inspect: Reading, nowMs: number) {
  const row = /^([a-f0-9]{64}) (created|running|restarting|removing|paused|exited|dead)$/.exec(
    list.raw.trim()
  );
  const details = /^(created|running|restarting|removing|paused|exited|dead) (\S+)$/.exec(
    inspect.raw.trim()
  );
  const start = timestamp(details?.[2] ?? "")?.at ?? null;
  const listed = row?.[2] ?? null;
  const observed = details?.[1] ?? null;
  function state() {
    if (list.status !== "ok" && inspect.status !== "ok") return "unavailable";
    if (list.status === "ok" && !list.raw.trim() && !details) return "absent";
    if (listed && inspect.status === "timeout") return "node-inspect-timeout";
    if (!listed || !observed || listed !== observed) return "inconclusive";
    if (observed !== "running") return observed;
    if (!start || Date.parse(start) > nowMs + DEADLINE_MS) return "inconclusive";
    return nowMs - Date.parse(start) < RECENT ? "recent-start" : "running";
  }
  return {
    id: row?.[1],
    summary: {
      state: state(),
      list: list.status,
      inspect: inspect.status,
      listed,
      observed,
      startedAt: start,
    },
  };
}

function backup(reading: Reading, nowMs: number) {
  const unknown = {
    status: reading.status === "ok" ? "invalid" : reading.status,
    system: undefined,
    watcher: "unknown",
    database: "unknown",
  };
  if (reading.status !== "ok") return unknown;
  let data: unknown;
  try {
    data = JSON.parse(reading.raw);
  } catch {
    // intentional-swallow: the parser's error can contain the private status text.
    return unknown;
  }
  if (!record(data)) return unknown;
  const { at, problems, warnings, counts, safe } = data;
  if (
    !positive(at) ||
    at > nowMs + DEADLINE_MS ||
    !Array.isArray(problems) ||
    !Array.isArray(warnings) ||
    !record(counts) ||
    (safe !== null &&
      (!record(safe) ||
        !positive(safe.end) ||
        (safe.since !== null && (!positive(safe.since) || safe.since > at))))
  )
    return unknown;
  // assess() omits zero counts. A present null is malformed.
  const failedSamples = Object.hasOwn(counts, "database") ? counts.database : 0;
  if (!positive(failedSamples)) return unknown;
  // assess() carries the safe point and unprotected gap over a failed read. Never emit the gap.
  // The fail counter leads the problem list by up to three looks.
  const stale = nowMs - at > STALE;
  const failed = failedSamples > 0 || problems.includes("database");
  // A first failure can predate identification. A successful read always supplies the system.
  if (!failed && (typeof data.system !== "string" || !data.system.trim())) return unknown;
  return {
    system: typeof data.system === "string" ? data.system.trim() : undefined,
    status: "ok",
    sampledAt: iso(at),
    watcher: stale ? "stale" : "fresh",
    database: stale ? "unknown" : failed ? "failed" : "answered",
    failedSamples,
    problems: problems.length,
    warnings: warnings.length,
    protectedAt: safe && positive(safe.since) ? iso(safe.since) : null,
    protectedThrough: safe && positive(safe.end) ? safe.end : null,
  };
}

/** Keep the fraction for ordering. The public timestamps are always UTC milliseconds. */
type LogTime = { at: string; nanos: number };

function timestamp(line: string): LogTime | null {
  const match = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.(\d{1,9}))?(?:Z|[+-]\d\d:\d\d)$/.exec(line);
  if (!match) return null;
  const ms = Date.parse(match[0]);
  if (!Number.isFinite(ms)) return null;
  return { at: iso(ms), nanos: Number((match[1] ?? "").padEnd(9, "0")) };
}

/** Desktop may prefix a JSON record with a separate UTC timestamp. Prefer that clock. */
function entry(line: string) {
  const prefix = /^\[([^\]]{1,40})\]\s*/.exec(line);
  const stamp = prefix && timestamp(prefix[1]);
  const body = prefix ? line.slice(prefix[0].length) : line;
  if (!body.startsWith("{")) return stamp ? { time: stamp, text: body, component: null } : null;
  let row: unknown;
  try {
    row = JSON.parse(body);
  } catch {
    // intentional-swallow: the tail may cut a record in half. Never echo its text.
    return null;
  }
  if (!record(row) || typeof row.msg !== "string") return null;
  const time = stamp ?? (typeof row.time === "string" ? timestamp(row.time) : null);
  return time ? { time, text: row.msg, component: row.component, container: row.container } : null;
}

function history(
  reading: Reading,
  observe: (text: string, time: LogTime, component: unknown, container: unknown) => void
) {
  let firstAt: string | null = null;
  let lastAt: string | null = null;
  let entries = 0;
  let rejected = 0;
  for (const line of reading.raw.split("\n")) {
    if (!line.trim()) continue;
    const event = entry(line);
    if (!event) {
      rejected++;
      continue;
    }
    const { time, text, component } = event;
    const { at } = time;
    if (!firstAt || at < firstAt) firstAt = at;
    if (!lastAt || at > lastAt) lastAt = at;
    entries++;
    observe(text, time, component, event.container);
  }
  function status() {
    if (reading.status !== "ok") return reading.status;
    if (!entries) return "invalid";
    return rejected ? "partial" : "ok";
  }
  return { status: status(), firstAt, lastAt, entries, rejected };
}

function vm(reading: Reading, id?: string) {
  let nodeExitCleanupErrorAt: string | null = null;
  let oomKills = 0;
  let panics = 0;
  let diskFull = 0;
  let ioErrors = 0;
  let containerdDeadlines = 0;
  let healthStartTimeouts = 0;
  let lastContainerdDeadlineAt: string | null = null;
  let lastHealthStartTimeoutAt: string | null = null;
  const coverage = history(reading, (line, { at }, component, container) => {
    if (
      id &&
      container === id &&
      component === "command" &&
      line === "failed to delete container from containerd" &&
      (!nodeExitCleanupErrorAt || at > nodeExitCleanupErrorAt)
    )
      nodeExitCleanupErrorAt = at;
    if (/out of memory: killed process|oom-kill:/i.test(line)) oomKills++;
    if (/kernel panic/i.test(line)) panics++;
    if (/no space left on device|\bENOSPC\b/i.test(line)) diskFull++;
    if (/\bI\/O error\b/i.test(line)) ioErrors++;
    if (
      component === "containerd" &&
      line.includes("post event") &&
      line.includes("context deadline exceeded")
    ) {
      containerdDeadlines++;
      if (!lastContainerdDeadlineAt || at > lastContainerdDeadlineAt) lastContainerdDeadlineAt = at;
    }
    if (component === "command" && line.includes("timed out starting health check for container")) {
      healthStartTimeouts++;
      if (!lastHealthStartTimeoutAt || at > lastHealthStartTimeoutAt) lastHealthStartTimeoutAt = at;
    }
  });
  return {
    nodeExitCleanupErrorAt,
    ...coverage,
    oomKills,
    panics,
    diskFull,
    ioErrors,
    containerdDeadlines,
    lastContainerdDeadlineAt,
    healthStartTimeouts,
    lastHealthStartTimeoutAt,
  };
}

type RequestEvent = LogTime & { target: "name" | "id"; sent: boolean };

function counts(events: RequestEvent[]) {
  // A reply at the exact same instant cannot prove it followed the request. Count replies
  // first on ties, so they can only settle earlier requests for this action and target.
  events.sort((a, b) => {
    if (a.at !== b.at) return a.at < b.at ? -1 : 1;
    return a.nanos - b.nanos || Number(a.sent) - Number(b.sent);
  });
  const pending = { name: 0, id: 0 };
  let sent = 0;
  let lastSentAt: string | null = null;
  let lastReplyAt: string | null = null;
  for (const event of events) {
    if (event.sent) {
      sent++;
      pending[event.target]++;
      lastSentAt = event.at;
    } else {
      if (pending[event.target] > 0) pending[event.target]--;
      lastReplyAt = event.at;
    }
  }
  return {
    sent,
    replies: events.length - sent,
    unmatched: pending.name + pending.id,
    lastSentAt,
    lastReplyAt,
  };
}

/** An unmatched request is evidence only in these log tails. It may have finished elsewhere. */
function requests(
  recent: Reading,
  previous: { samples: Reading[]; directory: Reading },
  id: string | undefined
) {
  const restarts: RequestEvent[] = [];
  const inspections: RequestEvent[] = [];
  function recordRequest(line: string, time: LogTime) {
    const match =
      /(>>|<<)\s+(GET|POST)\s+\/(?:v\d+\.\d+\/)?containers\/([^/ ]+)\/(restart|json)(?=[?\s]|$)/.exec(
        line
      );
    if (!match || (match[3] !== id && match[3] !== PRODUCTION)) return;
    const [, direction, method, , action] = match;
    const restart = action === "restart";
    if (method !== (restart ? "POST" : "GET")) return;
    const events = restart ? restarts : inspections;
    events.push({
      ...time,
      target: match[3] === PRODUCTION ? "name" : "id",
      sent: direction === ">>",
    });
  }

  // Collect across rotations before matching. Check the current tail separately.
  const older = previous.samples.map((sample) => history(sample, recordRequest));
  const current = history(recent, recordRequest);
  const logs = [...older, current];
  const rotations = previous.directory.status;
  const entries = logs.reduce((n, log) => n + log.entries, 0);
  const complete = rotations === "ok" && logs.every((log) => log.status === "ok");
  const times = logs.flatMap((log) => (log.firstAt && log.lastAt ? [log.firstAt, log.lastAt] : []));
  times.sort();
  return {
    older,
    status: complete ? "ok" : entries ? "partial" : current.status,
    firstAt: times.at(0) ?? null,
    lastAt: times.at(-1) ?? null,
    entries,
    current,
    rotations,
    files: [...previous.samples, recent].filter((s) => s.status === "ok").length,
    match: id ? "name-and-id" : "name-only",
    restarts: counts(restarts),
    inspections: counts(inspections),
  };
}

async function collect(home: string, read: Read, nowMs: number) {
  const host = ["docker", "--host", `unix://${join(home, ".docker/run/docker.sock")}`, "container"];
  const log = join(home, "Library/Containers/com.docker.docker/Data/log");
  const tail = (path: string) => read(["/usr/bin/tail", "-c", String(SAMPLE_BYTES), path]);
  const monitor = (name: string) => tail(join(log, "host", name));
  const older = async () => {
    const directory = await read(["/bin/ls", "-1", join(log, "host")]);
    const files = directory.raw
      .split("\n")
      .filter((name) => /^monitor\.log\.\d{8}-\d{6}\.\d{3}$/.test(name))
      .sort()
      .slice(-ROTATIONS);
    return { directory, samples: await Promise.all(files.map(monitor)) };
  };
  const [list, inspect, status, consoleLog, init, current, previous] = await Promise.all([
    read([
      ...host,
      "ls",
      "--all",
      "--no-trunc",
      "--filter",
      `name=^/${PRODUCTION}$`,
      "--format",
      "{{.ID}} {{.State}}",
    ]),
    read([...host, "inspect", "--format", "{{.State.Status}} {{.State.StartedAt}}", PRODUCTION]),
    tail(join(home, ".local/share/minsky/cluster/backup/state/status.json")),
    tail(join(log, "vm/console.log")),
    tail(join(log, "vm/init.log")),
    monitor(MONITOR),
    older(),
  ]);
  const { id, summary } = docker(list, inspect, nowMs);
  const { older: windows, ...monitorSummary } = requests(current, previous, id);
  const { nodeExitCleanupErrorAt, ...initSummary } = vm(init, id);
  const { nodeExitCleanupErrorAt: _unused, ...consoleSummary } = vm(consoleLog);
  const { system, ...snapshot } = backup(status, nowMs);
  return {
    id,
    system,
    nodeExitCleanupErrorAt,
    windows,
    report: {
      capturedAt: iso(nowMs),
      docker: summary,
      backup: snapshot,
      vm: { console: consoleSummary, init: initSummary },
      requests: monitorSummary,
    },
  };
}

async function collectBounded(home: string, run: Run, nowMs: number = Date.now()) {
  const controller = new AbortController();
  const { signal } = controller;
  const deadline = Promise.withResolvers<undefined>();
  const timer = setTimeout(() => {
    deadline.resolve(undefined);
    controller.abort();
  }, DEADLINE_MS);

  const read: Read = async (args) => {
    try {
      const raw = signal.aborted
        ? undefined
        : await Promise.race([run(args, signal), deadline.promise]);
      return raw === undefined ? { status: "timeout", raw: "" } : { status: "ok", raw };
    } catch {
      // intentional-swallow: preserve the failure without copying child errors or paths.
      return { status: signal.aborted ? "timeout" : "failed", raw: "" };
    }
  };
  try {
    return await collect(home, read, nowMs);
  } finally {
    clearTimeout(timer);
  }
}

export async function captureIncident(home: string, run: Run, nowMs: number = Date.now()) {
  return (await collectBounded(home, run, nowMs)).report;
}

export async function incidentCommand(
  args: string[],
  run: Run,
  home: string,
  nowMs: number,
  read: (path: string) => Promise<string>
) {
  if (!args.length) return captureIncident(home, run, nowMs);
  if (args[0] === "--compare") return compare(args, nowMs, read);
  if (args[0] !== "--observe" || (args.length !== 2 && args.length !== 3))
    throw new Error("Invalid incident arguments");
  const { id, system, report, windows, nodeExitCleanupErrorAt } = await collectBounded(
    home,
    run,
    nowMs
  );
  const { requests, backup } = report;
  return observation(args[1], args[2], id, system, {
    capturedAt: report.capturedAt,
    lifecycle: report.docker.state,
    coverage: {
      list: report.docker.list,
      inspect: report.docker.inspect,
      backup: backup.status,
      init: report.vm.init,
      console: report.vm.console,
      current: requests.current,
      rotations: requests.rotations,
      previous: windows,
      match: requests.match,
    },
    nodeExitCleanupErrorAt,
    vmFirstAt: report.vm.init.firstAt,
    vmLastAt: report.vm.init.lastAt,
    startedAt: report.docker.startedAt,
    databaseAnswered: backup.database === "answered",
    sampledAt: "sampledAt" in backup ? backup.sampledAt : null,
    protectedThrough: "protectedThrough" in backup ? backup.protectedThrough : null,
    protectedAt: "protectedAt" in backup ? backup.protectedAt : null,
    firstAt: requests.firstAt,
    lastAt: requests.lastAt,
    complete: requests.status === "ok",
    ...requests.restarts,
  });
}

const runLocal: Run = async (args, signal) => {
  const child = Bun.spawn(args, {
    env: { HOME: homedir(), PATH: process.env.PATH },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    maxBuffer: SAMPLE_BYTES,
    signal,
    killSignal: "SIGKILL",
  });
  const output = await new Response(child.stdout).text();
  if ((await child.exited) !== 0) throw Error("Read failed");
  return output;
};

if (import.meta.main) {
  const result = await incidentCommand(
    Bun.argv.slice(2),
    runLocal,
    homedir(),
    Date.now(),
    async (path) => Bun.file(path).text()
  ).catch(async () => {
    await Bun.write(
      Bun.stderr,
      "Invalid incident evidence or arguments. Check the saved files and owner locally.\n"
    );
    process.exit(1);
  });
  await Bun.write(Bun.stdout, `${JSON.stringify(result, null, 2)}\n`);
  // A wedged child may still hold a pipe open after cancellation. Never wait for it on exit.
  process.exit(0);
}
