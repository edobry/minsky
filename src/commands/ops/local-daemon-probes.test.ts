import { expect, test } from "bun:test";
import type { AppContainerInterface } from "@minsky/domain/composition/types";
import { startOpsLocalDaemon, type OpsLocalDaemonOptions } from "./local-daemon";

const IP = "192.0.2.123";
const PORT = 48767;
const LIVE = "/minsky-ops/live";
const READY = "/minsky-ops/ready";
const HOST = "127.0.0.1";
const schedule = [
  { name: "package-lifecycle", mode: "dry-run", intervalMs: 900_000 },
  { name: "table-writes", mode: "live" },
] as const;
const env = {
  OPS_EXCLUSIVE_STATE: "true",
  OPS_PROBE_POD_IP: IP,
  OPS_PROBE_SCHEDULE: JSON.stringify(schedule),
  OPS_DISABLE_STALENESS_EXIT: "1",
  PACKAGE_LIFECYCLE_ENABLED: "true",
  PACKAGE_LIFECYCLE_EXECUTE: "false",
  TABLE_WRITES_ENABLED: "true",
  TABLE_WRITES_EXECUTE: "true",
};
const request = (path: string, method = "GET") =>
  new Request(`http://${IP}:${PORT}${path}`, { method });

type Serve = NonNullable<OpsLocalDaemonOptions["serve"]>;
type Bind = Parameters<Serve>[0];
function fixture(serve: Serve, onSchedule = () => {}) {
  return {
    port: PORT,
    env,
    definitions: schedule.map(({ name }) => {
      const envPrefix = name.replaceAll("-", "_").toUpperCase();
      return {
        name,
        envPrefix,
        executeFlag: `${envPrefix}_EXECUTE`,
        defaultIntervalMs: 900_000,
        tick: async () => {},
      };
    }),
    container: { close: async () => {} } as unknown as AppContainerInterface,
    serve,
    stateStore: { acquireExclusiveOwner: () => true, load: () => ({}), save: () => {} },
    readHead: () => null,
    schedule: () => {
      onSchedule();
      return () => {};
    },
    exit: () => {},
  } satisfies OpsLocalDaemonOptions;
}

test("only private health has details, and both listeners stop with the daemon", async () => {
  const listeners = new Map<string, Bind>();
  const daemon = startOpsLocalDaemon(
    fixture((settings) => {
      listeners.set(settings.hostname, settings);
      return {
        port: settings.port,
        stop() {
          listeners.delete(settings.hostname);
        },
      };
    })
  );
  try {
    const privateServer = listeners.get(HOST);
    const pod = listeners.get(IP);
    if (!pod || !privateServer) throw new Error("missing listener");
    expect(pod.port).toBe(PORT);
    const json = await privateServer.fetch(request("/health")).json();
    expect(json).toMatchObject({ service: "minsky-ops", host: "minsky-ops-daemon" });
    for (const path of ["/health", "/", "/ready", "/minsky-reviewer/live"]) {
      expect(pod.fetch(request(path)).status).toBe(404);
    }
    for (const path of [READY, LIVE]) {
      const response = pod.fetch(request(path));
      expect(response.status).toBe(200);
      expect(await response.text()).toBe("");
      expect(pod.fetch(request(path, "POST")).status).toBe(404);
    }
    daemon.host.stop();
    expect(pod.fetch(request(READY)).status).toBe(503);
    expect(pod.fetch(request(LIVE)).status).toBe(200);
  } finally {
    await daemon.shutdown("test");
  }
  expect(listeners.size).toBe(0);
});

test("a bind failure closes the first listener before any job starts", () => {
  let stopped = 0;
  let bound = 0;
  let scheduled = 0;
  const options = fixture(
    (settings) => {
      if (++bound === 2) throw new Error("port in use");
      return {
        port: settings.port,
        stop() {
          stopped++;
        },
      };
    },
    () => {
      scheduled++;
    }
  );
  expect(() => startOpsLocalDaemon(options)).toThrow("port in use");
  expect(stopped).toBe(1);
  expect(scheduled).toBe(0);
});
