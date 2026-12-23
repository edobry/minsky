import { describe, expect, test } from "bun:test";
import { prBackgroundWait } from "./pr-background-wait";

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
