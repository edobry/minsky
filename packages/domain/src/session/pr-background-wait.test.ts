import { describe, expect, test } from "bun:test";
import { backgroundWaitAfterPush, prBackgroundWait } from "./pr-background-wait";

const CHAT = "com.anthropic.claude-code:conv:00000000-0000-0000-0000-000000000000";

describe("prBackgroundWait", () => {
  test("gives a Claude Code caller the drive command with real time limits", () => {
    const wait = prBackgroundWait({ task: "mt#1", sessionId: "s-1", callerActorId: CHAT });
    expect(wait?.waitCommand).toBe(
      "minsky session pr drive --task 'mt#1' --review-timeout-seconds 1800 --checks-timeout-seconds 1800"
    );
    expect(wait?.waitNext).toContain("run_in_background:true");
  });

  test("names the session when there is no task", () => {
    const wait = prBackgroundWait({ sessionId: "s-1", callerActorId: CHAT });
    expect(wait?.waitCommand).toContain("--session-id 's-1'");
  });

  test("gives Grok Build and Cursor callers the Shell waitCommand to avoid the MCP lock (mt#7283)", () => {
    for (const actor of ["com.cursor.cursor:proc:3e1fa3cc", "com.spacex.grok:conv:abc-123"]) {
      const wait = prBackgroundWait({ task: "mt#7283", sessionId: "s-1", callerActorId: actor });
      expect(wait?.waitCommand).toBe(
        "minsky session pr drive --task 'mt#7283' --review-timeout-seconds 1800 --checks-timeout-seconds 1800"
      );
      expect(wait?.waitNext).toContain("Shell");
      expect(wait?.waitNext).not.toContain("run_in_background:true");
    }
  });

  test("gives nothing to another client, or with nothing to name", () => {
    expect(
      prBackgroundWait({ task: "mt#1", callerActorId: "com.openai.codex:conv:x" })
    ).toBeUndefined();
    expect(prBackgroundWait({ task: "mt#1" })).toBeUndefined();
    expect(prBackgroundWait({ callerActorId: CHAT })).toBeUndefined();
  });

  test("gives nothing when a value could break out of its quotes", () => {
    expect(prBackgroundWait({ task: "mt#1'; ls", callerActorId: CHAT })).toBeUndefined();
  });
});

describe("backgroundWaitAfterPush", () => {
  const open = async () => ({ taskId: "mt#1", pullRequest: { state: "open" } });
  const base = { pushed: true, sessionId: "s-1", callerActorId: CHAT, getSession: open };

  test("hands out the command after a push to a branch with an open pull request", async () => {
    expect((await backgroundWaitAfterPush(base))?.waitCommand).toContain("--task 'mt#1'");
  });

  test("gives nothing without a push, an open pull request or a readable record", async () => {
    expect(await backgroundWaitAfterPush({ ...base, pushed: false })).toBeUndefined();
    const none = async () => ({ taskId: "mt#1" });
    expect(await backgroundWaitAfterPush({ ...base, getSession: none })).toBeUndefined();
    const broken = async () => {
      throw new Error("unreadable");
    };
    expect(await backgroundWaitAfterPush({ ...base, getSession: broken })).toBeUndefined();
  });
});

describe("waitNext", () => {
  const next = prBackgroundWait({ task: "mt#1", callerActorId: CHAT })?.waitNext ?? "";

  test("keeps ending the turn to a supervising chat, with one wait only", () => {
    expect(next).toContain("never two");
    expect(next).toContain("Only if you supervise other work");
    expect(next).toContain("in the turn and does not end it");
  });

  test("bounds the restart and says where to go after it", () => {
    expect(next).toContain("start it once more");
    expect(next).toContain("reviewer-silence steps");
    expect(next).not.toContain("start it again");
  });
});
