/**
 * Codex CLI hook payloads against Minsky's hook contract (mt#5442).
 *
 * Every fixture below is a REAL capture from Codex CLI 0.177.4, recorded verbatim in
 * `docs/architecture/codex-hook-runtime.md` (r1, mt#4497; r9, mt#5442) — per mem#672, a hook
 * whose tests hand-build the payload it claims to parse can ship dead against production.
 * Only the `cwd` value is elided to `<scratch>/proj`, as in the doc.
 */
import { describe, test, expect } from "bun:test";
import {
  normalizeToolResult,
  detachSessionEndWork,
  readSessionEndWorkerArgs,
  runSessionEndHook,
  SESSION_END_WORKER_FLAG,
} from "./types";
import type { DetachedSpawnOptions } from "./types";
import { detectOutcome } from "./two-strikes-record";
import { isSubagentContext as bypassMergeIsSubagent } from "./block-subagent-bypass-merge";
import { isSubagentContext as mergeGrantIsSubagent } from "./block-subagent-merge-without-grant";
import { isSubagentContext as writeGateIsSubagent } from "./dispatch-intent-write-gate";

/** r1: main-thread Codex `Bash` PostToolUse. `tool_response` is the raw output, no exit status. */
const R1_BASH_POST =
  '{"session_id":"01a28b9c-16a2-7cb3-bea6-b9cf117c5f17","turn_id":"01a28b9c-18e3-7111-a206-ea10c6137d03","transcript_path":null,"cwd":"<scratch>/proj","hook_event_name":"PostToolUse","model":"gpt-6.2-sol","permission_mode":"default","tool_name":"Bash","tool_input":{"command":"echo hello"},"tool_response":"hello\\n","tool_use_id":"exec-6373e02e-8f9c-4728-b2dc-b49369442faf"}';

/** r1: main-thread Codex `apply_patch` PostToolUse. */
const R1_APPLY_PATCH_POST =
  '{"session_id":"01a28b9c-16a2-7cb3-bea6-b9cf117c5f17","turn_id":"01a28b9c-18e3-7111-a206-ea10c6137d03","transcript_path":null,"cwd":"<scratch>/proj","hook_event_name":"PostToolUse","model":"gpt-6.2-sol","permission_mode":"default","tool_name":"apply_patch","tool_input":{"command":"*** Begin Patch\\n*** Add File: a.txt\\n+x\\n*** End Patch"},"tool_response":"Exit code: 0\\nWall time: 0 seconds\\nOutput:\\nSuccess. Updated the following files:\\nA a.txt\\n","tool_use_id":"exec-e85e5eeb-3927-4618-ba00-1e1ab33913e1","tool_target_is_remote":false}';

/** r9: a Codex SUBAGENT's `Bash` PreToolUse. Carries `agent_id` and `agent_type`. */
const R9_SUBAGENT_BASH_PRE =
  '{"session_id":"01a28bb8-0d26-76b2-a037-2e807b7f6ffd","turn_id":"01a28bb8-285d-77a1-a15b-27c3d755a49a","agent_id":"01a28bb8-2851-7363-be83-1fd340d8b8a4","agent_type":"default","transcript_path":null,"cwd":"<scratch>/proj","hook_event_name":"PreToolUse","model":"gpt-6.2-sol","permission_mode":"default","tool_name":"Bash","tool_input":{"command":"echo from-subagent"},"tool_use_id":"exec-1cf1bd78-653c-4a9a-af79-2879dc67b804"}';

function load(json: string): Record<string, unknown> {
  return JSON.parse(json) as Record<string, unknown>;
}

describe("normalizeToolResult on Codex string tool_response (mt#5442 AT1)", () => {
  test("r1 Bash: no tool_result, so two-strikes reads unknown", () => {
    const payload = load(R1_BASH_POST);
    normalizeToolResult(payload);
    expect(payload["tool_result"]).toBeUndefined();
    expect(detectOutcome("Bash", payload["tool_result"] as undefined)).toEqual({ kind: "unknown" });
  });

  test("a Bash command whose OUTPUT is a JSON object is not adopted as the tool's result", () => {
    // Pre-mt#5442 this string was JSON-parsed and became `tool_result`, so a command that
    // printed `{"is_error":true}` was recorded as a failed tool call.
    const payload = load(R1_BASH_POST);
    payload["tool_response"] = '{"is_error":true}';
    normalizeToolResult(payload);
    expect(payload["tool_result"]).toBeUndefined();
  });

  test("r1 apply_patch (Exit code: 0) classifies as success", () => {
    const payload = load(R1_APPLY_PATCH_POST);
    normalizeToolResult(payload);
    const result = payload["tool_result"] as Record<string, unknown>;
    expect(result["exit_code"]).toBe(0);
    expect(detectOutcome("apply_patch", result)).toEqual({ kind: "success" });
  });

  test("apply_patch with Exit code: 1 classifies as error (r1 capture, ONLY its exit line changed)", () => {
    const payload = load(R1_APPLY_PATCH_POST);
    payload["tool_response"] = (payload["tool_response"] as string).replace(
      "Exit code: 0",
      "Exit code: 1"
    );
    normalizeToolResult(payload);
    const outcome = detectOutcome("apply_patch", payload["tool_result"] as Record<string, unknown>);
    expect(outcome.kind).toBe("error");
  });

  test("the varying Wall time line is dropped, so identical patch failures share an error text", () => {
    const first = load(R1_APPLY_PATCH_POST);
    const second = load(R1_APPLY_PATCH_POST);
    first["tool_response"] = (first["tool_response"] as string).replace(
      "Exit code: 0",
      "Exit code: 1"
    );
    second["tool_response"] = (first["tool_response"] as string).replace(
      "Wall time: 0 seconds",
      "Wall time: 3 seconds"
    );
    normalizeToolResult(first);
    normalizeToolResult(second);
    const a = detectOutcome("apply_patch", first["tool_result"] as Record<string, unknown>);
    const b = detectOutcome("apply_patch", second["tool_result"] as Record<string, unknown>);
    expect(a).toEqual(b);
  });

  test("an Exit code: line that is not the FIRST line is ignored", () => {
    const payload = load(R1_APPLY_PATCH_POST);
    payload["tool_response"] = "Output:\nExit code: 1\n";
    normalizeToolResult(payload);
    expect(payload["tool_result"]).toBeUndefined();
  });

  test("an mcp__* string tool_response holding a JSON object is still adopted", () => {
    const payload = load(R1_BASH_POST);
    payload["tool_name"] = "mcp__minsky__tasks_status_get";
    payload["tool_response"] = '{"success": true, "status": "READY"}';
    normalizeToolResult(payload);
    expect((payload["tool_result"] as Record<string, unknown>)["status"]).toBe("READY");
  });
});

describe("isSubagentContext against Codex payloads (mt#5442 AT3)", () => {
  const detectors = [
    ["block-subagent-bypass-merge", bypassMergeIsSubagent],
    ["block-subagent-merge-without-grant", mergeGrantIsSubagent],
    ["dispatch-intent-write-gate", writeGateIsSubagent],
  ] as const;

  for (const [name, isSubagent] of detectors) {
    test(`${name}: r9 subagent Bash is a subagent; r1 main-thread Bash is not`, () => {
      expect(isSubagent(load(R9_SUBAGENT_BASH_PRE) as never)).toBe(true);
      expect(isSubagent(load(R1_BASH_POST) as never)).toBe(false);
    });
  }
});

describe("SessionEnd hand-off (mt#5442 SC1)", () => {
  const payload = { session_id: "s1", cwd: "/w", hook_event_name: "SessionEnd", reason: "other" };

  test("detachSessionEndWork launches the script detached, with the payload after the flag", () => {
    const calls: Array<{ cmd: string[]; options: DetachedSpawnOptions }> = [];
    let unrefs = 0;
    const ok = detachSessionEndWork(
      "/hooks/x.ts",
      payload,
      (cmd, options) => {
        calls.push({ cmd, options });
        return { unref: () => void unrefs++ };
      },
      "/bin/bun"
    );
    expect(ok).toEqual({ detached: true });
    expect(unrefs).toBe(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.cmd).toEqual([
      "/bin/bun",
      "/hooks/x.ts",
      SESSION_END_WORKER_FLAG,
      JSON.stringify(payload),
    ]);
    expect(calls[0]?.options.detached).toBe(true);
    expect(calls[0]?.options.stdout).toBe("ignore");
    expect(calls[0]?.options.stderr).toBe("ignore");
  });

  test("detachSessionEndWork reports the spawn error when the spawn throws", () => {
    const ok = detachSessionEndWork("/hooks/x.ts", payload, () => {
      throw new Error("EAGAIN");
    });
    expect(ok).toEqual({ detached: false, error: "EAGAIN" });
  });

  test("readSessionEndWorkerArgs round-trips what detachSessionEndWork puts on argv", () => {
    const argv = ["/bin/bun", "/hooks/x.ts", SESSION_END_WORKER_FLAG, JSON.stringify(payload)];
    expect(readSessionEndWorkerArgs(argv)).toEqual({ isWorker: true, payload });
    expect(readSessionEndWorkerArgs(["/bin/bun", "/hooks/x.ts"])).toEqual({ isWorker: false });
    expect(readSessionEndWorkerArgs(["b", "x", SESSION_END_WORKER_FLAG, "not json"])).toEqual({
      isWorker: true,
      payload: null,
    });
    expect(readSessionEndWorkerArgs(["b", "x", SESSION_END_WORKER_FLAG])).toEqual({
      isWorker: true,
      payload: null,
    });
  });

  test("invoked by the harness: hands off and does NOT run the work", async () => {
    const ran: unknown[] = [];
    const detached: unknown[] = [];
    await runSessionEndHook("/hooks/x.ts", (p) => ran.push(p), {
      argv: ["/bin/bun", "/hooks/x.ts"],
      readPayload: async () => payload,
      detach: (_path, p) => {
        detached.push(p);
        return { detached: true };
      },
      reportHandoffFailure: () => {
        throw new Error("a successful hand-off must not report a failure");
      },
    });
    expect(detached).toEqual([payload]);
    expect(ran).toEqual([]);
  });

  // The work can run far past the hook's 3s bound, so a failed hand-off must not run it here.
  test("invoked by the harness: a failed hand-off skips the work and reports the error", async () => {
    const ran: unknown[] = [];
    const reported: string[] = [];
    await runSessionEndHook("/hooks/x.ts", (p) => ran.push(p), {
      argv: ["/bin/bun", "/hooks/x.ts"],
      readPayload: async () => payload,
      detach: () => ({ detached: false, error: "EAGAIN" }),
      reportHandoffFailure: (line) => reported.push(line),
    });
    expect(ran).toEqual([]);
    expect(reported).toHaveLength(1);
    expect(reported[0]).toContain("[x.ts]");
    expect(reported[0]).toContain("EAGAIN");
  });

  test("invoked as the worker: runs the work and never reads stdin or detaches again", async () => {
    const ran: unknown[] = [];
    await runSessionEndHook("/hooks/x.ts", (p) => ran.push(p), {
      argv: ["/bin/bun", "/hooks/x.ts", SESSION_END_WORKER_FLAG, JSON.stringify(payload)],
      readPayload: async () => {
        throw new Error("worker must not read stdin");
      },
      detach: () => {
        throw new Error("worker must not detach again");
      },
      reportHandoffFailure: () => {
        throw new Error("worker must not report a hand-off");
      },
    });
    expect(ran).toEqual([payload]);
  });

  test("garbage stdin is a no-op", async () => {
    const ran: unknown[] = [];
    await runSessionEndHook("/hooks/x.ts", (p) => ran.push(p), {
      argv: ["/bin/bun", "/hooks/x.ts"],
      readPayload: async () => {
        throw new SyntaxError("bad json");
      },
      detach: () => ({ detached: true }),
      reportHandoffFailure: () => {},
    });
    expect(ran).toEqual([]);
  });
});
