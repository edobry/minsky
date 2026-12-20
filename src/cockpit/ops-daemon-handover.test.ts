/**
 * The cockpit daemon's check for an ops daemon (mt#5508). The probe is driven
 * through an injected fetch; nothing here opens a socket.
 */
import { describe, expect, test } from "bun:test";
import {
  createOpsDaemonHandover,
  FORWARDED_BODY_MAX_AGE_MS,
  isOpsDaemonHealthBody,
  OPS_DAEMON_HOST_NAME,
  OPS_LOCAL_DAEMON_PORT,
  probeOpsDaemon,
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
    expect(urls).toEqual(["http://127.0.0.1:48766/health"]);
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
  test("stands down while the daemon answers and serves its body", async () => {
    const clock = { nowMs: START_MS };
    const handover = createOpsDaemonHandover(
      async () => DAEMON_BODY,
      () => clock.nowMs
    );
    expect(handover.forwardedBody(clock.nowMs)).toBeNull();
    expect(await handover.standDown()).toBe(true);
    expect(handover.forwardedBody(clock.nowMs)).toEqual(DAEMON_BODY);
  });

  test("a failed probe resumes hosting and drops the body at once", async () => {
    const clock = { nowMs: START_MS };
    const answers: (OpsDaemonHealthBody | null)[] = [DAEMON_BODY, null];
    const handover = createOpsDaemonHandover(
      async () => answers.shift() ?? null,
      () => clock.nowMs
    );
    expect(await handover.standDown()).toBe(true);
    expect(await handover.standDown()).toBe(false);
    expect(handover.forwardedBody(clock.nowMs)).toBeNull();
  });

  test("a body older than the bound is not served", async () => {
    const clock = { nowMs: START_MS };
    const handover = createOpsDaemonHandover(
      async () => DAEMON_BODY,
      () => clock.nowMs
    );
    await handover.standDown();
    expect(handover.forwardedBody(START_MS + FORWARDED_BODY_MAX_AGE_MS)).toEqual(DAEMON_BODY);
    expect(handover.forwardedBody(START_MS + FORWARDED_BODY_MAX_AGE_MS + 1)).toBeNull();
  });
});
