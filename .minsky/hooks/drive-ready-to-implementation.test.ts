import { describe, test, expect } from "bun:test";
import {
  buildReadyChainWalkReminder,
  classifyRequest,
  decideReminder,
  EXEMPT_KIND,
  isOverridden,
  OVERRIDE_ENV_VAR,
  readRequestKind,
  requestKindFromLines,
  resolveNewStatus,
  resolveTaskId,
  TARGET_TOOL_NAME,
} from "./drive-ready-to-implementation";
import type { TranscriptLine } from "./transcript";
import type { ToolHookInput } from "./types";

const TASK_ID = "mt#3373";

const WORK = () => "work" as const;
/** The words that order the agent to keep building. */
const ORDER_TO_GO_ON = "do not end the turn here";

/** Deps that never claim a task is state-ops, in a request to work. */
const IMPLEMENTATION_KIND = { readTaskKind: () => "implementation", readRequestKind: WORK };
/** Deps whose kind read is degraded (CLI failure) — the fail-open path. */
const UNREADABLE_KIND = { readTaskKind: () => null, readRequestKind: WORK };

/** Build a minimal `ToolHookInput` for tests. */
function makeInput(overrides: Partial<ToolHookInput> = {}): ToolHookInput {
  return {
    session_id: "test-session",
    cwd: "/test",
    hook_event_name: "PostToolUse",
    tool_name: TARGET_TOOL_NAME,
    tool_input: { taskId: TASK_ID, status: "READY" },
    ...overrides,
  };
}

/** The real `tasks_status_set` success envelope for a PLANNING -> READY transition. */
function readyResult(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    success: true,
    taskId: TASK_ID,
    message: `Task ${TASK_ID} status changed from PLANNING to READY`,
    previousStatus: "PLANNING",
    newStatus: "READY",
    changed: true,
    status: "READY",
    result: { success: true, taskId: TASK_ID, status: "READY" },
    ...overrides,
  };
}

describe("drive-ready-to-implementation hook (mt#3373)", () => {
  describe("decideReminder — fires on the READY transition", () => {
    test("emits the reminder on a successful PLANNING -> READY transition", () => {
      const result = decideReminder(makeInput({ tool_result: readyResult() }), IMPLEMENTATION_KIND);
      expect(result).toBe(buildReadyChainWalkReminder(TASK_ID, "work"));
    });

    test("emits when the kind read is degraded (fails open toward firing)", () => {
      const result = decideReminder(makeInput({ tool_result: readyResult() }), UNREADABLE_KIND);
      expect(result).not.toBeNull();
    });

    test("emits when the result carries only the nested result.status shape", () => {
      const tool_result = {
        success: true,
        taskId: TASK_ID,
        changed: true,
        result: { status: "READY" },
      };
      expect(decideReminder(makeInput({ tool_result }), IMPLEMENTATION_KIND)).not.toBeNull();
    });

    test("names the task in the reminder so the next action is directly invocable", () => {
      const result = decideReminder(makeInput({ tool_result: readyResult() }), IMPLEMENTATION_KIND);
      expect(result).toContain(`/implement-task ${TASK_ID}`);
    });
  });

  describe("decideReminder — what the request asked for (mt#6231)", () => {
    function noteFor(kind: "plan" | "work" | "unknown"): string {
      const deps = { readTaskKind: () => "implementation", readRequestKind: () => kind };
      return decideReminder(makeInput({ tool_result: readyResult() }), deps) ?? "";
    }

    test("a request for a plan gets a note that allows the stop", () => {
      const note = noteFor("plan");
      expect(note).toContain("do not start building");
      expect(note).not.toContain(ORDER_TO_GO_ON);
    });

    test("a request to work gets the walk note, naming the plan request as a halt", () => {
      const note = noteFor("work");
      expect(note).toContain(ORDER_TO_GO_ON);
      expect(note).toContain("asked only for a plan");
    });

    test("an unreadable request gets both cases in two lines and no order to build", () => {
      const note = noteFor("unknown");
      expect(note.split("\n")).toHaveLength(2);
      expect(note).toContain("asked for a plan");
      expect(note).toContain("asked you to work on it");
      expect(note).not.toContain(ORDER_TO_GO_ON);
    });
  });

  describe("classifyRequest (mt#6231)", () => {
    const cases: Array<["plan" | "work" | "unknown", string]> = [
      ["plan", "plan mt#12"],
      ["plan", "Can you investigate why the fix fails?"],
      ["plan", "look into mt#12"],
      ["plan", "what's the gap for mt#12"],
      ["plan", "bring mt#12 to ready"],
      ["plan", "research mt#12"],
      ["plan", "please analyze the spec of mt#12"],
      ["plan", "plan mt#12, don't build it yet"],
      ["plan", "<command-name>/plan-task</command-name><command-args>mt#12</command-args>"],
      ["work", "implement mt#12"],
      ["work", "build the plan page"],
      ["work", "ok, work on mt#12"],
      ["work", "this is broken, fix it"],
      ["work", "do mt#12"],
      ["work", "<command-name>/implement-task</command-name>"],
      ["work", "<command-name>/orchestrate</command-name>"],
      ["unknown", "plan mt#12 and then build it"],
      ["unknown", "go"],
      ["unknown", "do you know why this happens"],
      ["unknown", "> implement mt#12"],
      ["unknown", "<command-name>/catch-up</command-name>"],
    ];
    for (const [kind, message] of cases) {
      test(`${kind}: ${message}`, () => {
        expect(classifyRequest(message)).toBe(kind);
      });
    }
  });

  describe("requestKindFromLines (mt#6231)", () => {
    const prompt = (content: string): TranscriptLine => ({
      type: "user",
      message: { role: "user", content },
    });
    const queued = (text: string) =>
      ({
        type: "attachment",
        attachment: { type: "queued_command", origin: { kind: "human" }, prompt: text },
      }) as TranscriptLine;

    test("reads the newest message from a person", () => {
      expect(requestKindFromLines([prompt("build mt#1"), prompt("plan mt#2")])).toBe("plan");
    });

    test("does not borrow an older order when the newest message has none", () => {
      expect(requestKindFromLines([prompt("build mt#1"), prompt("what about mt#2?")])).toBe(
        "unknown"
      );
    });

    test("passes over a notice from the harness", () => {
      const lines = [prompt("plan mt#2"), prompt("<task-notification>fix it</task-notification>")];
      expect(requestKindFromLines(lines)).toBe("plan");
    });

    test("an order typed while the turn ran wins", () => {
      expect(requestKindFromLines([prompt("plan mt#2"), queued("then build it")])).toBe("work");
    });

    test("a remark typed while the turn ran changes nothing", () => {
      expect(requestKindFromLines([prompt("plan mt#2"), queued("use opus")])).toBe("plan");
    });
  });

  describe("readRequestKind (mt#6231)", () => {
    const planLines = (): TranscriptLine[] => [
      { type: "user", message: { role: "user", content: "plan mt#2" } },
    ];

    test("reads the transcript the hook was given", () => {
      const input = makeInput({ transcript_path: "/t.jsonl" });
      expect(readRequestKind(input, planLines)).toBe("plan");
    });

    test("is unknown with no transcript", () => {
      expect(readRequestKind(makeInput(), planLines)).toBe("unknown");
    });

    test("takes a subagent's brief as a request to work", () => {
      const input = makeInput({ agent_id: "a1", transcript_path: "/t.jsonl" });
      expect(readRequestKind(input, planLines)).toBe("work");
    });
  });

  describe("decideReminder — silent on every non-READY status", () => {
    // Acceptance test 1: only READY fires.
    const others = ["TODO", "PLANNING", "IN-PROGRESS", "IN-REVIEW", "DONE", "CLOSED", "BLOCKED"];
    for (const status of others) {
      test(`silent on a transition to ${status}`, () => {
        const tool_result = readyResult({ newStatus: status, status, result: { status } });
        expect(decideReminder(makeInput({ tool_result }), IMPLEMENTATION_KIND)).toBeNull();
      });
    }
  });

  describe("decideReminder — silent on no-op re-sets", () => {
    test("silent when changed is false", () => {
      const tool_result = readyResult({ changed: false, previousStatus: "READY" });
      expect(decideReminder(makeInput({ tool_result }), IMPLEMENTATION_KIND)).toBeNull();
    });

    test("silent when previousStatus was already READY even if changed is absent", () => {
      const tool_result = readyResult({ previousStatus: "READY" });
      delete tool_result["changed"];
      expect(decideReminder(makeInput({ tool_result }), IMPLEMENTATION_KIND)).toBeNull();
    });
  });

  describe("decideReminder — state-ops carve-out", () => {
    // Acceptance test 2: a state-ops task reaching READY emits nothing, because
    // /plan-task Step 4 walks that kind READY -> IN-PROGRESS in main-agent
    // context rather than via /implement-task.
    test("silent for a state-ops task reaching READY", () => {
      const deps = { readTaskKind: () => EXEMPT_KIND, readRequestKind: WORK };
      expect(decideReminder(makeInput({ tool_result: readyResult() }), deps)).toBeNull();
    });

    test("reads the kind for the task the result names", () => {
      const seen: string[] = [];
      const deps = {
        readRequestKind: WORK,
        readTaskKind: (id: string) => {
          seen.push(id);
          return "implementation";
        },
      };
      decideReminder(makeInput({ tool_result: readyResult() }), deps);
      expect(seen).toEqual([TASK_ID]);
    });

    test("does not attempt a kind read when no task id is resolvable", () => {
      let called = false;
      const deps = {
        readRequestKind: WORK,
        readTaskKind: () => {
          called = true;
          return EXEMPT_KIND;
        },
      };
      const tool_result = { success: true, changed: true, newStatus: "READY" };
      const input = makeInput({ tool_input: {}, tool_result });
      expect(decideReminder(input, deps)).not.toBeNull();
      expect(called).toBe(false);
    });
  });

  describe("decideReminder — silent on malformed or non-matching input", () => {
    test("silent on a non-matching tool name", () => {
      const input = makeInput({
        tool_name: "mcp__minsky__session_commit",
        tool_result: readyResult(),
      });
      expect(decideReminder(input, IMPLEMENTATION_KIND)).toBeNull();
    });

    test("silent on session_pr_merge, which also transitions a task", () => {
      const input = makeInput({
        tool_name: "mcp__minsky__session_pr_merge",
        tool_result: readyResult(),
      });
      expect(decideReminder(input, IMPLEMENTATION_KIND)).toBeNull();
    });

    test("silent when tool_result is missing", () => {
      expect(decideReminder(makeInput({ tool_result: undefined }), IMPLEMENTATION_KIND)).toBeNull();
    });

    test("silent when the call failed", () => {
      const tool_result = { success: false, error: "invalid transition" };
      expect(decideReminder(makeInput({ tool_result }), IMPLEMENTATION_KIND)).toBeNull();
    });

    test("silent when success is truthy but not strictly true", () => {
      const tool_result = readyResult({ success: "true" });
      expect(decideReminder(makeInput({ tool_result }), IMPLEMENTATION_KIND)).toBeNull();
    });
  });

  describe("resolveNewStatus", () => {
    test("prefers newStatus over the sibling status fields", () => {
      expect(resolveNewStatus({ newStatus: "READY", status: "PLANNING" })).toBe("READY");
    });

    test("falls back through status, result.status, then task.status", () => {
      expect(resolveNewStatus({ status: "READY" })).toBe("READY");
      expect(resolveNewStatus({ result: { status: "READY" } })).toBe("READY");
      expect(resolveNewStatus({ task: { status: "READY" } })).toBe("READY");
    });

    test("returns null when no status field is present", () => {
      expect(resolveNewStatus({ success: true })).toBeNull();
    });
  });

  describe("resolveTaskId", () => {
    test("prefers the result's task id over the input's", () => {
      const input = makeInput({
        tool_input: { taskId: "mt#1" },
        tool_result: { taskId: "mt#2" },
      });
      expect(resolveTaskId(input)).toBe("mt#2");
    });

    test("falls back to the tool input when the result omits it", () => {
      const input = makeInput({ tool_input: { taskId: "mt#1" }, tool_result: { success: true } });
      expect(resolveTaskId(input)).toBe("mt#1");
    });

    test("returns null when neither carries a task id", () => {
      expect(resolveTaskId(makeInput({ tool_input: {}, tool_result: {} }))).toBeNull();
    });
  });

  describe("isOverridden", () => {
    test("recognizes the documented affirmative values", () => {
      for (const value of ["1", "true", "yes", "TRUE", " yes "]) {
        expect(isOverridden({ [OVERRIDE_ENV_VAR]: value })).toBe(true);
      }
    });

    test("is false when unset or set to a non-affirmative value", () => {
      expect(isOverridden({})).toBe(false);
      expect(isOverridden({ [OVERRIDE_ENV_VAR]: "0" })).toBe(false);
      expect(isOverridden({ [OVERRIDE_ENV_VAR]: "" })).toBe(false);
    });
  });

  describe("reminder content", () => {
    const reminder = buildReadyChainWalkReminder(TASK_ID, "work");

    test("names the required next action explicitly", () => {
      expect(reminder).toContain(`/implement-task ${TASK_ID}`);
      expect(reminder).toContain(ORDER_TO_GO_ON);
    });

    test("cites the corpus rule for traceability", () => {
      expect(reminder).toContain("§Skill-chain semantics");
    });

    test("preserves the three documented legitimate halts", () => {
      expect(reminder).toContain("just plan it");
      expect(reminder).toContain("NEW blocking signal");
      expect(reminder).toContain("asks_create");
    });

    test("forbids the originating incident's turn-closer", () => {
      // The 2026-07-30 mt#3305 deferral, verbatim in shape.
      expect(reminder).toContain("Want me to go, or stop here?");
    });

    test("makes an open reserved question the principal's without a reserving act", () => {
      const flattened = reminder.replace(/\s+/g, " ");
      expect(flattened).toContain(
        "An open question that itself falls in a category is the principal's even without such an act, unless a wrong answer costs only a quick edit"
      );
      expect(flattened).toContain("humility.mdc §Stakes filter");
      expect(flattened).toContain("counts neither way");
    });

    test("names the confabulated halt rationales as invalid", () => {
      expect(reminder).toContain("implementation is a separate skill");
      expect(reminder).toContain("review the gate report");
    });

    test("degrades to a task-agnostic instruction when the id is unknown", () => {
      const generic = buildReadyChainWalkReminder(null, "work");
      expect(generic).toContain("/implement-task");
      expect(generic).not.toContain("null");
    });
  });
});
