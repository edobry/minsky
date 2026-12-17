/* eslint-disable custom/no-real-fs-in-tests -- AT1 runs the real hook as a subprocess and asserts on the /tmp label path it would write; the test uses a fresh random session id and removes the file */
import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";

import { selectSessionLabel, sessionLabelPath } from "./auto-session-title";
import { labelSkipReason, sessionLabelLine } from "./post-session-start";

const usedIds: string[] = [];

afterEach(() => {
  for (const id of usedIds.splice(0)) rmSync(sessionLabelPath(id), { force: true });
});

describe("labelSkipReason", () => {
  test("a subagent payload (agent_id present) is skipped", () => {
    expect(labelSkipReason({ agent_id: "agent-abc" })).toContain("agent-abc");
  });

  test("a main-conversation payload is not skipped", () => {
    expect(labelSkipReason({})).toBeNull();
  });
});

describe("sessionLabelLine", () => {
  test("appended lines are read back by auto-session-title", () => {
    expect(selectSessionLabel(sessionLabelLine("mt#1", "One"))).toEqual({
      taskId: "mt#1",
      title: "One",
    });
    expect(
      selectSessionLabel(sessionLabelLine("mt#1", "One") + sessionLabelLine("mt#2", "Two"))
    ).toBeNull();
  });
});

describe("post-session-start CLI", () => {
  test("AT1: a payload carrying agent_id writes no label file", async () => {
    const sid = `mt5289-test-${randomUUID()}`;
    usedIds.push(sid);
    const proc = Bun.spawn(["bun", join(import.meta.dir, "post-session-start.ts")], {
      stdin: new Blob([
        JSON.stringify({
          session_id: sid,
          agent_id: "agent-subagent-1",
          hook_event_name: "PostToolUse",
          tool_name: "mcp__minsky__session_start",
          tool_input: { task: "mt#5289" },
        }),
      ]),
      stdout: "pipe",
      stderr: "pipe",
    });
    const exitCode = await proc.exited;
    const stderr = await new Response(proc.stderr).text();

    expect(exitCode).toBe(0);
    expect(stderr).toContain("skipped: subagent session_start");
    expect(existsSync(sessionLabelPath(sid))).toBe(false);
  });
});
