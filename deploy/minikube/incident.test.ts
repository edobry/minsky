import { afterEach, describe, expect, test } from "bun:test";
import { clock, pass } from "../../packages/shared/src/test-support/fake-clock";
import { captureIncident, incidentCommand, DEADLINE_MS, type Run } from "./incident";

const NOW = Date.UTC(2026, 9, 12, 9);
const MINUTE = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();
const OLD = iso(NOW - 60 * MINUTE);
const ID = "a".repeat(64);
const PRIVATE = "private-payload";
const HOME = "/invented/home";
const LOG = `${HOME}/Library/Containers/com.docker.docker/Data/log`;
const STATUS = `${HOME}/.local/share/minsky/cluster/backup/state/status.json`;
const MONITOR = "monitor.log";
const POST_DEADLINE = "post event: context deadline exceeded";
const PREVIOUS = `${MONITOR}.20261012-085900.001`;
const REQUESTED = iso(NOW - MINUTE);
const REPLIED = iso(NOW - 1000);
const SEND = `[${REQUESTED}] >> POST /v1.57/containers/${ID}/restart`;
const REPLY = `[${REPLIED}] << POST /v1.57/containers/${ID}/restart`;
const WATCH = {
  at: NOW - 500,
  problems: [],
  warnings: [],
  counts: {},
  system: PRIVATE,
  safe: { since: NOW - MINUTE, end: 42 },
};
const HEALTHY = {
  list: `${ID} running`,
  inspect: `running ${OLD}`,
  status: JSON.stringify(WATCH),
  previous: SEND,
  monitor: REPLY,
  vm: `[${REPLIED}] running`,
};

type Sample = Partial<Record<keyof typeof HEALTHY, string | Error | Promise<string>>>;

function fixture(changes: Sample = {}) {
  const input = { ...HEALTHY, ...changes };
  const calls: string[][] = [];
  const signals: AbortSignal[] = [];
  const run: Run = async (args, signal) => {
    calls.push([...args]);
    signals.push(signal);
    if (args[0] === "/bin/ls") return [PREVIOUS, MONITOR, PRIVATE].join("\n");
    const path = args.at(-1);
    const reply = args.includes("inspect")
      ? input.inspect
      : args.includes("ls")
        ? input.list
        : path === STATUS
          ? input.status
          : path?.endsWith(PREVIOUS)
            ? input.previous
            : path?.endsWith(MONITOR)
              ? input.monitor
              : input.vm;
    if (reply instanceof Error) throw reply;
    return reply;
  };
  return { run, calls, signals };
}

const capture = (sample: Sample = {}) => captureIncident(HOME, fixture(sample).run, NOW);

const CONFLICT = "resolve-conflict";
const INVALID = "Invalid incident evidence";
const OWNER = "12345678-aaaa-bbbb-cccc-111111111111";
const ATTEMPT = "2026-12-25T19:57:47.000Z";
const START = Date.parse(ATTEMPT);
const DUE = START + 5 * MINUTE;
const SEND_NOW = SEND.replace(REQUESTED, ATTEMPT);
const OFFLINE = {
  previous: SEND_NOW,
  monitor: "missing",
  status: JSON.stringify({ ...WATCH, at: START, counts: { database: 1 } }),
};

async function observe(at: number, changes: Sample = OFFLINE, owner = OWNER) {
  return incidentCommand(
    ["--observe", owner, ...(at === START ? [ATTEMPT] : [])],
    fixture(changes).run,
    HOME,
    at,
    async () => ""
  );
}

async function replay(first: unknown, later: unknown, now = DUE, owner = OWNER) {
  const live = fixture();
  const result = await incidentCommand(
    ["--compare", "first", "later", owner],
    live.run,
    HOME,
    now,
    async (path) => JSON.stringify(path === "first" ? first : later)
  );
  expect(live.calls).toEqual([]);
  return result;
}

describe("offline incident handover", () => {
  test("retains the decision clock and safe point when the later log and backup vanish", async () => {
    const first = await observe(START);
    const later = await observe(DUE, { previous: "", monitor: "", status: "" });
    expect(await replay(first, later)).toMatchObject({
      decision: "reconcile-now",
      elapsedMs: 300000,
      deadline: iso(DUE),
      first: { firstAt: ATTEMPT, protectedThrough: 42, unmatched: 1 },
      later: { firstAt: null, protectedThrough: null, unmatched: 0 },
    });
    expect(await replay(first, later, Date.parse("2026-12-25T21:15:38Z"))).toMatchObject({
      decision: "reconcile-now",
      elapsedMs: 4671000,
      deadline: iso(DUE),
    });
    const before = await observe(DUE - 1);
    expect(await replay(first, before, DUE - 1)).toMatchObject({ decision: "check-progress" });
  });

  test("a reply including a late 502 does not establish recovery", async () => {
    const later = await observe(DUE, {
      ...OFFLINE,
      monitor: `${REPLY.replace(REPLIED, iso(DUE))} 502`,
    });
    expect(await replay(await observe(START), later)).toMatchObject({
      decision: "reconcile-now",
      later: { lastReplyAt: iso(DUE) },
    });
  });

  test("only a consistent running node can use a new start as recovery evidence", async () => {
    const first = await observe(START);
    for (const [listed, observed, state] of [
      ["exited", "exited", "exited"],
      ["running", "dead", "inconclusive"],
      ["dead", "dead", "dead"],
      ["running", "running", "recent-start"],
    ]) {
      const later = await observe(DUE, {
        ...OFFLINE,
        list: `${ID} ${listed}`,
        inspect: `${observed} ${iso(DUE)}`,
      });
      expect(await replay(first, later)).toMatchObject({
        decision: state === "recent-start" ? "verify-recovery" : "reconcile-now",
        later: { lifecycle: state },
      });
    }
    await expect(replay(first, { ...(await observe(DUE)), lifecycle: PRIVATE })).rejects.toThrow(
      INVALID
    );
  });

  test("retains each source failure separately from an empty or partial read", async () => {
    const first = await observe(START, {
      ...OFFLINE,
      monitor: new Error(PRIVATE),
      vm: new Error(PRIVATE),
    });
    const later = await observe(DUE, {
      ...OFFLINE,
      monitor: "",
      previous: new Error(PRIVATE),
      vm: "",
    });
    const result = await replay(first, later);
    expect(result).toMatchObject({
      first: {
        coverage: {
          init: { status: "failed" },
          console: { status: "failed" },
          current: { status: "failed" },
          rotations: "ok",
          previous: [{ status: "ok", firstAt: ATTEMPT }],
        },
      },
      later: {
        coverage: {
          init: { status: "invalid" },
          console: { status: "invalid" },
          current: { status: "invalid" },
          rotations: "ok",
          previous: [{ status: "failed" }],
        },
      },
    });
    expect(JSON.stringify(result)).not.toContain(PRIVATE);
    await expect(
      replay(first, { ...later, coverage: { current: { status: PRIVATE } } })
    ).rejects.toThrow(INVALID);
  });

  test("new readiness evidence switches to verification", async () => {
    const later = await observe(DUE, {
      ...OFFLINE,
      status: JSON.stringify({ ...WATCH, at: DUE, safe: { since: DUE, end: 90 } }),
    });
    expect(await replay(await observe(START), later)).toMatchObject({
      decision: "verify-recovery",
    });
  });

  test("keeps the original node exit cleanup warning after VM rotation", async () => {
    const warning = (time: string, container: string, component: string) =>
      JSON.stringify({
        time,
        component,
        container,
        error: PRIVATE,
        msg: "failed to delete container from containerd",
      });
    const vm = [
      warning(ATTEMPT, ID, "command"),
      warning(OLD, ID, "command"),
      warning(iso(DUE), ID, "unrelated"),
      warning(iso(DUE), "b".repeat(64), "command"),
    ].join("\n");
    const first = await observe(START, { ...OFFLINE, vm });
    const later = await observe(DUE, { ...OFFLINE, vm: "" });
    expect(await replay(first, later)).toMatchObject({
      first: { nodeExitCleanupErrorAt: ATTEMPT, vmFirstAt: OLD, vmLastAt: iso(DUE) },
      later: { nodeExitCleanupErrorAt: null, vmFirstAt: null, vmLastAt: null },
    });
    expect(await observe(START, { ...OFFLINE, vm, list: "" })).toMatchObject({
      nodeExitCleanupErrorAt: null,
    });
    expect(JSON.stringify(first)).not.toContain(PRIVATE);
    expect(JSON.stringify(first)).not.toContain(ID);
    expect(await capture({ vm })).not.toHaveProperty("nodeExitCleanupErrorAt");
  });

  test("an old recovery signal cannot hide a later overdue decision", async () => {
    const later = await observe(DUE, { ...OFFLINE, status: JSON.stringify({ ...WATCH, at: DUE }) });
    expect(await replay(await observe(START), later, DUE + 5 * MINUTE)).toMatchObject({
      decision: "reconcile-now",
    });
  });

  test("keeps the clock with no monitor and flags a different database or scope", async () => {
    const first = await observe(START, { ...OFFLINE, previous: "" });
    const later = await observe(DUE, { ...OFFLINE, previous: "" });
    expect(await replay(first, later)).toMatchObject({
      decision: "reconcile-now",
      deadline: iso(DUE),
    });
    const changed = await observe(DUE, {
      ...OFFLINE,
      status: JSON.stringify({ ...WATCH, system: "other", at: DUE }),
    });
    expect(await replay(first, changed)).toMatchObject({ decision: CONFLICT });
    await expect(replay(first, { ...later, scope: "other" })).rejects.toThrow(INVALID);
  });

  test("stops on changed node, conflicting holder or overlapping attempts", async () => {
    const first = await observe(START);
    const other = OWNER.replace("aaaa", "ffff");
    for (const later of [
      await observe(DUE, { ...OFFLINE, list: `${"b".repeat(64)} running` }),
      await observe(DUE, OFFLINE, other),
      await observe(DUE, { ...OFFLINE, monitor: SEND_NOW.replace(ATTEMPT, iso(DUE)) }),
    ])
      expect(await replay(first, later)).toMatchObject({ decision: CONFLICT });
    expect(await replay(first, await observe(DUE), DUE, other)).toMatchObject({
      decision: CONFLICT,
    });
  });

  test("excludes arbitrary payloads from saved and replayed output and rejects malformed evidence", async () => {
    const first = await observe(START);
    const later = await observe(DUE);
    const result = await replay({ ...first, extra: PRIVATE }, later);
    for (const value of [PRIVATE, HOME, ID, OWNER, SEND_NOW])
      expect(JSON.stringify({ first, later, result })).not.toContain(value);
    await expect(replay({ ...first, capturedAt: PRIVATE }, later)).rejects.toThrow(INVALID);
    await expect(replay(later, first)).rejects.toThrow(INVALID);
  });
});

describe("one manual incident capture", () => {
  test("joins a request and reply across log rotation and reports the protected point", async () => {
    const report = await capture();

    expect(report.docker).toMatchObject({
      state: "running",
      list: "ok",
      inspect: "ok",
      startedAt: OLD,
    });
    expect(report.requests.restarts).toEqual({
      sent: 1,
      replies: 1,
      unmatched: 0,
      lastSentAt: REQUESTED,
      lastReplyAt: REPLIED,
    });
    expect(report.backup).toMatchObject({
      sampledAt: iso(WATCH.at),
      watcher: "fresh",
      database: "answered",
      protectedAt: REQUESTED,
      protectedThrough: 42,
    });
    expect(report.vm.console).toMatchObject({ lastAt: REPLIED, panics: 0 });
    expect(JSON.stringify(report)).not.toContain(ID);
  });

  test("keeps restart, backup and VM evidence when only node inspection hangs", async () => {
    clock.useFakeTimers();
    const { run, signals } = fixture({
      inspect: new Promise<string>(() => {}),
      monitor: `[${REPLIED}] >> GET /v1.57/containers/${ID}/json`,
      vm: `[${REQUESTED}] Out of memory: Killed process 99 ${PRIVATE}\n[${REPLIED}] Kernel panic`,
      status: JSON.stringify({
        ...WATCH,
        problems: ["database"],
        warnings: [PRIVATE],
        counts: { database: 7 },
        unprotected: { bytes: 914 },
      }),
    });

    const reading = captureIncident(HOME, run, NOW);
    await pass(DEADLINE_MS, { stepMs: DEADLINE_MS });
    const report = await reading;

    expect(report.docker).toMatchObject({
      state: "node-inspect-timeout",
      listed: "running",
      inspect: "timeout",
    });
    expect(report.requests.restarts).toMatchObject({ unmatched: 1, lastSentAt: REQUESTED });
    expect(report.requests.inspections).toMatchObject({ unmatched: 1, lastSentAt: REPLIED });
    expect(report.vm.init).toMatchObject({ oomKills: 1, panics: 1, firstAt: REQUESTED });
    expect(report.backup).toMatchObject({
      watcher: "fresh",
      database: "failed",
      failedSamples: 7,
      protectedAt: REQUESTED,
      warnings: 1,
    });
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    const output = JSON.stringify(report);
    for (const privateValue of [PRIVATE, ID, HOME, "914"]) {
      expect(output).not.toContain(privateValue);
    }
  });

  test("uses monitor JSON fields even when the request ends directly before the closing quote", async () => {
    const log = (msg: string, time: string) =>
      JSON.stringify({ msg, time: time.replace(".000Z", ".000001234Z"), private: PRIVATE });
    const previous = log(`>> POST /v1.57/containers/${ID}/restart`, REQUESTED);
    const reply = JSON.stringify({
      component: "apiproxy",
      msg: `<< POST /v1.57/containers/${ID}/restart`,
      time: "2026-10-12T03:59:58.999999999-05:00",
      user_agent: PRIVATE,
    });
    const monitor = [
      `[${REPLIED.replace(".000Z", ".000007890Z")}] ${reply}`,
      log(`>> GET /v1.57/containers/${ID}/json?size=0`, REPLIED),
      JSON.stringify({ msg: PRIVATE, time: OLD, other: SEND }),
    ].join("\n");

    const { requests } = await capture({ previous, monitor });

    expect(requests.restarts).toEqual({
      sent: 1,
      replies: 1,
      unmatched: 0,
      lastSentAt: REQUESTED,
      lastReplyAt: REPLIED,
    });
    expect(requests.inspections).toMatchObject({ sent: 1, unmatched: 1 });
    expect(requests.firstAt).toBe(OLD);
    expect(JSON.stringify(requests)).not.toContain(PRIVATE);
  });

  test("accepts an unprefixed Docker timestamp with a numeric offset", async () => {
    const monitor = JSON.stringify({
      msg: `<< POST /v1.57/containers/${ID}/restart`,
      time: "2026-10-12T03:59:59.000832123-05:00",
    });

    const { requests } = await capture({ monitor });

    expect(requests.restarts).toMatchObject({ lastReplyAt: REPLIED, unmatched: 0 });
    expect(requests.current).toMatchObject({ status: "ok", entries: 1, firstAt: REPLIED });
  });

  test("keeps older evidence without vouching for an unreadable current monitor", async () => {
    const { requests } = await capture({ monitor: PRIVATE });

    expect(requests.status).toBe("partial");
    expect(requests.current).toMatchObject({ status: "invalid", entries: 0, lastAt: null });
    expect(requests.restarts).toMatchObject({ sent: 1, lastSentAt: REQUESTED });
    expect(JSON.stringify(requests)).not.toContain(PRIVATE);
  });

  test("reports incomplete coverage when only some current entries parse", async () => {
    const { requests } = await capture({ monitor: `${PRIVATE}\n${REPLY}\n` });

    expect(requests.status).toBe("partial");
    expect(requests.current).toMatchObject({ status: "partial", entries: 1 });
    expect(requests.restarts).toMatchObject({ replies: 1, lastReplyAt: REPLIED });
  });

  test("does not infer a successful database read from a null failure count", async () => {
    const { backup } = await capture({
      status: JSON.stringify({ ...WATCH, counts: { database: null } }),
    });

    expect(backup).toMatchObject({ status: "invalid", database: "unknown" });
  });

  test("requires a nonempty system identity before reporting a successful read", async () => {
    for (const system of [undefined, "", "  ", 5]) {
      const { backup } = await capture({ status: JSON.stringify({ ...WATCH, system }) });

      expect(backup.database).toBe("unknown");
    }
  });

  test("preserves failed first reads before the database identity is known", async () => {
    const status = { ...WATCH, system: undefined, safe: null, counts: { database: 1 } };
    const { backup } = await capture({ status: JSON.stringify(status) });

    expect(backup).toMatchObject({ watcher: "fresh", database: "failed", failedSamples: 1 });
  });

  test("reports failed database reads before the watcher has emitted a warning", async () => {
    const report = await capture({ status: JSON.stringify({ ...WATCH, counts: { database: 1 } }) });
    expect(report.backup).toMatchObject({ watcher: "fresh", database: "failed", warnings: 0 });
  });

  test("counts VM timeouts without copying component messages or container IDs", async () => {
    const line = (time: string, component: string, msg: string) =>
      JSON.stringify({ time, component, msg });
    const vm = [
      line(REQUESTED, "containerd", POST_DEADLINE),
      line(REPLIED, "command", `timed out starting health check for container ${ID}`),
      line(REPLIED, "other", POST_DEADLINE),
      line(REPLIED, "containerd", "another operation: context deadline exceeded"),
    ].join("\n");

    const report = await capture({ vm });

    expect(report.vm.init).toMatchObject({
      containerdDeadlines: 1,
      lastContainerdDeadlineAt: REQUESTED,
      healthStartTimeouts: 1,
      lastHealthStartTimeoutAt: REPLIED,
    });
    expect(JSON.stringify(report)).not.toContain(ID);
  });

  test("keeps the latest VM deadline when an older line arrives last", async () => {
    const vm = [REPLIED, OLD]
      .map((time) =>
        JSON.stringify({
          time,
          component: "containerd",
          msg: POST_DEADLINE,
        })
      )
      .join("\n");
    expect((await capture({ vm })).vm.init).toMatchObject({ lastContainerdDeadlineAt: REPLIED });
  });

  test("separates an unreachable daemon and an old backup sample", async () => {
    const failed = new Error(PRIVATE);
    const report = await capture({
      list: failed,
      inspect: failed,
      status: JSON.stringify({ ...WATCH, at: NOW - 3 * MINUTE, safe: null }),
      vm: failed,
    });

    expect(report.docker.state).toBe("unavailable");
    expect(report.backup).toMatchObject({ watcher: "stale", database: "unknown" });
    expect(report.vm.console.status).toBe("failed");
    expect(report.requests.match).toBe("name-only");
    expect(JSON.stringify(report)).not.toContain(PRIVATE);
  });

  test("distinguishes a newly started node from evidence of restored database access", async () => {
    const report = await capture({
      inspect: `running ${REQUESTED}`,
      status: JSON.stringify({ ...WATCH, counts: { database: 2 } }),
    });

    expect(report.docker.state).toBe("recent-start");
    expect(report.backup.database).toBe("failed");
  });

  test("does not cancel a request with an earlier reply or a different container's reply", async () => {
    const report = await capture({
      previous: REPLY.replace(REPLIED, OLD),
      monitor: [SEND, REPLY.replace(ID, PRIVATE)].join("\n"),
    });

    expect(report.requests.restarts).toMatchObject({ sent: 1, replies: 1, unmatched: 1 });
  });

  test("requires a reply for the exact target and operation without revealing either target", async () => {
    const name = "local-minsky";
    const monitor = [
      REPLY.replace(ID, name),
      `[${REPLIED}] << GET /v1.57/containers/${ID}/json`,
    ].join("\n");

    const { requests } = await capture({ monitor });

    expect(requests.restarts).toMatchObject({ sent: 1, replies: 1, unmatched: 1 });
    expect(requests.inspections).toMatchObject({ sent: 0, replies: 1, unmatched: 0 });
    expect(JSON.stringify(requests)).not.toContain(ID);
    expect(JSON.stringify(requests)).not.toContain(name);
  });

  test("keeps requests when earlier replies are written later", async () => {
    const monitor = [SEND, REPLY.replace(REPLIED, OLD)].join("\n");
    const { requests } = await capture({ monitor });

    expect(requests.restarts).toMatchObject({ sent: 2, replies: 1, unmatched: 2 });
  });

  test("orders across rotations and takes the latest request and reply by timestamp", async () => {
    const previous = [REPLY, SEND].join("\n");
    const monitor = [SEND.replace(REQUESTED, OLD), REPLY.replace(REPLIED, REQUESTED)].join("\n");

    const { requests } = await capture({ previous, monitor });

    expect(requests.restarts).toEqual({
      sent: 2,
      replies: 2,
      unmatched: 0,
      lastSentAt: REQUESTED,
      lastReplyAt: REPLIED,
    });
  });

  test("uses submillisecond order and requires a strictly later reply", async () => {
    const previous = SEND.replace(".000Z", ".000000002Z");
    for (const [fraction, expected] of [
      ["001", 1],
      ["002", 1],
      ["003", 0],
    ] as const) {
      const monitor = REPLY.replace(REPLIED, REQUESTED.replace(".000Z", `.000000${fraction}Z`));
      const { requests } = await capture({ previous, monitor });
      expect(requests.restarts.unmatched).toBe(expected);
    }
  });

  test("rejects unrecognised values and never copies them to the result", async () => {
    const report = await capture({
      list: PRIVATE,
      inspect: `${PRIVATE} ${OLD}`,
      vm: PRIVATE,
      status: JSON.stringify({ ...WATCH, safe: { end: PRIVATE, since: PRIVATE } }),
    });

    expect(report.docker.state).toBe("inconclusive");
    expect(report.backup.watcher).toBe("unknown");
    expect(report.vm.init.status).toBe("invalid");
    expect(JSON.stringify(report)).not.toContain(PRIVATE);
  });

  test("runs only local reads and uses one deadline even when every child ignores cancellation", async () => {
    clock.useFakeTimers();
    const signals: AbortSignal[] = [];
    const reading = captureIncident(
      HOME,
      (_argv, signal) => {
        signals.push(signal);
        return new Promise<string>(() => {});
      },
      NOW
    );
    await pass(DEADLINE_MS, { stepMs: DEADLINE_MS });

    const report = await reading;
    expect(report.docker).toMatchObject({ list: "timeout", inspect: "timeout" });
    expect(report.backup.status).toBe("timeout");
    expect(report.vm.init.status).toBe("timeout");
    expect(new Set(signals).size).toBe(1);
    expect(signals[0]?.aborted).toBe(true);
  });

  test("pins Docker to the Desktop socket and reads only the selected logs and watcher file", async () => {
    const { run, calls } = fixture();
    await captureIncident(HOME, run, NOW);

    const host = ["docker", "--host", `unix://${HOME}/.docker/run/docker.sock`, "container"];
    const read = (path: string) => ["/usr/bin/tail", "-c", "1048576", path];
    expect(calls.sort()).toEqual(
      [
        [
          ...host,
          "ls",
          "--all",
          "--no-trunc",
          "--filter",
          "name=^/local-minsky$",
          "--format",
          "{{.ID}} {{.State}}",
        ],
        [...host, "inspect", "--format", "{{.State.Status}} {{.State.StartedAt}}", "local-minsky"],
        ["/bin/ls", "-1", `${LOG}/host`],
        read(`${LOG}/host/${MONITOR}`),
        read(`${LOG}/host/${PREVIOUS}`),
        read(`${LOG}/vm/console.log`),
        read(`${LOG}/vm/init.log`),
        read(STATUS),
      ].sort()
    );
  });

  afterEach(() => clock.useRealTimers());
});
