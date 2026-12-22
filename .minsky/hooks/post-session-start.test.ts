/* eslint-disable custom/no-real-fs-in-tests -- AT1 runs the real hook as a subprocess and asserts on the /tmp label path it would write; the test uses a fresh random session id and removes the file */
import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { selectSessionLabel, sessionLabelPath } from "./auto-session-title";
import {
  labelSkipReason,
  parseTaskTitleLookup,
  sessionLabelLine,
  toolUseInSubagentTranscript,
} from "./post-session-start";

const usedIds: string[] = [];

afterEach(() => {
  for (const id of usedIds.splice(0)) rmSync(sessionLabelPath(id), { force: true });
});

const tmpDirs: string[] = [];
afterEach(() => {
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A parent transcript path plus a subagent transcript containing `toolUseId`. */
function transcriptFixture(toolUseId: string): { parent: string; subagentFile: string } {
  const dir = mkdtempSync(join(tmpdir(), "mt5289-transcripts-"));
  tmpDirs.push(dir);
  const parent = join(dir, "conv.jsonl");
  writeFileSync(parent, "");
  mkdirSync(join(dir, "conv", "subagents"), { recursive: true });
  const subagentFile = join(dir, "conv", "subagents", "agent-abc.jsonl");
  writeFileSync(
    subagentFile,
    `${JSON.stringify({ message: { content: [{ type: "tool_use", id: toolUseId }] } })}\n`
  );
  // The hook compares the child transcript's mtime to the test clock.
  const recent = new Date();
  utimesSync(subagentFile, recent, recent);
  return { parent, subagentFile };
}

describe("labelSkipReason", () => {
  const noEnv = {};

  test("a payload carrying agent_id is skipped", () => {
    expect(labelSkipReason({ agent_id: "agent-abc" }, noEnv)).toContain("agent-abc");
  });

  test("CLAUDE_AGENT_ID in the environment is skipped even with no payload agent_id", () => {
    expect(labelSkipReason({}, { CLAUDE_AGENT_ID: "agent-env" })).toContain("agent-env");
  });

  test("a subagent transcript_path is skipped", () => {
    expect(
      labelSkipReason({ transcript_path: "/p/conv/subagents/agent-x.jsonl" }, noEnv)
    ).toContain("subagent transcript");
  });

  test("a tool_use_id found in a recent subagent transcript is skipped, with no agent_id anywhere", () => {
    const { parent } = transcriptFixture("toolu_sub_1");
    expect(
      labelSkipReason({ transcript_path: parent, tool_use_id: "toolu_sub_1" }, noEnv)
    ).toContain("toolu_sub_1");
  });

  test("the conversation's own call (tool_use_id in no subagent transcript) is not skipped", () => {
    const { parent } = transcriptFixture("toolu_sub_1");
    expect(
      labelSkipReason({ transcript_path: parent, tool_use_id: "toolu_own_9" }, noEnv)
    ).toBeNull();
    expect(labelSkipReason({}, noEnv)).toBeNull();
  });
});

describe("toolUseInSubagentTranscript", () => {
  test("a subagent transcript older than the recency window is not evidence", () => {
    const { parent, subagentFile } = transcriptFixture("toolu_old");
    const now = Date.now();
    const old = new Date(now - 60 * 60 * 1000);
    utimesSync(subagentFile, old, old);
    expect(toolUseInSubagentTranscript(parent, "toolu_old", now)).toBe(false);
  });

  test("no subagents directory answers false", () => {
    expect(toolUseInSubagentTranscript("/nonexistent/conv.jsonl", "toolu_x")).toBe(false);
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

describe("parseTaskTitleLookup (mt#5347)", () => {
  test("a non-zero exit is a failure carrying the exit code and the first stderr line", () => {
    expect(parseTaskTitleLookup(1, "", "Task mt#9 not found\nmore")).toEqual({
      ok: false,
      reason: "exit 1: Task mt#9 not found",
    });
  });

  test("empty, unparseable or title-less output is a failure", () => {
    expect(parseTaskTitleLookup(0, "  ", "")).toEqual({ ok: false, reason: "empty output" });
    expect(parseTaskTitleLookup(0, "not json", "")).toEqual({
      ok: false,
      reason: "unparseable output",
    });
    expect(parseTaskTitleLookup(0, JSON.stringify({ task: { title: "" } }), "")).toEqual({
      ok: false,
      reason: "no title in output",
    });
  });

  test("a parsed title is returned", () => {
    expect(parseTaskTitleLookup(0, JSON.stringify({ task: { title: "Real title" } }), "")).toEqual({
      ok: true,
      title: "Real title",
    });
  });
});

describe("post-session-start CLI — failed title lookup (mt#5347)", () => {
  test("AT1: a failing minsky lookup writes no label and its exit code and stderr reach the diagnostic", async () => {
    const sid = `mt5347-test-${randomUUID()}`;
    usedIds.push(sid);
    const stubDir = mkdtempSync(join(tmpdir(), "mt5347-stub-"));
    tmpDirs.push(stubDir);
    const stub = join(stubDir, "minsky");
    writeFileSync(stub, "#!/bin/sh\necho 'stub lookup failure' >&2\nexit 3\n");
    chmodSync(stub, 0o755);

    const proc = Bun.spawn(["bun", join(import.meta.dir, "post-session-start.ts")], {
      stdin: new Blob([
        JSON.stringify({
          session_id: sid,
          hook_event_name: "PostToolUse",
          tool_name: "mcp__minsky__session_start",
          tool_input: { task: "mt#5347" },
        }),
      ]),
      env: { ...process.env, CLAUDE_AGENT_ID: "", PATH: `${stubDir}:${process.env.PATH ?? ""}` },
      stdout: "pipe",
      stderr: "pipe",
    });
    const exitCode = await proc.exited;
    const stderr = await new Response(proc.stderr).text();

    expect(exitCode).toBe(0);
    expect(stderr).toContain("title lookup for mt#5347 failed (exit 3: stub lookup failure)");
    expect(existsSync(sessionLabelPath(sid))).toBe(false);
  }, 30000);
});
