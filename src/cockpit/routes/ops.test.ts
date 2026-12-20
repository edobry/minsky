/**
 * `GET /api/ops/health` (mt#5490): the body a probe of minsky-ops reads.
 */
import { describe, expect, test } from "bun:test";
import type express from "express";
import { startOpsLoopHost, type OpsLoopHealth } from "../ops-loop-host";
import { buildOpsHealthBody, mountOpsRoutes, type OpsHealthBody } from "./ops";

const NOW_MS = Date.parse("2026-12-19T12:00:00.000Z");

const lifecycle: OpsLoopHealth = {
  name: "package-lifecycle",
  enabled: true,
  scheduled: true,
  isRunning: false,
  intervalMs: 900_000,
  lastStartedAt: "2026-12-19T11:49:59.000Z",
  lastRunAt: "2026-12-19T11:50:00.000Z",
  lastErrorAt: null,
  errorCount: 0,
};

/** Mount the route on a stand-in app and call its handler once. */
function callRoute(forwardedBody?: (nowMs: number) => Record<string, unknown> | null): {
  status: number;
  body: OpsHealthBody;
} {
  let handler: ((req: unknown, res: unknown) => void) | undefined;
  const app = {
    get: (path: string, fn: (req: unknown, res: unknown) => void) => {
      if (path === "/api/ops/health") handler = fn;
    },
  } as unknown as express.Express;
  if (forwardedBody) mountOpsRoutes(app, forwardedBody);
  else mountOpsRoutes(app);
  if (!handler) throw new Error("GET /api/ops/health was not mounted");

  const captured: { status: number; body: OpsHealthBody | null } = { status: 200, body: null };
  const res = {
    status(code: number) {
      captured.status = code;
      return res;
    },
    json(body: OpsHealthBody) {
      captured.body = body;
    },
  };
  handler({}, res);
  if (!captured.body) throw new Error("the handler sent no body");
  return { status: captured.status, body: captured.body };
}

describe("buildOpsHealthBody", () => {
  test("carries the ops identity, the hosting process's identity, and every loop", () => {
    const body = buildOpsHealthBody([lifecycle], NOW_MS);
    expect(body.service).toBe("minsky-ops");
    expect(body.status).toBe("ok");
    expect(body.host).toBe("minsky-cockpit");
    expect(body.timestamp).toBe("2026-12-19T12:00:00.000Z");
    expect(body.pid).toBe(process.pid);
    expect(body.processStartedAtMs).toBeGreaterThan(0);
    expect(body.loops).toEqual([lifecycle]);
  });

  test("with no host running, the status says so and no loop is listed", () => {
    const body = buildOpsHealthBody(null, NOW_MS);
    expect(body.status).toBe("not-started");
    expect(body.loops).toEqual([]);
  });
});

describe("GET /api/ops/health", () => {
  test("503 while this process hosts no loops", () => {
    const { status, body } = callRoute();
    expect(status).toBe(503);
    expect(body.status).toBe("not-started");
  });

  test("200 with the running host's loops", () => {
    const stop = startOpsLoopHost({
      definitions: [
        {
          name: lifecycle.name,
          envPrefix: "PACKAGE_LIFECYCLE",
          defaultIntervalMs: lifecycle.intervalMs,
          tick: async () => {},
        },
      ],
      buildContainer: async () => {
        throw new Error("no tick runs in this test");
      },
      schedule: () => () => {},
      env: {},
      stateStore: { load: () => ({}), save: () => {} },
    });
    try {
      const { status, body } = callRoute();
      expect(status).toBe(200);
      expect(body.service).toBe("minsky-ops");
      expect(body.loops.map((loop) => [loop.name, loop.enabled, loop.scheduled])).toEqual([
        ["package-lifecycle", true, true],
      ]);
    } finally {
      stop();
    }
  });

  test("while an ops daemon answers, its body is served as it is", () => {
    const daemonBody = {
      service: "minsky-ops",
      status: "ok",
      host: "minsky-ops-daemon",
      commit: "abc1234",
      pid: 777,
      processStartedAtMs: NOW_MS,
      loops: [lifecycle],
    };
    const { status, body } = callRoute(() => daemonBody);
    expect(status).toBe(200);
    expect(body as unknown).toEqual(daemonBody);
  });
});
