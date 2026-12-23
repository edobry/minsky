/**
 * `tasks.status.set` by hand: DONE and CLOSED ask what became of each open
 * box, BLOCKED asks for one line. Every text here is made up.
 */
import { describe, expect, test } from "bun:test";

import { createTasksStatusSetCommand } from "./status-commands";
import { tasksStatusSetParams } from "./task-parameters";
import { lineId } from "@minsky/domain/tasks/plan-loss";
import type { TaskServiceInterface } from "@minsky/domain/tasks/taskService";
import type { Task } from "@minsky/domain/tasks/types";

const TASK = "mt#42";
const NOW = new Date(2026, 2, 10, 12, 0);
const OVEN = "The oven log shows every batch of the day.";
const LABEL = "Each loaf carries a label with its baking time.";
const SPEC = `## Success Criteria\n\n- [ ] ${OVEN}\n- [ ] ${LABEL}\n- [x] The door sign is up.\n`;

function buildSetup(options: { kind?: string; status?: string; others?: Task[] } = {}) {
  const state = { spec: SPEC, status: options.status ?? "IN-PROGRESS" };
  const others = new Map((options.others ?? []).map((t) => [t.id, t]));
  const current = (): Task =>
    ({ id: TASK, title: "Bakery log", status: state.status, kind: options.kind }) as Task;
  const service = {
    getTask: async (id: string) => (id === TASK ? current() : (others.get(id) ?? null)),
    getTasks: async (ids: string[]) =>
      ids.flatMap((id) => (id === TASK ? [current()] : (others.get(id) ?? []))),
    getTaskStatus: async () => state.status,
    setTaskStatus: async (_id: string, status: string) => {
      state.status = status;
      return { recordsAffected: 1 };
    },
    getTaskSpecContent: async () => ({ task: current(), specPath: "", content: state.spec }),
    replaceTaskSpec: async (_id: string, expected: string, next: string) => {
      if (state.spec !== expected) return { replaced: false };
      state.spec = next;
      return { replaced: true };
    },
    getWorkspacePath: () => "/fake/workspace",
  };
  const command = createTasksStatusSetCommand(
    undefined,
    () => service as unknown as TaskServiceInterface,
    undefined,
    { now: () => NOW }
  );
  const set = async (args: Record<string, unknown>): Promise<Record<string, unknown>> => {
    try {
      const result = (await command.execute(
        { taskId: TASK, json: true, ...args } as never,
        {
          interface: "mcp",
        } as never
      )) as Record<string, unknown>;
      return { success: true, error: "", ...result };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  };
  return { state, set };
}

describe("DONE and CLOSED by hand", () => {
  // An implementation task reaches DONE from IN-REVIEW, an umbrella from IN-PROGRESS.
  const startOf = { implementation: "IN-REVIEW", umbrella: "IN-PROGRESS" };
  for (const kind of ["implementation", "umbrella"] as const) {
    test(`${kind}: a task with open boxes is refused, and nothing changes`, async () => {
      const s = buildSetup({ kind, status: startOf[kind] });
      const reply = await s.set({ status: "DONE" });

      expect(reply.success).toBe(false);
      expect(reply.error).toContain(`${lineId(OVEN)}  "${OVEN}"`);
      expect(reply.error).toContain("accounting");
      expect(s.state).toEqual({ spec: SPEC, status: startOf[kind] });
    });
  }

  test("passes on the second call with entries; boxes are ticked or listed", async () => {
    const s = buildSetup({ kind: "umbrella" });
    const reply = await s.set({
      status: "DONE",
      accounting: {
        [lineId(LABEL)]: "dropped: the supplier labels them",
        rest: "delivered: PR #12",
      },
    });

    expect(reply.success).toBe(true);
    expect(s.state.status).toBe("DONE");
    expect(s.state.spec).toContain(`- [x] ${OVEN}`);
    expect(s.state.spec).toContain(`- [${lineId(LABEL)}] dropped, 2026-03-10: "${LABEL}".`);
    expect(reply.ticked).toEqual([OVEN]);
    expect(reply.removedFromPlan).toHaveLength(1);
  });

  test("moved to a finished task is refused", async () => {
    const s = buildSetup({ others: [{ id: "mt#8", title: "old", status: "DONE" } as Task] });
    const reply = await s.set({
      status: "CLOSED",
      accounting: { [lineId(OVEN)]: "moved: mt#8", [lineId(LABEL)]: "moved: mt#8" },
    });

    expect(reply.success).toBe(false);
    expect(reply.error).toContain("mt#8 is finished");
    expect(s.state.status).toBe("IN-PROGRESS");
  });

  test("a duplicate needs only the other task", async () => {
    const s = buildSetup({ others: [{ id: "mt#7", title: "twin", status: "READY" } as Task] });
    const reply = await s.set({ status: "CLOSED", accounting: { rest: "duplicate: mt#7" } });

    expect(reply.success).toBe(true);
    expect(s.state.status).toBe("CLOSED");
    expect(s.state.spec).toContain("as a duplicate of mt#7");
  });

  test("other statuses are not asked about", async () => {
    const s = buildSetup();
    expect((await s.set({ status: "IN-REVIEW" })).success).toBe(true);
    expect(s.state.spec).toBe(SPEC);
  });
});

describe("BLOCKED by hand", () => {
  test("is refused without the line, and passes with it", async () => {
    const s = buildSetup();
    const refused = await s.set({ status: "BLOCKED" });
    expect(refused.success).toBe(false);
    expect(refused.error).toContain('"blocked"');
    expect(s.state.status).toBe("IN-PROGRESS");

    const reply = await s.set({
      status: "BLOCKED",
      accounting: { blocked: "waits for the new oven; the night shift picks it up" },
    });
    expect(reply.success).toBe(true);
    expect(s.state.status).toBe("BLOCKED");
    expect(s.state.spec).toContain(
      "- 2026-03-10: waits for the new oven; the night shift picks it up"
    );
  });
});

describe("a chat with the old tool list", () => {
  test("a call without the new parameter is valid, and so is one with it", () => {
    const schema = tasksStatusSetParams.accounting.schema;
    expect(tasksStatusSetParams.accounting.required).toBe(false);
    expect(schema.safeParse(undefined).success).toBe(true);
    expect(schema.safeParse({ rest: "delivered: PR #12" }).success).toBe(true);
    expect(schema.safeParse(["rest=delivered: PR #12"]).success).toBe(true);
  });
});
