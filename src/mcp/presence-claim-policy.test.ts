/**
 * Unit tests for the presence claim policy (mt#5326).
 */
import { describe, test, expect } from "bun:test";
import {
  CREATOR_FOLLOW_UP_WINDOW_MS,
  TaskCreationLedger,
  createdTaskIdOf,
  decideTaskClaim,
  isPreviewCall,
  isTaskCreateTool,
  isTaskRecordAuthoringTool,
} from "./presence-claim-policy";

const SPEC_PATCH = "tasks_spec_patch";
const STATUS_SET = "tasks_status_set";
const NOW = Date.parse("2026-12-17T12:00:00Z");
const FILER = "com.anthropic.claude-code:conv:filer";
const OTHER = "com.anthropic.claude-code:conv:other";

describe("decideTaskClaim", () => {
  test("read-only tools write no claim, in both name spellings", () => {
    for (const toolName of ["tasks_get", "tasks.get", "tasks_status_get", "tasks.spec.get"]) {
      expect(decideTaskClaim({ toolName, actorId: OTHER, nowMs: NOW })).toEqual({
        write: false,
        reason: "read-only-tool",
      });
    }
  });

  test("mutating tools write a claim", () => {
    for (const toolName of [STATUS_SET, "tasks.spec.patch", "session_start"]) {
      expect(decideTaskClaim({ toolName, actorId: OTHER, nowMs: NOW })).toEqual({ write: true });
    }
  });

  test("an unclassified or missing tool name still writes", () => {
    expect(decideTaskClaim({ toolName: "", actorId: OTHER, nowMs: NOW })).toEqual({
      write: true,
    });
    expect(
      decideTaskClaim({ toolName: "no_such_tool_anywhere", actorId: OTHER, nowMs: NOW })
    ).toEqual({ write: true });
  });

  test("readsPresence wins over classification", () => {
    expect(
      decideTaskClaim({
        toolName: STATUS_SET,
        readsPresence: true,
        actorId: OTHER,
        nowMs: NOW,
      })
    ).toEqual({ write: false, reason: "reads-presence" });
  });

  describe("creator follow-up window", () => {
    const creation = { actorId: FILER, createdAtMs: NOW - 7_000 };

    test("the filer's spec patch inside the window writes no claim", () => {
      expect(
        decideTaskClaim({ toolName: SPEC_PATCH, actorId: FILER, creation, nowMs: NOW })
      ).toEqual({ write: false, reason: "creator-follow-up" });
    });

    test("a different actor's write inside the window still claims", () => {
      expect(
        decideTaskClaim({ toolName: SPEC_PATCH, actorId: OTHER, creation, nowMs: NOW })
      ).toEqual({ write: true });
    });

    test("the filer starting work (session_start, status set) claims", () => {
      for (const toolName of ["session_start", STATUS_SET]) {
        expect(decideTaskClaim({ toolName, actorId: FILER, creation, nowMs: NOW })).toEqual({
          write: true,
        });
      }
    });

    test("an unattributed id shared by filer and receiver keeps claiming", () => {
      // Every Claude desktop Code tab shares one Layer-1 id, so equal ids here do
      // not show the call came from the filer.
      const shared = "com.anthropic.claude-desktop:proc:40781f48b7020a41";
      expect(
        decideTaskClaim({
          toolName: SPEC_PATCH,
          actorId: shared,
          creation: { actorId: shared, createdAtMs: NOW - 7_000 },
          nowMs: NOW,
        })
      ).toEqual({ write: true });
    });

    test("the filer's edit once the window has passed claims", () => {
      const old = { actorId: FILER, createdAtMs: NOW - CREATOR_FOLLOW_UP_WINDOW_MS };
      expect(
        decideTaskClaim({ toolName: SPEC_PATCH, actorId: FILER, creation: old, nowMs: NOW })
      ).toEqual({ write: true });
    });
  });
});

describe("isPreviewCall", () => {
  test("the production tasks.edit schema reads as a preview unless execute is true", async () => {
    // The real parameter map, converted the way registration converts it, so a
    // change to either half (the param, or the JSON Schema it emits) fails here.
    const { tasksEditParams } = await import("../adapters/shared/commands/tasks/task-parameters");
    const { convertParametersToZodSchema } = await import(
      "../adapters/mcp/shared-command-integration"
    );
    const { CommandMapper } = await import("./command-mapper");
    const mapper = new CommandMapper({ addTool: () => {} } as never, {
      repositoryPath: "/mock/test-repo",
    });
    const schema = mapper.zodToJsonSchema(convertParametersToZodSchema(tasksEditParams));

    expect(isPreviewCall({ taskId: "mt#1", title: "x" }, schema)).toBe(true);
    expect(isPreviewCall({ taskId: "mt#1", title: "x", execute: false }, schema)).toBe(true);
    expect(isPreviewCall({ taskId: "mt#1", title: "x", execute: true }, schema)).toBe(false);
  });

  test("an undeclared preview flag is ignored: the handler would write anyway", () => {
    const schema = { type: "object", properties: { taskId: { type: "string" } } };
    expect(isPreviewCall({ taskId: "mt#1" }, schema)).toBe(false);
    expect(isPreviewCall({ taskId: "mt#1", dryRun: true }, schema)).toBe(false);
    expect(isPreviewCall({ taskId: "mt#1", dryRun: true }, undefined)).toBe(false);
  });

  test("a declared dryRun flag set to true is a preview", () => {
    const schema = { type: "object", properties: { dryRun: { type: "boolean", default: false } } };
    expect(isPreviewCall({ dryRun: true }, schema)).toBe(true);
    expect(isPreviewCall({ dryRun: false }, schema)).toBe(false);
    expect(isPreviewCall({}, schema)).toBe(false);
  });

  // The bridge accepts "true" / "false" for a declared boolean, so the policy
  // must read them the same way or it misclassifies a call that runs.
  describe("a boolean sent as text", () => {
    const boolSchema = (name: string) => ({
      type: "object",
      properties: { [name]: { type: "boolean", default: false } },
    });

    test('execute: "true" is a real write', () => {
      expect(isPreviewCall({ execute: "true" }, boolSchema("execute"))).toBe(false);
    });

    test('dryRun: "true" is a preview', () => {
      expect(isPreviewCall({ dryRun: "true" }, boolSchema("dryRun"))).toBe(true);
    });

    test('"false" reads as false', () => {
      expect(isPreviewCall({ execute: "false" }, boolSchema("execute"))).toBe(true);
      expect(isPreviewCall({ dryRun: "false" }, boolSchema("dryRun"))).toBe(false);
    });

    test.each(["yes", "1", "", "True"])("%p keeps the result it had", (value) => {
      expect(isPreviewCall({ execute: value }, boolSchema("execute"))).toBe(true);
      expect(isPreviewCall({ dryRun: value }, boolSchema("dryRun"))).toBe(false);
    });

    test("text for an undeclared flag is still ignored", () => {
      const schema = { type: "object", properties: { dryRun: { type: "string" } } };
      expect(isPreviewCall({ dryRun: "true" }, schema)).toBe(false);
    });
  });

  test("a preview of a mutating tool writes no claim", () => {
    expect(
      decideTaskClaim({ toolName: "tasks_edit", preview: true, actorId: OTHER, nowMs: NOW })
    ).toEqual({ write: false, reason: "preview" });
    expect(
      decideTaskClaim({ toolName: "tasks_edit", preview: false, actorId: OTHER, nowMs: NOW })
    ).toEqual({ write: true });
  });
});

describe("tool-name predicates", () => {
  test("isTaskCreateTool matches both spellings only", () => {
    expect(isTaskCreateTool("tasks_create")).toBe(true);
    expect(isTaskCreateTool("tasks.create")).toBe(true);
    expect(isTaskCreateTool("tasks_get")).toBe(false);
  });

  test("isTaskRecordAuthoringTool covers spec, edit and deps tools", () => {
    for (const n of [SPEC_PATCH, "tasks_spec_search_replace", "tasks_edit", "tasks_deps_add"]) {
      expect(isTaskRecordAuthoringTool(n)).toBe(true);
    }
    for (const n of ["session_start", STATUS_SET, "tasks_create"]) {
      expect(isTaskRecordAuthoringTool(n)).toBe(false);
    }
  });
});

describe("TaskCreationLedger", () => {
  test("records and returns the latest creation per task", () => {
    const ledger = new TaskCreationLedger();
    ledger.record("mt#1", FILER, NOW);
    expect(ledger.get("mt#1")).toEqual({ actorId: FILER, createdAtMs: NOW });
    expect(ledger.get("mt#2")).toBeUndefined();
  });

  test("evicts the oldest record past its cap", () => {
    const ledger = new TaskCreationLedger(2);
    ledger.record("mt#1", FILER, NOW);
    ledger.record("mt#2", FILER, NOW);
    ledger.record("mt#3", FILER, NOW);
    expect(ledger.size).toBe(2);
    expect(ledger.get("mt#1")).toBeUndefined();
    expect(ledger.get("mt#3")?.actorId).toBe(FILER);
  });
});

describe("createdTaskIdOf", () => {
  test("reads taskId, then task.id", () => {
    expect(createdTaskIdOf({ success: true, taskId: "mt#9", task: { id: "mt#9" } })).toBe("mt#9");
    expect(createdTaskIdOf({ task: { id: "mt#8" } })).toBe("mt#8");
  });

  test("returns null for a failed create or an unknown shape", () => {
    expect(createdTaskIdOf({ success: false, taskId: "mt#9" })).toBeNull();
    expect(createdTaskIdOf("Task mt#9 created")).toBeNull();
    expect(createdTaskIdOf(null)).toBeNull();
  });
});
