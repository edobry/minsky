/**
 * The cockpit daemon's check for an ops daemon (mt#5508). The probe is driven
 * through an injected fetch; nothing here opens a socket.
 */
import { describe, expect, test } from "bun:test";
import {
  createOpsDaemonHandover,
  isOpsDaemonHealthBody,
  OPS_DAEMON_HOST_NAME,
  OPS_LOCAL_DAEMON_PORT,
  probeOpsDaemon,
  STAND_DOWN_GRACE_MS,
  type FetchLike,
  type OpsDaemonHealthBody,
} from "./ops-daemon-handover";

const START_MS = Date.parse("2026-12-20T03:00:00.000Z");
const DAEMON_BODY: OpsDaemonHealthBody = {
  service: "minsky-ops",
  status: "ok",
  host: OPS_DAEMON_HOST_NAME,
  commit: "abc1234",
  pid: 777,
  processStartedAtMs: START_MS,
  loops: [],
};

function answering(status: number, body: unknown): { fetch: FetchLike; urls: string[] } {
  const urls: string[] = [];
  return {
    urls,
    fetch: async (url) => {
      urls.push(url);
      return { status, json: async () => body };
    },
  };
}

describe("isOpsDaemonHealthBody", () => {
  test("accepts the ops daemon's body", () => {
    expect(isOpsDaemonHealthBody(DAEMON_BODY)).toBe(true);
  });

  test("rejects the cockpit's own ops body, which has the service and another host", () => {
    expect(isOpsDaemonHealthBody({ ...DAEMON_BODY, host: "minsky-cockpit" })).toBe(false);
  });

  test("rejects another service and non-objects", () => {
    expect(isOpsDaemonHealthBody({ ...DAEMON_BODY, service: "minsky-mcp" })).toBe(false);
    expect(isOpsDaemonHealthBody(null)).toBe(false);
    expect(isOpsDaemonHealthBody("ok")).toBe(false);
  });
});

describe("probeOpsDaemon", () => {
  test("asks the loopback health route on the daemon's port and returns its body", async () => {
    const { fetch, urls } = answering(200, DAEMON_BODY);
    expect(await probeOpsDaemon(OPS_LOCAL_DAEMON_PORT, fetch)).toEqual(DAEMON_BODY);
    expect(urls).toEqual([`http://127.0.0.1:${OPS_LOCAL_DAEMON_PORT}/health`]);
  });

  // The tray probes the same number: `OPS_PORT` in
  // `cockpit-tray/src-tauri/src/supervisor/registry.rs`, pinned by a test
  // there. Change both together.
  test("the port is the one the tray probes", () => {
    expect(OPS_LOCAL_DAEMON_PORT).toBe(48767);
  });

  test("another program answering on the port is not an ops daemon", async () => {
    const { fetch } = answering(200, { service: "something-else" });
    expect(await probeOpsDaemon(OPS_LOCAL_DAEMON_PORT, fetch)).toBeNull();
  });

  test("a non-200 answer is not an ops daemon", async () => {
    const { fetch } = answering(503, DAEMON_BODY);
    expect(await probeOpsDaemon(OPS_LOCAL_DAEMON_PORT, fetch)).toBeNull();
  });

  test("nothing listening, or a body that is not JSON, is not an ops daemon", async () => {
    const refused: FetchLike = async () => {
      throw new Error("ECONNREFUSED");
    };
    expect(await probeOpsDaemon(OPS_LOCAL_DAEMON_PORT, refused)).toBeNull();
    const notJson: FetchLike = async () => ({
      status: 200,
      json: async () => {
        throw new SyntaxError("Unexpected token");
      },
    });
    expect(await probeOpsDaemon(OPS_LOCAL_DAEMON_PORT, notJson)).toBeNull();
  });
});

describe("createOpsDaemonHandover", () => {
  test("stands down while the daemon answers", async () => {
    const handover = createOpsDaemonHandover(
      async () => DAEMON_BODY,
      () => START_MS
    );
    expect(await handover.standDown()).toBe(true);
  });

  test("never having seen a daemon, a failed probe means host the loops", async () => {
    const handover = createOpsDaemonHandover(
      async () => null,
      () => START_MS
    );
    expect(await handover.standDown()).toBe(false);
  });

  test("a daemon that stops answering is still stood down for through the grace period", async () => {
    const clock = { nowMs: START_MS };
    const daemon: { body: OpsDaemonHealthBody | null } = { body: DAEMON_BODY };
    const handover = createOpsDaemonHandover(
      async () => daemon.body,
      () => clock.nowMs
    );
    expect(await handover.standDown()).toBe(true);

    // The daemon is restarting, or one probe timed out.
    daemon.body = null;
    clock.nowMs = START_MS + STAND_DOWN_GRACE_MS;
    expect(await handover.standDown()).toBe(true);

    clock.nowMs = START_MS + STAND_DOWN_GRACE_MS + 1;
    expect(await handover.standDown()).toBe(false);

    // Back again: an answer restarts the grace period.
    daemon.body = DAEMON_BODY;
    expect(await handover.standDown()).toBe(true);
    daemon.body = null;
    clock.nowMs += STAND_DOWN_GRACE_MS;
    expect(await handover.standDown()).toBe(true);
  });

  test("the body is the daemon's answer now, not one remembered from before", async () => {
    const daemon: { body: OpsDaemonHealthBody | null } = { body: DAEMON_BODY };
    const handover = createOpsDaemonHandover(
      async () => daemon.body,
      () => START_MS
    );
    expect(await handover.currentBody()).toEqual(DAEMON_BODY);

    daemon.body = null;
    // Still inside the grace period for standing down, and the body is gone at once.
    expect(await handover.standDown()).toBe(true);
    expect(await handover.currentBody()).toBeNull();
  });

  test("callers that ask at the same moment share one probe and one answer", async () => {
    let probes = 0;
    const answers: ((body: OpsDaemonHealthBody | null) => void)[] = [];
    const handover = createOpsDaemonHandover(
      () => {
        probes++;
        return new Promise((resolve) => answers.push(resolve));
      },
      () => START_MS
    );
    const asked = [handover.standDown(), handover.standDown(), handover.currentBody()];
    expect(probes).toBe(1);
    answers[0]?.(DAEMON_BODY);
    expect(await Promise.all(asked)).toEqual([true, true, DAEMON_BODY]);

    void handover.standDown();
    expect(probes).toBe(2);
  });
});
