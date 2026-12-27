/** Synthetic macOS controls for verify-cockpit-memory. */
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type postgres from "postgres";
import { BYTES_PER_MB } from "@minsky/shared/constants";
import { readProcessMemory } from "@minsky/shared/process-memory";

const OBSERVER_FILE = "observer.tsv";
const WAIT_MS = 3_000;
const POLL_MS = 50;
const OBSERVE_MS = 12_000;
const TARGET_MS = 5_000;

export function readyBeforeWrite(
  at: number,
  registered: number,
  offset: number | undefined,
  seeded: number
) {
  return registered < at && offset !== undefined && offset < at && seeded < at;
}

export function notificationResult(
  at: number,
  events: number[],
  saved: number | undefined,
  copies: number
) {
  const callbacks = events.filter((t) => t >= at);
  const captureMs = saved === undefined ? null : saved - at;
  return {
    firstCallbackMs: callbacks.length ? Math.min(...callbacks) - at : null,
    callbacks: callbacks.length,
    captureMs,
    copies,
    passed: captureMs !== null && captureMs <= TARGET_MS && copies === 1,
  };
}

export async function startObserver(home: string, paths: string[]) {
  const output = join(home, OBSERVER_FILE);
  const child = Bun.spawn(
    ["/usr/bin/swift", join(import.meta.dir, "transcript-observer.swift"), ...paths],
    {
      cwd: home,
      env: { HOME: home, TMPDIR: home, PATH: "/usr/bin:/bin" },
      stdout: Bun.file(output),
      stderr: "inherit",
    }
  );
  const deadline = performance.now() + 60_000;
  while (child.exitCode === null && performance.now() < deadline) {
    if (existsSync(output) && readFileSync(output, "utf8").includes(" ready")) return child;
    await Bun.sleep(POLL_MS);
  }
  if (child.exitCode === null) child.kill();
  throw new Error("Independent observer did not start");
}

function events(path: string) {
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .map((row) => {
      const [at, id, phase] = row.split(" ");
      return { at: Number(at), id, phase };
    });
}

async function databaseStats(sql: postgres.Sql) {
  const [row] = await sql`SELECT xact_commit, tup_inserted, tup_updated
    FROM pg_stat_database WHERE datname = current_database()`;
  return [
    Number(row?.["xact_commit"]),
    Number(row?.["tup_inserted"]),
    Number(row?.["tup_updated"]),
  ];
}

export async function measureNotifications(input: {
  home: string;
  pid: number;
  sql: postgres.Sql;
  writes: { path: string; id: string; line: string; uuid: string }[];
  observer: ReturnType<typeof Bun.spawn>;
  maxMb: number;
  afterStartup?: boolean;
  replay?: boolean;
}) {
  const { home, pid, sql, writes, observer, maxMb } = input;
  const health = Date.now();

  await Bun.sleep(Math.max(0, (input.afterStartup ? 65_000 : WAIT_MS) - (Date.now() - health)));
  const before = await databaseStats(sql);
  const writesAt = writes.map(({ path, line }) => {
    const at = Date.now();
    appendFileSync(path, line);
    return at;
  });
  const start = writesAt[0];
  if (start === undefined) throw new Error("No synthetic appends");
  const saved = new Map<string, number>();
  const ids = writes.map((w) => w.id);
  const uuids = writes.map((w) => w.uuid);
  let peak = 0;
  let peakCpu = 0;
  let samples = 0;
  let polls = 0;
  let copies = new Map<string, number>();
  do {
    if (Date.now() - start >= samples * 1_000) {
      const reading = readProcessMemory(pid);
      if (!reading.ok) throw new Error(reading.reason);
      peak = Math.max(peak, Math.round(reading.bytes / BYTES_PER_MB));
      const usage = Bun.spawnSync(["ps", "-p", String(pid), "-o", "%cpu="], { timeout: 2000 });
      if (usage.exitCode !== 0) throw new Error("Cannot sample Cockpit CPU");
      peakCpu = Math.max(peakCpu, Number(usage.stdout.toString().trim()));
      samples++;
    }
    const records = await sql`SELECT recent.uuid, count(*) AS copies
      FROM unnest(${ids}::text[]) c(id) CROSS JOIN LATERAL (
        SELECT line->>'uuid' AS uuid FROM transcript_lines
        WHERE agent_session_id = c.id ORDER BY line_ordinal DESC LIMIT 12
      ) recent WHERE recent.uuid IN ${sql(uuids)} GROUP BY recent.uuid`;
    polls++;
    copies = new Map(records.map((row) => [String(row["uuid"]), Number(row["copies"])]));
    for (const id of copies.keys()) if (!saved.has(id)) saved.set(id, Date.now());
    await Bun.sleep(saved.size === writes.length ? 500 : POLL_MS);
  } while (Date.now() - start <= OBSERVE_MS);
  const after = await databaseStats(sql);
  const finalCounts = await sql`SELECT line->>'uuid' AS uuid, count(*) AS copies
      FROM transcript_lines WHERE agent_session_id IN ${sql(ids)}
      AND line->>'uuid' IN ${sql(uuids)} GROUP BY line->>'uuid'`;
  copies = new Map(finalCounts.map((row) => [String(row["uuid"]), Number(row["copies"])]));
  if (observer.exitCode !== null) throw new Error("Observer stopped early");
  const os = events(join(home, OBSERVER_FILE));
  const timing = events(join(home, "timing.tsv"));
  const when = (phase: string, id?: string) =>
    timing.find((e) => e.phase === phase && (!id || e.id === id))?.at;
  const registered = when("watch");
  const seeded = when("seeded");
  if (!registered || !seeded) throw new Error("Missing watcher registration or seed marker");
  const stats = after.map((value, i) => value - Number(before[i]));
  console.log(
    JSON.stringify({
      registered: registered - start,
      seeded: seeded - start,
      peak,
      peakCpu,
      polls,
      databaseIncludingProbe: { commits: stats[0], inserts: stats[1], updates: stats[2] },
      maxLoopGapMs: Math.max(
        0,
        ...timing.filter((e) => e.phase === "gap" && e.at >= start).map((e) => Number(e.id))
      ),
      rawTotal: timing.filter(
        (e) => e.phase === (input.replay ? "suppressed" : "raw") && e.at >= start
      ).length,
    })
  );
  const results = writes.map(({ id, uuid }, i) => {
    const at = writesAt[i];
    if (at === undefined) throw new Error("Missing append timestamp");
    const control = (phase: string) =>
      os.find((e) => e.id === String(i) && e.phase === phase && e.at >= at)?.at;
    const relative = (t?: number) => (t === undefined ? null : t - at);
    const processes = timing.filter((e) => e.phase === "process" && e.id === id && e.at >= at);
    const ingests = timing.filter((e) => e.phase === "ingest" && e.id === id && e.at >= at);
    const first = (phase: string) =>
      timing.find((e) => e.phase === phase && e.id === id && e.at >= at)?.at;
    const raw = timing
      .filter((e) => e.phase === (input.replay ? "suppressed" : "raw") && e.id === id)
      .map((e) => e.at);
    const replayMs = input.replay ? relative(first("raw")) : null;
    const result = notificationResult(at, raw, saved.get(uuid), copies.get(uuid) ?? 0);
    const ready = readyBeforeWrite(at, registered, when("seed", id), seeded);
    const expired = !input.afterStartup || at - seeded > 60_000;
    const replayed =
      !input.replay ||
      (processes.length >= 2 &&
        ingests.length === 1 &&
        replayMs !== null &&
        replayMs >= TARGET_MS &&
        processes.some((e) => e.at >= at + replayMs));
    const passed = ready && expired && replayed && result.passed && control("vnode") !== undefined;
    console.log(
      JSON.stringify({
        i,
        ready,
        vnode: relative(control("vnode")),
        stream: relative(control("stream")),
        seed: relative(when("seed", id)),
        replayMs,
        processes: processes.length,
        ingests: ingests.length,
        sizeEvent: relative(first("stat")),
        check: relative(first("check")),
        process: relative(first("process")),
        ingest: relative(first("ingest")),
        commit: relative(first("committed")),
        ...result,
        passed,
      })
    );
    return passed;
  });
  return results.every(Boolean) && peak < maxMb ? 0 : 1;
}
