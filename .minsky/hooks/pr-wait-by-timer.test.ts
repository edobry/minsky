import { describe, expect, test } from "bun:test";
import type { ToolHookInput } from "./types";
import type { TranscriptLine } from "./transcript";
import { longestSleep, run } from "./pr-wait-by-timer";

const BACKGROUND_FLAG = "run_in_background";
const DRIVE = "mcp__minsky__session_pr_drive";
const PARENT = "/made-up/conversation.jsonl";
const WORKER = "/made-up/conversation/subagents/agent-a1.jsonl";

let clock = 0;
function stamp(): string {
  clock += 1;
  return new Date(Date.UTC(2030, 0, 1, 0, 0, clock)).toISOString();
}

function prompt(text = "carry on"): TranscriptLine {
  const timestamp = stamp();
  return {
    type: "user",
    uuid: `prompt-${timestamp}`,
    timestamp,
    message: { role: "user", content: text },
  } as TranscriptLine;
}

function call(
  name: string,
  input: Record<string, unknown> = {},
  result: Record<string, unknown> = { success: true }
): TranscriptLine[] {
  const id = `use-${clock}`;
  return [
    {
      type: "assistant",
      timestamp: stamp(),
      message: { role: "assistant", content: [{ type: "tool_use", id, name, input }] },
    } as TranscriptLine,
    {
      type: "user",
      timestamp: stamp(),
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: id, content: JSON.stringify(result) }],
      },
    } as TranscriptLine,
  ];
}

const commit = (result: Record<string, unknown>) =>
  call("mcp__minsky__session_commit", { message: "made-up" }, result);
const push = () => commit({ success: true, pushed: true });
const merge = (ok: boolean) => call("mcp__minsky__session_pr_merge", {}, { success: ok });

function bash(command: string, extra: Partial<ToolHookInput> = {}): ToolHookInput {
  return {
    session_id: "conv-1",
    cwd: "/made-up",
    transcript_path: PARENT,
    hook_event_name: "PostToolUse",
    tool_name: "Bash",
    tool_input: { command },
    ...extra,
  } as ToolHookInput;
}

function wait(
  tool: string,
  toolInput: Record<string, unknown>,
  toolResult: Record<string, unknown>
): ToolHookInput {
  return {
    ...bash(""),
    tool_name: tool,
    tool_input: toolInput,
    tool_result: toolResult,
  } as ToolHookInput;
}

function harness(parent: TranscriptLine[], worker: TranscriptLine[] = []) {
  const records: Array<Record<string, unknown>> = [];
  return {
    records,
    go: (input: ToolHookInput, env: Record<string, string | undefined> = {}) =>
      run(input, {
        env,
        parseTranscriptFn: (path) => (path === PARENT ? parent : path === WORKER ? worker : []),
        candidatesFn: () => (worker.length > 0 ? [PARENT, WORKER] : [PARENT]),
        readLogFn: () => records.map((r) => JSON.stringify(r)).join("\n"),
        writeRecordFn: (row) => records.push(row),
      }),
  };
}

describe("longestSleep", () => {
  test.each([
    ["sleep 420", 420],
    ["sleep 7m", 420],
    ["sleep 420 && echo done", 420],
    ["echo start; sleep 90", 90],
    ["until false; do sleep 70; done", 70],
    ["sleep 5\nsleep 65", 65],
  ])("%s", (command, seconds) => {
    expect(longestSleep(command)?.seconds).toBe(seconds);
  });

  test.each([["echo 'sleep 420'"], ["grep sleep notes.txt"], ["ls"]])("%s is no sleep", (c) => {
    expect(longestSleep(c)).toBeUndefined();
  });
});

describe("a long sleep around a pull request step", () => {
  test("AT1: after a worker's push, one record and one advisory naming the wait tool", () => {
    const parent = [prompt(), ...call("Agent"), prompt("the worker is done")];
    const h = harness(parent, push());

    const first = h.go(bash("sleep 420"));
    const second = h.go(bash("sleep 420"));

    expect(first).toContain("session_pr_drive");
    expect(first).toContain(BACKGROUND_FLAG);
    expect(second).toBeNull();
    expect(h.records).toHaveLength(1);
    expect(h.records[0]).toMatchObject({ kind: "long-sleep", seconds: 420 });
  });

  test("a push in the previous turn counts", () => {
    const h = harness([prompt(), ...push(), prompt()]);
    expect(h.go(bash("sleep 60"))).not.toBeNull();
  });

  test("a refused merge counts", () => {
    const h = harness([prompt(), ...merge(false)]);
    expect(h.go(bash("sleep 120"))).not.toBeNull();
  });
});

describe("a commit counts only when it pushed", () => {
  test.each([
    ["refused", { error: "hook blocked the commit" }],
    ["committed but not pushed", { success: false, pushed: false, pushError: "rejected" }],
  ])("%s", (_name, result) => {
    const h = harness([prompt(), ...commit(result)]);
    expect(h.go(bash("sleep 420"))).toBeNull();
  });

  test("a push that could not be confirmed counts", () => {
    const h = harness([prompt(), ...commit({ pushed: false, pushUnconfirmed: true })]);
    expect(h.go(bash("sleep 420"))).not.toBeNull();
  });
});

describe("what the advisory says", () => {
  const afterPush = () => harness([prompt(), ...push()]);

  test("quotes the sleep as written", () => {
    expect(afterPush().go(bash("sleep 2m && echo done"))).toContain("`sleep 2m`");
  });

  test("names a wait for a review, for checks and for a deploy", () => {
    const told = afterPush().go(bash("sleep 420"));
    expect(told).toContain("session_pr_wait-for-review");
    expect(told).toContain("`session_pr_checks` and `wait: true`");
    expect(told).toContain("deployment_wait-for-latest");
    expect(told).toContain("Use one wait, not two. Do not end the turn, unless you supervise");
  });

  test("gives a tiny timeout its own legitimate case", () => {
    const told = harness([prompt()]).go(
      wait(DRIVE, { reviewTimeoutSeconds: 5 }, { success: true, state: "REVIEW_TIMEOUT" })
    );
    expect(told).toContain("re-read the state before reporting reviewer silence stands");
    expect(told).not.toContain("A sleep for something");
  });
});

describe("a worker is not offered the background form", () => {
  test("its advisory says to wait with the tool or stop", () => {
    const h = harness([prompt()], [prompt(), ...push()]);
    const told = h.go(bash("sleep 420", { agent_id: "a1" }));
    expect(told).toContain("report the pull request and stop");
    expect(told).not.toContain(BACKGROUND_FLAG);
  });
});

describe("AT3: not flagged", () => {
  test("a sleep under 60 seconds", () => {
    const h = harness([prompt(), ...push()]);
    expect(h.go(bash("sleep 59"))).toBeNull();
    expect(h.records).toHaveLength(0);
  });

  test("a sleep before a server check after a merge", () => {
    const h = harness([prompt(), ...push(), ...merge(true)]);
    expect(h.go(bash("sleep 90 && curl -s https://example.test/health"))).toBeNull();
    expect(h.records).toHaveLength(0);
  });

  test("a sleep with no pull request step in this turn or the previous one", () => {
    const h = harness([prompt(), ...push(), prompt(), prompt(), ...call("Read")]);
    expect(h.go(bash("sleep 420"))).toBeNull();
    expect(h.records).toHaveLength(0);
  });

  test("a worker's step from before the window", () => {
    const worker = push();
    const h = harness([prompt(), prompt(), ...call("Read")], worker);
    expect(h.go(bash("sleep 420"))).toBeNull();
  });
});

describe("a review wait too short to be a wait", () => {
  const timeout = { success: true, state: "REVIEW_TIMEOUT" };

  test("AT2: a drive with a 5 second review timeout that times out", () => {
    const h = harness([prompt()]);
    const told = h.go(wait(DRIVE, { reviewTimeoutSeconds: 5 }, timeout));
    expect(told).toContain(BACKGROUND_FLAG);
    expect(h.records).toHaveLength(1);
    expect(h.records[0]).toMatchObject({ kind: "short-review-timeout", seconds: 5 });
  });

  test("a wait-for-review with a 30 second timeout and no match", () => {
    const h = harness([prompt()]);
    const input = wait(
      "mcp__minsky__session_pr_wait-for-review",
      { timeoutSeconds: 30 },
      { success: true, matched: false }
    );
    expect(h.go(input)).not.toBeNull();
    expect(h.records).toHaveLength(1);
  });

  test.each([
    ["a review arrived", { reviewTimeoutSeconds: 5 }, { success: true, state: "READY_TO_MERGE" }],
    ["a real timeout", { reviewTimeoutSeconds: 600 }, timeout],
    ["no timeout given", {}, timeout],
  ])("not when %s", (_name, toolInput, result) => {
    const h = harness([prompt()]);
    expect(h.go(wait(DRIVE, toolInput, result))).toBeNull();
    expect(h.records).toHaveLength(0);
  });
});

describe("override", () => {
  test("MINSKY_HOOK_OVERRIDE naming this hook silences it", () => {
    const h = harness([prompt(), ...push()]);
    expect(h.go(bash("sleep 420"), { MINSKY_HOOK_OVERRIDE: "pr-wait-by-timer" })).toBeNull();
    expect(h.records).toHaveLength(0);
  });
});
