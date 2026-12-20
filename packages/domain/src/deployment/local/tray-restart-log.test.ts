/**
 * Reading a daemon's restart history out of the tray app's log. The lines here
 * are in the format `cockpit-tray/README.md` documents under "Tray log"; the
 * first two are that section's own example, byte for byte.
 */
import { describe, expect, test } from "bun:test";
import type { LocalTargetConfig } from "../config";
import { LocalDeploymentAdapter } from "./adapter";
import {
  createTrayLogReader,
  summarizeTrayRestarts,
  type TrayLogRead,
  type TrayLogReader,
} from "./tray-restart-log";

const README_CRASH =
  '{"ts":"2026-12-19T22:30:54.123Z","tsMs":1797719454123,"level":"warn","target":"supervisor","msg":"mcp daemon exited: class crash, code 1, cause unprompted","event":"daemon.exit","daemon":"mcp","exitClass":"crash","exitCode":1,"cause":"unprompted","operator":false}';
const README_RESPAWN =
  '{"ts":"2026-12-19T22:30:54.130Z","tsMs":1797719454130,"level":"info","target":"supervisor","msg":"mcp daemon spawned: pid 4242, cause respawn","event":"daemon.spawn","daemon":"mcp","pid":4242,"cause":"respawn","operator":false}';

const NOW_MS = 1797719454123 + 10 * 60_000;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

function line(tsMs: number, fields: Record<string, unknown>): string {
  return JSON.stringify({
    ts: new Date(tsMs).toISOString(),
    tsMs,
    level: "info",
    target: "supervisor",
    msg: "worded for a person, and free to change",
    ...fields,
  });
}

function exit(
  minutesAgo: number,
  over: { daemon?: string; exitClass?: string; cause?: string; operator?: boolean } = {}
): string {
  return line(NOW_MS - minutesAgo * MINUTE, {
    event: "daemon.exit",
    daemon: over.daemon ?? "mcp",
    exitClass: over.exitClass ?? "crash",
    exitCode: null,
    cause: over.cause ?? "unprompted",
    operator: over.operator ?? false,
  });
}

function trayStart(minutesAgo: number): string {
  return line(NOW_MS - minutesAgo * MINUTE, {
    event: "tray.start",
    pid: 100,
    version: "0.1.2",
    schema: 1,
  });
}

describe("summarizeTrayRestarts", () => {
  test("the documented crash-and-respawn pair is one restart and one crash", () => {
    const result = summarizeTrayRestarts(`${README_CRASH}\n${README_RESPAWN}\n`, "mcp", 1, NOW_MS);

    expect(result.count).toBe(1);
    expect(result.crashCount).toBe(1);
    expect(result.unknownReason).toBeUndefined();
    expect(result.lastExit).toEqual({
      exitClass: "crash",
      cause: "unprompted",
      operator: false,
      at: "2026-12-19T22:30:54.123Z",
    });
  });

  test("counts only records inside the window", () => {
    const text = [trayStart(30 * 60), exit(25 * 60), exit(90), exit(50), exit(5)].join("\n");

    expect(summarizeTrayRestarts(text, "mcp", 1, NOW_MS).count).toBe(2);
    expect(summarizeTrayRestarts(text, "mcp", 24, NOW_MS).count).toBe(3);
    expect(summarizeTrayRestarts(text, "mcp", 48, NOW_MS).count).toBe(4);
  });

  test("counts only its own daemon", () => {
    const text = [
      trayStart(120),
      exit(40, { daemon: "reviewer" }),
      exit(30, { daemon: "cockpit" }),
      exit(20),
    ].join("\n");

    expect(summarizeTrayRestarts(text, "mcp", 1, NOW_MS).count).toBe(1);
    expect(summarizeTrayRestarts(text, "reviewer", 1, NOW_MS).count).toBe(1);
  });

  test("a menu Restart and a clean exit onto new code are restarts and not crashes", () => {
    const text = [
      trayStart(120),
      exit(40, { exitClass: "stopped", cause: "operator-restart", operator: true }),
      exit(30, { exitClass: "clean-stop", cause: "unprompted" }),
      exit(20, { exitClass: "stopped", cause: "source-change" }),
      exit(10, { exitClass: "ceiling-kill", cause: "unprompted" }),
    ].join("\n");
    const result = summarizeTrayRestarts(text, "mcp", 1, NOW_MS);

    expect(result.count).toBe(4);
    expect(result.crashCount).toBe(0);
  });

  test("a stale daemon replaced under a menu Start carries the operator flag on a non-operator cause", () => {
    const text = [
      trayStart(120),
      exit(10, { exitClass: "crash", cause: "stale-adoption", operator: true }),
    ].join("\n");

    expect(summarizeTrayRestarts(text, "mcp", 1, NOW_MS).crashCount).toBe(0);
  });

  test("the tray quitting, a menu Stop and a spawn that found the service running are not restarts", () => {
    const text = [
      trayStart(120),
      exit(40, { exitClass: "stopped", cause: "shutdown" }),
      exit(30, { exitClass: "stopped", cause: "operator-stop", operator: true }),
      exit(20, { exitClass: "adopted-incumbent" }),
      exit(10, { exitClass: "conflict" }),
    ].join("\n");
    const result = summarizeTrayRestarts(text, "mcp", 1, NOW_MS);

    expect(result.count).toBe(0);
    expect(result.crashCount).toBe(0);
  });

  test("an adopted daemon that came back as a new process is a restart of unknown cause", () => {
    const text = [
      trayStart(120),
      line(NOW_MS - 15 * MINUTE, {
        event: "daemon.external-restart",
        daemon: "mcp",
        previousStartedAtMs: 1,
        startedAtMs: 2,
      }),
    ].join("\n");
    const result = summarizeTrayRestarts(text, "mcp", 1, NOW_MS);

    expect(result.count).toBe(1);
    expect(result.crashCount).toBe(0);
  });

  test("the last exit is reported even when it is older than the window", () => {
    const text = [trayStart(30 * 60), exit(26 * 60), exit(25 * 60, { exitClass: "clean-stop" })];
    const result = summarizeTrayRestarts(text.join("\n"), "mcp", 24, NOW_MS);

    expect(result.count).toBe(0);
    expect(result.lastExit?.exitClass).toBe("clean-stop");
  });

  test("a malformed line among valid ones is skipped", () => {
    const text = [
      trayStart(120),
      exit(40),
      '{"ts":"2026-12-19T22:00:00.000Z","tsMs":17977',
      "not json at all",
      '{"event":"daemon.exit","daemon":"mcp","exitClass":"crash"}',
      exit(20),
    ].join("\n");

    expect(summarizeTrayRestarts(text, "mcp", 1, NOW_MS).count).toBe(2);
  });

  test("a plain diagnostic line mentioning a daemon is not a lifecycle record", () => {
    const text = [
      trayStart(120),
      line(NOW_MS - 5 * MINUTE, { msg: "mcp daemon exited: class crash, code 1" }),
    ].join("\n");

    expect(summarizeTrayRestarts(text, "mcp", 1, NOW_MS).count).toBe(0);
  });

  test("since is the log's first line when the log begins inside the window", () => {
    const text = [trayStart(180), exit(20)].join("\n");
    const result = summarizeTrayRestarts(text, "mcp", 24, NOW_MS);

    expect(result.since).toBe(new Date(NOW_MS - 180 * MINUTE).toISOString());
    expect(summarizeTrayRestarts(text, "mcp", 1, NOW_MS).since).toBe(
      new Date(NOW_MS - HOUR).toISOString()
    );
  });

  test("a log with no line in the documented format is unknown, not zero", () => {
    const result = summarizeTrayRestarts("[warn] supervisor: old plain text\n", "mcp", 24, NOW_MS);

    expect(result.count).toBeNull();
    expect(result.crashCount).toBeNull();
    expect(result.unknownReason).toContain("documented format");
  });

  test("an empty log is unknown, not zero", () => {
    const result = summarizeTrayRestarts("\n", "mcp", 24, NOW_MS);

    expect(result.count).toBeNull();
    expect(result.unknownReason).toContain("empty");
  });
});

describe("createTrayLogReader", () => {
  const missing = () => Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" });

  test("reads the rotated file before the current one", async () => {
    const asked: string[] = [];
    const read = createTrayLogReader("/logs", async (path) => {
      asked.push(path);
      return path.endsWith(".1") ? "old" : "new";
    });

    expect(await read()).toEqual({ state: "read", text: "old\nnew" });
    expect(asked).toEqual(["/logs/tray.log.1", "/logs/tray.log"]);
  });

  test("a log that has never rotated is read on its own", async () => {
    const read = createTrayLogReader("/logs", async (path) => {
      if (path.endsWith(".1")) throw missing();
      return "new";
    });

    expect(await read()).toEqual({ state: "read", text: "new" });
  });

  test("neither file existing is absent", async () => {
    const read = createTrayLogReader("/logs", async () => {
      throw missing();
    });

    expect(await read()).toEqual({ state: "absent" });
  });

  test("a file that exists and cannot be read is unreadable, with the cause", async () => {
    const read = createTrayLogReader("/logs", async (path) => {
      if (path.endsWith(".1")) throw missing();
      throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    });
    const result = await read();

    expect(result.state).toBe("unreadable");
    if (result.state !== "unreadable") throw new Error("expected unreadable");
    expect(result.reason).toContain("/logs/tray.log");
    expect(result.reason).toContain("permission denied");
  });
});

describe("LocalDeploymentAdapter.getRestartCount", () => {
  const CONFIG: LocalTargetConfig = {
    platform: "local",
    healthUrl: "http://127.0.0.1:48765/health",
    local: {
      startCommand: "minsky mcp restart --execute",
      workingDirectory: ".",
      port: 48765,
      publicUrl: "http://127.0.0.1:48765",
      trayDaemon: "mcp",
    },
  };
  const neverFetched = async () => {
    throw new Error("the restart count does not probe the health endpoint");
  };

  function adapter(read: TrayLogReader, config: LocalTargetConfig = CONFIG) {
    return new LocalDeploymentAdapter(
      config,
      neverFetched,
      () => new Date(NOW_MS),
      undefined,
      undefined,
      read
    );
  }
  const reads = (result: TrayLogRead): TrayLogReader => {
    return async () => result;
  };

  test("counts its own daemon's restarts inside the window from the log", async () => {
    const text = [
      trayStart(30 * 60),
      exit(90),
      exit(30),
      exit(20, { daemon: "reviewer" }),
      exit(10, { exitClass: "stopped", cause: "operator-restart", operator: true }),
    ].join("\n");
    const subject = adapter(reads({ state: "read", text }));

    const lastHour = await subject.getRestartCount(1);
    expect(lastHour.count).toBe(2);
    expect(lastHour.crashCount).toBe(1);
    expect(lastHour.windowHours).toBe(1);

    const lastDay = await subject.getRestartCount();
    expect(lastDay.count).toBe(3);
    expect(lastDay.windowHours).toBe(24);
  });

  test("a missing log is unknown, not zero restarts", async () => {
    const result = await adapter(reads({ state: "absent" })).getRestartCount(24);

    expect(result.count).toBeNull();
    expect(result.crashCount).toBeNull();
    expect(result.lastExit).toBeNull();
    expect(result.unknownReason).toContain("no log");
  });

  test("an unreadable log is unknown, with the cause", async () => {
    const result = await adapter(
      reads({ state: "unreadable", reason: "could not read /logs/tray.log: EACCES" })
    ).getRestartCount(24);

    expect(result.count).toBeNull();
    expect(result.unknownReason).toContain("EACCES");
  });

  test("a reader that rejects is unknown, not a thrown error", async () => {
    const result = await adapter(async () => {
      throw new Error("disk gone");
    }).getRestartCount(24);

    expect(result.count).toBeNull();
    expect(result.unknownReason).toBe("disk gone");
  });

  test("a service that names no tray daemon is unknown, and the log is not read", async () => {
    let read = false;
    const { trayDaemon: _omitted, ...local } = CONFIG.local;
    const result = await adapter(
      async () => {
        read = true;
        return { state: "absent" };
      },
      { ...CONFIG, local }
    ).getRestartCount(24);

    expect(result.count).toBeNull();
    expect(result.unknownReason).toContain("trayDaemon");
    expect(read).toBe(false);
  });
});
