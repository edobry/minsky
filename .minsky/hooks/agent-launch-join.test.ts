/**
 * Tests for the launch join store (mt#5792).
 *
 * The payloads below are cut from a real capture (Claude Code 2.1.353, 2026-12-22), one
 * foreground and one background launch, so the field names are production's and not guesses.
 */
/* eslint-disable custom/no-real-fs-in-tests -- exercises the real write/read/prune roundtrip of an on-disk store in an isolated mkdtemp dir; a fake fs would test the fake instead of the one-file-per-worker behaviour. Precedent: ask-conversation-map.test.ts. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LAUNCH_MAX_AGE_MS,
  clearUnjoinedStop,
  launchFromPayload,
  noteUnjoinedStop,
  readStoredLaunch,
  readUnjoinedStop,
  storeLaunch,
  type UnjoinedStop,
} from "./agent-launch-join";
import type { ToolHookInput } from "./types";

const PARENT = "b3473bd6-c93a-4e28-836f-038734ed1697";
const WORKER = "a4736896d381290a6";
const NOW = Date.parse("2026-12-22T18:00:00.000Z");

const BACKGROUND: ToolHookInput = {
  hook_event_name: "PostToolUse",
  session_id: PARENT,
  cwd: "/repo",
  tool_name: "Agent",
  tool_use_id: "toolu_01FkArE6kkAxctUj1bSJGZDo",
  tool_input: { prompt: "Reply with BG.", run_in_background: true },
  tool_response: { isAsync: true, status: "async_launched", agentId: WORKER },
};

const FOREGROUND: ToolHookInput = {
  ...BACKGROUND,
  tool_use_id: "toolu_01Y442oGBavgpfYNYtzzwKhn",
  tool_input: { prompt: "Reply with FG.", run_in_background: false },
  tool_response: { status: "completed", agentId: "af18a672a898565d4", totalDurationMs: 800 },
};

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mt5792-launch-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("launchFromPayload", () => {
  test("reads the join from a background launch, whose worker is still running", () => {
    expect(launchFromPayload(BACKGROUND)).toEqual({
      agentId: WORKER,
      launch: { parentAgentSessionId: PARENT, parentToolUseId: "toolu_01FkArE6kkAxctUj1bSJGZDo" },
      workerFinished: false,
    });
  });

  test("reads the join from a foreground launch, whose worker has already stopped", () => {
    expect(launchFromPayload(FOREGROUND)).toEqual({
      agentId: "af18a672a898565d4",
      launch: { parentAgentSessionId: PARENT, parentToolUseId: "toolu_01Y442oGBavgpfYNYtzzwKhn" },
      workerFinished: true,
    });
  });

  test("returns null when the payload cannot name both sides", () => {
    expect(launchFromPayload({ ...BACKGROUND, tool_response: "refused" })).toBeNull();
    expect(launchFromPayload({ ...BACKGROUND, tool_response: { status: "completed" } })).toBeNull();
    expect(launchFromPayload({ ...BACKGROUND, tool_use_id: undefined })).toBeNull();
    expect(launchFromPayload({ ...BACKGROUND, session_id: "" })).toBeNull();
  });

  test("ignores other tools", () => {
    expect(launchFromPayload({ ...BACKGROUND, tool_name: "Bash" })).toBeNull();
  });
});

describe("the launch store", () => {
  const launch = { parentAgentSessionId: PARENT, parentToolUseId: "toolu_01A" };

  test("returns what was stored for a worker, and null for an unknown one", () => {
    expect(storeLaunch(WORKER, launch, NOW, dir)).toBe(true);
    expect(readStoredLaunch(WORKER, dir)).toEqual(launch);
    expect(readStoredLaunch("affffffffffffffff", dir)).toBeNull();
  });

  test("keeps both launches when two are stored for one response", () => {
    const second = { ...launch, parentToolUseId: "toolu_01B" };
    storeLaunch("a1", launch, NOW, dir);
    storeLaunch("b2", second, NOW, dir);
    expect(readStoredLaunch("a1", dir)).toEqual(launch);
    expect(readStoredLaunch("b2", dir)).toEqual(second);
  });

  test("never lets a worker id address a path outside the store", () => {
    expect(storeLaunch("../escape", launch, NOW, dir)).toBe(false);
    expect(readStoredLaunch("../escape", dir)).toBeNull();
  });

  test("reads a damaged entry as unknown", () => {
    writeFileSync(join(dir, "a1.json"), "{not json");
    writeFileSync(join(dir, "b2.json"), JSON.stringify({ parentAgentSessionId: PARENT }));
    expect(readStoredLaunch("a1", dir)).toBeNull();
    expect(readStoredLaunch("b2", dir)).toBeNull();
  });

  test("drops entries past the retention window when a new one is stored", () => {
    storeLaunch("old", launch, NOW, dir);
    storeLaunch("recent", launch, NOW, dir);
    const secondsAgo = (ms: number) => (NOW - ms) / 1000;
    const old = secondsAgo(LAUNCH_MAX_AGE_MS + 60_000);
    const recent = secondsAgo(LAUNCH_MAX_AGE_MS - 60_000);
    utimesSync(join(dir, "old.json"), old, old);
    utimesSync(join(dir, "recent.json"), recent, recent);

    storeLaunch("new", launch, NOW, dir);

    expect(readdirSync(dir).sort()).toEqual(["new.json", "recent.json"]);
  });

  test("reports a failed write instead of throwing", () => {
    const blocked = join(dir, "file");
    writeFileSync(blocked, "");
    expect(storeLaunch("a1", launch, NOW, join(blocked, "store"))).toBe(false);
  });
});

describe("unjoined stops (mt#6074)", () => {
  let dir: string;
  const note: UnjoinedStop = {
    stoppedAt: "2026-12-22T03:30:28.000Z",
    parentAgentSessionId: PARENT,
    workspace: "63fa09aa-dc7a-446d-91f6-3f927b03798a",
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "agent-unjoined-stops-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("a stop without a launch is kept on record until something closes its row", () => {
    expect(readUnjoinedStop(WORKER, dir)).toBeNull();

    expect(noteUnjoinedStop(WORKER, note, NOW, dir)).toBe(true);
    // Renamed into place: no half-written file is left beside the note.
    expect(readdirSync(dir)).toEqual([`${WORKER}.json`]);
    expect(readUnjoinedStop(WORKER, dir)).toEqual(note);

    clearUnjoinedStop(WORKER, dir);
    expect(readUnjoinedStop(WORKER, dir)).toBeNull();
  });

  test("clearing a stop that was never noted does nothing", () => {
    expect(() => clearUnjoinedStop(WORKER, dir)).not.toThrow();
  });

  test("refuses a worker id that could leave the directory, and never throws", () => {
    expect(noteUnjoinedStop("../escape", note, NOW, dir)).toBe(false);
    expect(readUnjoinedStop("../escape", dir)).toBeNull();
    expect(() => clearUnjoinedStop("../escape", dir)).not.toThrow();
  });

  test("reports a failed write instead of throwing", () => {
    const blocked = join(dir, "file");
    writeFileSync(blocked, "");
    expect(noteUnjoinedStop(WORKER, note, NOW, join(blocked, "store"))).toBe(false);
  });
});
