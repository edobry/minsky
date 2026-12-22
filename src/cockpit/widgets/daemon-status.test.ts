/**
 * Unit tests for the ops-daemon and cockpit-daemon status widgets (mt#5516).
 *
 * The widget runs against injected seams: no network, no git, no tray log.
 */

import { describe, expect, test } from "bun:test";
import {
  createDaemonStatusWidget,
  DAEMON_STATUS_POLL_INTERVAL_MS,
  describeOpsLoops,
  DOWN_ANOMALY_AFTER_MS,
  LOOP_OVERDUE_ALLOWANCE_MS,
  OPS_DAEMON_WIDGET_ID,
  type DaemonStatusDeps,
  type DaemonStatusPayload,
} from "./daemon-status";
import type { DeclaredTarget } from "./declared-target";
import type { EndpointProbe } from "./service-runtime";
import type { ServiceRestartData } from "./service-restarts";

const NOW = Date.UTC(2026, 11, 20, 5, 0, 0);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const FIFTEEN_MINUTES = 15 * MINUTE;
const ONE_DAY = 24 * HOUR;
const OPS_URL = "http://127.0.0.1:48767/health";
const COMMIT = "47c5bd158b7f5d3150a082aa4aebbe5b1511a904";
const DAEMON_STARTED_MS = NOW - 2 * HOUR;
const LIFECYCLE = "package-lifecycle";

const OPS_TARGET: DeclaredTarget = {
  platform: "local",
  healthUrl: OPS_URL,
  remedy: "Restart the local daemon: the tray menu's Ops daemon → Restart.",
  processHealthUrl: OPS_URL,
  publicHealthUrl: null,
  restartCommand: "the tray menu's Ops daemon → Restart",
  restartExpectedWithinSeconds: 120,
};

const OPS_SPEC = {
  id: OPS_DAEMON_WIDGET_ID,
  title: "Ops daemon",
  label: "ops daemon status",
  fallbackHealthUrl: OPS_URL,
  withLoops: true,
};

function isoAgo(ms: number): string {
  return new Date(NOW - ms).toISOString();
}

interface LoopOver {
  name?: string;
  enabled?: boolean;
  mode?: string;
  isRunning?: boolean;
  intervalMs?: number;
  lastStartedAt?: string | null;
  lastRunAt?: string | null;
  lastErrorAt?: string | null;
  errorCount?: number;
  /** Left out by default: a daemon build from before the field existed. */
  dueAt?: string | null;
}

/** A loop that last ran five minutes ago and succeeded. */
function loop(over: LoopOver = {}): Record<string, unknown> {
  return {
    name: LIFECYCLE,
    enabled: true,
    mode: "dry-run",
    scheduled: true,
    isRunning: false,
    intervalMs: FIFTEEN_MINUTES,
    lastStartedAt: isoAgo(5 * MINUTE),
    lastRunAt: isoAgo(5 * MINUTE),
    lastErrorAt: null,
    errorCount: 0,
    ...over,
  };
}

function opsBody(loops: unknown[]): Record<string, unknown> {
  return {
    service: "minsky-ops",
    host: "minsky-ops-daemon",
    status: "ok",
    commit: COMMIT,
    pid: 4242,
    processStartedAtMs: DAEMON_STARTED_MS,
    restartPending: false,
    loops,
  };
}

function answering(loops: unknown[]): () => Promise<EndpointProbe> {
  return async () => ({ ok: true, statusCode: 200, body: opsBody(loops) });
}

function makeDeps(over: Partial<DaemonStatusDeps> = {}): DaemonStatusDeps {
  return {
    resolveTarget: async () => OPS_TARGET,
    probeHealth: answering([loop()]),
    getRestartData: async (): Promise<ServiceRestartData | null> => null,
    now: () => NOW,
    ...over,
  };
}

async function fetchPayload(
  widget: ReturnType<typeof createDaemonStatusWidget>
): Promise<DaemonStatusPayload> {
  const data = await widget.fetch({ id: widget.id });
  if (data.state !== "ok") throw new Error(`expected ok, got degraded: ${data.reason}`);
  return data.payload as DaemonStatusPayload;
}

async function run(over: Partial<DaemonStatusDeps> = {}): Promise<DaemonStatusPayload> {
  return fetchPayload(createDaemonStatusWidget(OPS_SPEC, makeDeps(over)));
}

describe("describeOpsLoops", () => {
  const started = new Date(DAEMON_STARTED_MS).toISOString();

  test("a loop inside its interval whose last attempt succeeded is neither erroring nor overdue", () => {
    const rows = describeOpsLoops(opsBody([loop()]), started, NOW);
    expect(rows).toHaveLength(1);
    expect(rows?.[0]).toMatchObject({
      name: LIFECYCLE,
      enabled: true,
      mode: "dry-run",
      erroring: false,
      overdue: false,
      overdueByMs: null,
    });
  });

  test("a loop whose last error is later than its last success is erroring", () => {
    const rows = describeOpsLoops(
      opsBody([loop({ lastRunAt: isoAgo(20 * MINUTE), lastErrorAt: isoAgo(5 * MINUTE) })]),
      started,
      NOW
    );
    expect(rows?.[0]?.erroring).toBe(true);
  });

  test("a loop that has failed and never succeeded is erroring", () => {
    const rows = describeOpsLoops(
      opsBody([loop({ lastRunAt: null, lastErrorAt: isoAgo(5 * MINUTE) })]),
      started,
      NOW
    );
    expect(rows?.[0]?.erroring).toBe(true);
  });

  test("a loop that has succeeded since its last error is not erroring", () => {
    const rows = describeOpsLoops(
      opsBody([loop({ lastRunAt: isoAgo(5 * MINUTE), lastErrorAt: isoAgo(20 * MINUTE) })]),
      started,
      NOW
    );
    expect(rows?.[0]?.erroring).toBe(false);
  });

  test("overdue is decided from the loop's own interval", () => {
    const silentFor = 40 * MINUTE;
    const rows = describeOpsLoops(
      opsBody([
        loop({ name: "quarter-hourly", lastStartedAt: isoAgo(silentFor) }),
        loop({ name: "daily", intervalMs: ONE_DAY, lastStartedAt: isoAgo(silentFor) }),
      ]),
      started,
      NOW
    );
    expect(rows?.find((row) => row.name === "quarter-hourly")).toMatchObject({
      overdue: true,
      overdueByMs: silentFor - FIFTEEN_MINUTES - LOOP_OVERDUE_ALLOWANCE_MS,
    });
    expect(rows?.find((row) => row.name === "daily")?.overdue).toBe(false);
  });

  test("a loop one allowance past its interval is not yet overdue, and one millisecond more is", () => {
    const atTheLine = FIFTEEN_MINUTES + LOOP_OVERDUE_ALLOWANCE_MS;
    const before = describeOpsLoops(
      opsBody([loop({ lastStartedAt: isoAgo(atTheLine) })]),
      started,
      NOW
    );
    const after = describeOpsLoops(
      opsBody([loop({ lastStartedAt: isoAgo(atTheLine + 1) })]),
      started,
      NOW
    );
    expect(before?.[0]?.overdue).toBe(false);
    expect(after?.[0]?.overdue).toBe(true);
  });

  test("a disabled loop is never overdue", () => {
    const rows = describeOpsLoops(
      opsBody([loop({ enabled: false, lastStartedAt: isoAgo(3 * ONE_DAY) })]),
      started,
      NOW
    );
    expect(rows?.[0]?.overdue).toBe(false);
  });

  test("a running loop is not overdue", () => {
    const rows = describeOpsLoops(
      opsBody([loop({ isRunning: true, lastStartedAt: isoAgo(40 * MINUTE) })]),
      started,
      NOW
    );
    expect(rows?.[0]?.overdue).toBe(false);
  });

  test("a loop never attempted is due at once, so it is measured from the daemon's start alone", () => {
    const never = loop({ intervalMs: ONE_DAY, lastStartedAt: null, lastRunAt: null });
    const body = opsBody([never]);
    // Ten minutes up: far inside the daily interval, far past the allowance.
    expect(describeOpsLoops(body, isoAgo(10 * MINUTE), NOW)?.[0]).toMatchObject({
      overdue: true,
      overdueByMs: 10 * MINUTE - LOOP_OVERDUE_ALLOWANCE_MS,
    });
    expect(describeOpsLoops(body, isoAgo(MINUTE), NOW)?.[0]?.overdue).toBe(false);
    expect(describeOpsLoops(body, null, NOW)?.[0]?.overdue).toBe(false);
  });

  test("a record with no start is measured from when its last attempt ended", () => {
    const daemonStartedLongAgo = isoAgo(3 * ONE_DAY);
    const ended = (ago: number) =>
      opsBody([loop({ intervalMs: ONE_DAY, lastStartedAt: null, lastRunAt: isoAgo(ago) })]);
    // Finished two hours ago on a daily cadence: not due for another 22 hours,
    // however long the daemon has been up.
    expect(describeOpsLoops(ended(2 * HOUR), daemonStartedLongAgo, NOW)?.[0]?.overdue).toBe(false);
    expect(describeOpsLoops(ended(ONE_DAY + HOUR), daemonStartedLongAgo, NOW)?.[0]).toMatchObject({
      overdue: true,
      overdueByMs: HOUR - LOOP_OVERDUE_ALLOWANCE_MS,
    });
    // An error counts as an ended attempt too.
    const failed = opsBody([
      loop({
        intervalMs: ONE_DAY,
        lastStartedAt: null,
        lastRunAt: null,
        lastErrorAt: isoAgo(2 * HOUR),
      }),
    ]);
    expect(describeOpsLoops(failed, daemonStartedLongAgo, NOW)?.[0]?.overdue).toBe(false);
  });

  describe("when the daemon reports the loop's due time", () => {
    test("a start interrupted by a restart does not hide an overdue loop", () => {
      // The health still shows the start a dead process recorded 20 minutes
      // ago; the scheduler does not count it and reports the loop due since
      // the restart, 10 minutes ago. Read from `lastStartedAt`, this daily
      // loop would look fine for another 23 hours.
      const interrupted = loop({
        intervalMs: ONE_DAY,
        lastStartedAt: isoAgo(20 * MINUTE),
        lastRunAt: null,
        dueAt: isoAgo(10 * MINUTE),
      });
      expect(describeOpsLoops(opsBody([interrupted]), isoAgo(10 * MINUTE), NOW)?.[0]).toMatchObject(
        { overdue: true, overdueByMs: 10 * MINUTE - LOOP_OVERDUE_ALLOWANCE_MS }
      );
    });

    test("the reported time is used in place of the timestamps, in both directions", () => {
      const stale = loop({ lastStartedAt: isoAgo(2 * HOUR), lastRunAt: isoAgo(2 * HOUR) });
      expect(describeOpsLoops(opsBody([stale]), null, NOW)?.[0]?.overdue).toBe(true);
      const future = { ...stale, dueAt: new Date(NOW + MINUTE).toISOString() };
      expect(describeOpsLoops(opsBody([future]), null, NOW)?.[0]?.overdue).toBe(false);
    });

    test("a reported null means the loop is not waiting to start", () => {
      // Another live process is mid-tick: the daemon reports no due time.
      const held = loop({ lastStartedAt: isoAgo(2 * HOUR), lastRunAt: null, dueAt: null });
      expect(describeOpsLoops(opsBody([held]), isoAgo(3 * HOUR), NOW)?.[0]).toMatchObject({
        overdue: false,
        overdueByMs: null,
      });
    });

    test("the allowance still applies", () => {
      const at = (ago: number) => opsBody([loop({ dueAt: isoAgo(ago) })]);
      expect(describeOpsLoops(at(LOOP_OVERDUE_ALLOWANCE_MS), null, NOW)?.[0]?.overdue).toBe(false);
      expect(describeOpsLoops(at(LOOP_OVERDUE_ALLOWANCE_MS + 1), null, NOW)?.[0]?.overdue).toBe(
        true
      );
    });
  });

  test("modes pass through, the older build's execute reads as live, others as null", () => {
    const modes = ["off", "dry-run", "live", "execute", "shadow"];
    const rows = describeOpsLoops(
      opsBody(modes.map((mode) => loop({ name: mode, mode }))),
      started,
      NOW
    );
    expect(rows?.map((row) => [row.name, row.mode])).toEqual([
      ["off", "off"],
      ["dry-run", "dry-run"],
      ["live", "live"],
      ["execute", "live"],
      ["shadow", null],
    ]);
  });

  test("a daemon build that reports no mode yields a null mode", () => {
    const { mode: _mode, ...withoutMode } = loop();
    const rows = describeOpsLoops(opsBody([withoutMode]), started, NOW);
    expect(rows?.[0]?.mode).toBeNull();
  });

  test("entries that are not loop-shaped are skipped, and a body without loops is null", () => {
    const rows = describeOpsLoops(
      opsBody([null, "x", { name: "no-interval" }, loop()]),
      started,
      NOW
    );
    expect(rows?.map((row) => row.name)).toEqual([LIFECYCLE]);
    expect(describeOpsLoops({ service: "minsky-ops" }, started, NOW)).toBeNull();
    expect(describeOpsLoops(null, started, NOW)).toBeNull();
  });
});

describe("the ops daemon widget", () => {
  test("a healthy daemon reports its runtime, its loops and no anomaly", async () => {
    const payload = await run();
    expect(payload.health).toMatchObject({ ok: true, statusCode: 200, downForMs: 0 });
    expect(payload.target).toEqual({
      platform: "local",
      healthUrl: OPS_URL,
      remedy: OPS_TARGET.remedy,
    });
    expect(payload.runtime.runningCommit).toBe(COMMIT);
    expect(payload.runtime.startedAt).toBe(new Date(DAEMON_STARTED_MS).toISOString());
    expect(payload.loops?.map((row) => row.name)).toEqual([LIFECYCLE]);
    expect(Object.values(payload.anomalies)).toEqual(
      Object.values(payload.anomalies).map(() => false)
    );
  });

  test("an erroring loop and an overdue loop each raise their own anomaly", async () => {
    const erroring = await run({
      probeHealth: answering([loop({ lastErrorAt: isoAgo(MINUTE) })]),
    });
    expect(erroring.anomalies.loopErroring).toBe(true);
    expect(erroring.anomalies.loopOverdue).toBe(false);

    const overdue = await run({
      probeHealth: answering([loop({ lastStartedAt: isoAgo(HOUR) })]),
    });
    expect(overdue.anomalies.loopOverdue).toBe(true);
    expect(overdue.anomalies.loopErroring).toBe(false);
  });

  test("a disabled loop's old failure stays on its row and raises no anomaly", async () => {
    // Nothing will run it again, so an anomaly here could never clear.
    const payload = await run({
      probeHealth: answering([
        loop({ enabled: false, lastRunAt: isoAgo(2 * HOUR), lastErrorAt: isoAgo(HOUR) }),
      ]),
    });
    expect(payload.loops?.[0]).toMatchObject({ enabled: false, erroring: true });
    expect(payload.anomalies.loopErroring).toBe(false);
    expect(payload.anomalies.loopOverdue).toBe(false);
  });

  test("an unanswering daemon is down only once it has stayed away past the grace", async () => {
    let now = NOW;
    const widget = createDaemonStatusWidget(
      OPS_SPEC,
      makeDeps({ probeHealth: async () => ({ ok: false, statusCode: null }), now: () => now })
    );

    const first = await fetchPayload(widget);
    expect(first.health).toMatchObject({ ok: false, statusCode: null, downForMs: 0 });
    expect(first.loops).toBeNull();
    expect(first.anomalies.daemonDown).toBe(false);
    expect(first.anomalies.loopOverdue).toBe(false);

    now = NOW + DOWN_ANOMALY_AFTER_MS;
    expect((await fetchPayload(widget)).anomalies.daemonDown).toBe(false);

    now = NOW + DOWN_ANOMALY_AFTER_MS + DAEMON_STATUS_POLL_INTERVAL_MS;
    const later = await fetchPayload(widget);
    expect(later.health.downForMs).toBe(DOWN_ANOMALY_AFTER_MS + DAEMON_STATUS_POLL_INTERVAL_MS);
    expect(later.anomalies.daemonDown).toBe(true);
  });

  test("an answer clears the down clock", async () => {
    let now = NOW;
    let up = false;
    const widget = createDaemonStatusWidget(
      OPS_SPEC,
      makeDeps({
        probeHealth: async () =>
          up
            ? { ok: true, statusCode: 200, body: opsBody([loop()]) }
            : { ok: false, statusCode: null },
        now: () => now,
      })
    );
    await fetchPayload(widget);
    now = NOW + 2 * DOWN_ANOMALY_AFTER_MS;
    expect((await fetchPayload(widget)).anomalies.daemonDown).toBe(true);
    up = true;
    now += DAEMON_STATUS_POLL_INTERVAL_MS;
    const back = await fetchPayload(widget);
    expect(back.health.downForMs).toBe(0);
    expect(back.anomalies.daemonDown).toBe(false);
  });

  test("restarts come from the restart seam, and four crashes in the hour are a restart loop", async () => {
    const calm = await run({
      getRestartData: async () => ({ restartCount24h: 6, restartCount1h: 4, crashCount1h: 0 }),
    });
    expect(calm.restarts).toMatchObject({ count24h: 6, loopBasis: "crashes" });
    expect(calm.anomalies.restartLoop).toBe(false);

    const looping = await run({
      getRestartData: async () => ({ restartCount24h: 6, restartCount1h: 4, crashCount1h: 4 }),
    });
    expect(looping.anomalies.restartLoop).toBe(true);
  });

  test("a restart source that rejects leaves the rest of the card intact", async () => {
    const payload = await run({
      getRestartData: async () => {
        throw new Error("no deploy config");
      },
    });
    expect(payload.restarts).toBeNull();
    expect(payload.health.ok).toBe(true);
    expect(payload.loops).toHaveLength(1);
  });

  test("a target resolver that throws degrades the widget instead of rejecting", async () => {
    const widget = createDaemonStatusWidget(
      OPS_SPEC,
      makeDeps({
        resolveTarget: async () => {
          throw new Error("boom");
        },
      })
    );
    const data = await widget.fetch({ id: widget.id });
    expect(data.state).toBe("degraded");
  });
});

describe("a daemon card without loops", () => {
  test("carries the shared rows and no loop fields", async () => {
    const widget = createDaemonStatusWidget(
      { ...OPS_SPEC, id: "cockpit-daemon-status", withLoops: false },
      makeDeps({
        probeHealth: async () => ({
          ok: true,
          statusCode: 200,
          body: {
            service: "minsky-cockpit",
            commit: COMMIT,
            processStartedAtMs: DAEMON_STARTED_MS,
          },
        }),
      })
    );
    const payload = await fetchPayload(widget);
    expect(payload.runtime.runningCommit).toBe(COMMIT);
    expect("loops" in payload).toBe(false);
    expect("loopErroring" in payload.anomalies).toBe(false);
    expect("loopOverdue" in payload.anomalies).toBe(false);
  });
});
