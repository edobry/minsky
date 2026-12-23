/**
 * The three commands that change a task's text ask where a lost criterion went.
 *
 * Every text here is made up. The shapes follow three real edits: a full
 * replacement that left a criterion out, a block put on top that said it
 * replaced the older criteria, and a section that parked the task.
 */
import { afterEach, describe, expect, test } from "bun:test";

import { registerTaskEditTools } from "../../../mcp/task-edit-tools";
import { createTasksEditCommand } from "./edit-commands";
import type { TaskServiceInterface } from "@minsky/domain/tasks/taskService";
import type { Task } from "@minsky/domain/tasks/types";

const TASK = "mt#42";
// Local noon, not UTC noon: an entry carries the local date, and CI also runs at UTC+14.
const NOW = new Date(2026, 2, 10, 12);
const DAYS_AGO = new Date(2026, 2, 1, 12);
const AN_HOUR_AGO = new Date(2026, 2, 10, 11);

const BAKERY = [
  "## Summary",
  "",
  "The bakery page takes orders for the next morning.",
  "",
  "## Success Criteria",
  "",
  "- [ ] An order placed before 18:00 is ready at 07:00 the next day.",
  "- [ ] The baker gets one printed list per morning, sorted by shelf.",
  "- [x] The page shows the opening hours.",
  "",
  "## Scope",
  "",
  "**Out of scope:** payment by card.",
  "",
  "## Acceptance Tests",
  "",
  "- Place two orders at 17:59 and 18:01: only the first is on the morning list.",
  "",
].join("\n");

const LIST_LINE = "- [ ] The baker gets one printed list per morning, sorted by shelf.";
const LIST_TEXT = "The baker gets one printed list per morning, sorted by shelf.";

/** One task in memory, with everything the three commands reach for. */
interface SetupOptions {
  spec?: string;
  status?: string;
  createdAt?: Date;
  now?: Date;
  others?: Task[];
  afterFirstRead?: (state: { spec: string }) => void;
  beforeFirstReplace?: (state: { spec: string }) => void;
}

/**
 * A moment that reports the given local day, whatever zone the process runs in.
 * The tests do not switch the zone of the whole process: once another test file
 * has replaced `process.env`, a later switch does nothing, and the outcome then
 * depends on the order of the files.
 */
function onLocalDay(iso: string, year: number, month: number, day: number): Date {
  const moment = new Date(iso);
  moment.getFullYear = () => year;
  moment.getMonth = () => month - 1;
  moment.getDate = () => day;
  return moment;
}

function buildSetup(options: SetupOptions = {}) {
  const state = {
    spec: options.spec ?? BAKERY,
    title: "Bakery orders",
    status: options.status ?? "READY",
    createdAt: options.createdAt ?? DAYS_AGO,
  };
  const now = () => options.now ?? NOW;
  const others = new Map((options.others ?? []).map((t) => [t.id, t]));
  const current = (): Task => ({
    id: TASK,
    title: state.title,
    status: state.status,
    spec: state.spec,
    backend: "minsky",
    createdAt: state.createdAt,
  });

  const service = {
    listTasks: async () => [current()],
    getTask: async (id: string) => (id === TASK ? current() : (others.get(id) ?? null)),
    getTasks: async (ids: string[]) =>
      ids.flatMap((id) => (id === TASK ? [current()] : (others.get(id) ?? []))),
    getTaskStatus: async () => state.status,
    setTaskStatus: async () => ({ recordsAffected: 1 }),
    createTaskFromTitleAndSpec: async () => current(),
    deleteTask: async () => false,
    getTaskSpecContent: async () => {
      const result = { task: current(), specPath: "", content: state.spec };
      // Another writer gets in right after this read was answered.
      options.afterFirstRead?.(state);
      options.afterFirstRead = undefined;
      return result;
    },
    replaceTaskSpec: async (_id: string, expected: string, next: string) => {
      // Another writer gets in between the gate's read and its write.
      options.beforeFirstReplace?.(state);
      options.beforeFirstReplace = undefined;
      if (state.spec !== expected) return { replaced: false };
      state.spec = next;
      return { replaced: true };
    },
    getWorkspacePath: () => "/fake/workspace",
    listBackends: () => [],
    updateTask: async (_id: string, updates: Partial<Task>) => {
      if (typeof updates.spec === "string") state.spec = updates.spec;
      if (typeof updates.title === "string") state.title = updates.title;
      return current();
    },
    // What `tasks.edit` reached for before it went through the shared gate.
    parsePrefixFromId: () => "mt",
    getBackendByPrefix: () => ({
      name: "minsky",
      setTaskMetadata: async (_id: string, meta: { spec?: string; title?: string }) => {
        if (typeof meta.spec === "string") state.spec = meta.spec;
        if (typeof meta.title === "string") state.title = meta.title;
      },
      setTaskKind: async () => {},
    }),
  };
  const taskService = service as unknown as TaskServiceInterface;

  const container = {
    has: (key: string) => key === "persistence" || key === "taskService",
    get: (key: string) => {
      if (key === "taskService") return taskService;
      if (key === "persistence") return {};
      throw new Error(`Unknown service: ${key}`);
    },
  };
  const tools: Record<string, { getHandler: () => Promise<Handler> }> = {};
  registerTaskEditTools(
    { addCommand: (c: { name: string }) => (tools[c.name] = c as never) } as never,
    container as never,
    { now }
  );
  const editCommand = createTasksEditCommand(undefined, () => taskService, { now });

  const handlerOf = async (name: string) => {
    const tool = tools[name];
    if (!tool) throw new Error(`${name} is not registered`);
    return tool.getHandler();
  };

  return {
    state,
    patch: async (args: Record<string, unknown>) =>
      (await handlerOf("tasks.spec.patch"))({ taskId: TASK, ...args }),
    searchReplace: async (args: Record<string, unknown>) =>
      (await handlerOf("tasks.spec.search_replace"))({ taskId: TASK, ...args }),
    edit: async (args: Record<string, unknown>): Promise<Reply> => {
      try {
        const result = (await editCommand.execute(
          { taskId: TASK, execute: true, json: true, ...args } as never,
          { interface: "mcp" } as never
        )) as Record<string, unknown>;
        return { success: true, ...result };
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
  };
}

type Reply = Record<string, unknown> & { success?: boolean; error?: string };
type Handler = (args: Record<string, unknown>) => Promise<Reply>;

/** The short id the refusal prints in front of a line. */
function idFor(reply: Reply, fragment: string): string {
  const line = String(reply.error)
    .split("\n")
    .find((l) => l.includes(fragment));
  const id = line?.match(/\b([0-9a-f]{4})\b/)?.[1];
  if (!id) throw new Error(`no id for "${fragment}" in:\n${String(reply.error)}`);
  return id;
}

const savedExitCode = process.exitCode;
afterEach(() => {
  // `tasks.edit` sets a failing exit code when it refuses; that is the command's
  // business, not this test run's.
  process.exitCode = savedExitCode ?? 0;
});

describe("a full replacement that leaves a criterion out (tasks.edit)", () => {
  const REWRITTEN = BAKERY.replace(`${LIST_LINE}\n`, "");

  test("a replacement by one stray line is refused and lists every open criterion", async () => {
    const s = buildSetup();
    const reply = await s.edit({ specContent: "error: no such task\n" });

    expect(reply.success).toBe(false);
    expect(reply.error).toContain("loses 3 open lines");
    expect(s.state.spec).toBe(BAKERY);
  });

  test("mt#6189: `spec: true` beside `specContent` saves like `specContent` alone", async () => {
    const s = buildSetup();
    const added = `${BAKERY}\nOne more note.\n`;
    const reply = await s.edit({ spec: true, specContent: added });

    expect(reply.success).toBe(true);
    expect(s.state.spec).toBe(added);
  });

  test("is refused, names the line, and saves nothing", async () => {
    const s = buildSetup();
    const reply = await s.edit({ specContent: REWRITTEN });

    expect(reply.success).toBe(false);
    expect(reply.error).toContain(LIST_TEXT);
    expect(reply.error).toContain("accounting");
    expect(idFor(reply, LIST_TEXT)).toMatch(/^[0-9a-f]{4}$/);
    expect(s.state.spec).toBe(BAKERY);
  });

  test("passes on the second try, and the entry stands in the saved text", async () => {
    const s = buildSetup();
    const id = idFor(await s.edit({ specContent: REWRITTEN }), LIST_TEXT);

    const reply = await s.edit({
      specContent: REWRITTEN,
      accounting: { [id]: "dropped: the shelf printer was sold" },
    });

    expect(reply.success).toBe(true);
    expect(s.state.spec).toContain("## Removed from the plan");
    expect(s.state.spec).toContain(`[${id}] dropped, 2026-03-10`);
    expect(s.state.spec).toContain(LIST_TEXT);
    expect(s.state.spec).toContain("the shelf printer was sold");
    expect(s.state.spec).not.toContain(LIST_LINE);
  });

  test("a later replacement that leaves the section out gets it back", async () => {
    const s = buildSetup();
    const id = idFor(await s.edit({ specContent: REWRITTEN }), LIST_TEXT);
    await s.edit({ specContent: REWRITTEN, accounting: { [id]: "dropped: printer sold" } });

    const reply = await s.edit({ specContent: `${REWRITTEN}\n## Notes\n\nMeasured on Tuesday.\n` });

    expect(reply.success).toBe(true);
    expect(s.state.spec).toContain("Measured on Tuesday.");
    expect(s.state.spec).toContain(`[${id}] dropped, 2026-03-10`);
  });
});

describe("a block on top that replaces the older criteria (tasks.spec.patch)", () => {
  const HEADING = "## Current scope (read this first, it replaces the older criteria)";
  const content = `${HEADING}\n\nOnly the opening hours.\n\n// ... existing code ...`;

  test("is refused and saves nothing", async () => {
    const s = buildSetup();
    const reply = await s.patch({ content });

    expect(reply.success).toBe(false);
    expect(reply.error).toContain("Current scope");
    expect(s.state.spec).toBe(BAKERY);
  });

  test("its dry run says that the real call would be refused, and saves nothing", async () => {
    const s = buildSetup();
    const reply = await s.patch({ content, dryRun: true });

    expect(reply.success).toBe(true);
    expect(reply.dryRun).toBe(true);
    expect(String(reply.wouldBeRefused)).toContain("Current scope");
    expect(s.state.spec).toBe(BAKERY);
  });

  test("its dry run says nothing of the kind for an ordinary patch", async () => {
    const s = buildSetup();
    const reply = await s.patch({
      content: "// ... existing code ...\n## Notes\n\nSeen on Monday.\n",
      dryRun: true,
    });

    expect(reply.success).toBe(true);
    expect(reply.wouldBeRefused).toBeUndefined();
  });

  test("the date of an entry is the local date of the machine, not the UTC date", async () => {
    // 12:00 UTC on the 10th is 02:00 on the 11th on Kiritimati.
    const now = onLocalDay("2026-03-10T12:00:00Z", 2026, 3, 11);
    expect(now.toISOString().slice(0, 10)).toBe("2026-03-10");
    const s = buildSetup({ now });
    const id = idFor(await s.patch({ content }), "Current scope");
    await s.patch({ content, accounting: { [id]: "kept" } });
    expect(s.state.spec).toContain(`[${id}] kept, 2026-03-11`);
  });

  test("passes with an entry for the block, which stands in the saved text", async () => {
    const s = buildSetup();
    const id = idFor(await s.patch({ content }), "Current scope");

    const reply = await s.patch({ content, accounting: { [id]: "kept" } });

    expect(reply.success).toBe(true);
    expect(s.state.spec.startsWith(HEADING)).toBe(true);
    expect(s.state.spec).toContain(`[${id}] kept, 2026-03-10`);
  });
});

describe("a section that parks the task (tasks.spec.patch)", () => {
  const content = "// ... existing code ...\n\n## Decision after the review: parked\n\nNot now.\n";

  test("is refused, then passes with a reason", async () => {
    const s = buildSetup();
    const refused = await s.patch({ content });
    expect(refused.success).toBe(false);
    expect(s.state.spec).toBe(BAKERY);

    const id = idFor(refused, "parked");
    const reply = await s.patch({
      content,
      accounting: { [id]: "dropped: waits until the oven is replaced" },
    });

    expect(reply.success).toBe(true);
    expect(s.state.spec).toContain("## Decision after the review: parked");
    expect(s.state.spec).toContain("waits until the oven is replaced");
  });
});

describe("one criterion taken out (tasks.spec.search_replace)", () => {
  const args = { search: `${LIST_LINE}\n`, replace: "" };
  const open: Task = { id: "mt#7", title: "Printer", status: "TODO" };
  const finished: Task = { id: "mt#8", title: "Old printer", status: "DONE" };

  test("is refused, then passes when it moved to an open task", async () => {
    const s = buildSetup({ others: [open, finished] });
    const refused = await s.searchReplace(args);
    expect(refused.success).toBe(false);
    expect(s.state.spec).toBe(BAKERY);

    const id = idFor(refused, LIST_TEXT);
    const reply = await s.searchReplace({ ...args, accounting: { [id]: "moved: mt#7" } });

    expect(reply.success).toBe(true);
    expect(s.state.spec).toContain(`[${id}] moved to mt#7, 2026-03-10`);
  });

  test("a move to a finished or unknown task is refused", async () => {
    const s = buildSetup({ others: [open, finished] });
    const id = idFor(await s.searchReplace(args), LIST_TEXT);

    const toFinished = await s.searchReplace({ ...args, accounting: { [id]: "moved: mt#8" } });
    const toNowhere = await s.searchReplace({ ...args, accounting: { [id]: "moved: mt#999" } });

    expect(toFinished.success).toBe(false);
    expect(toFinished.error).toContain("mt#8");
    expect(toNowhere.success).toBe(false);
    expect(toNowhere.error).toContain("mt#999");
    expect(s.state.spec).toBe(BAKERY);
  });

  test("an entry without a reason is refused", async () => {
    const s = buildSetup();
    const id = idFor(await s.searchReplace(args), LIST_TEXT);

    const reply = await s.searchReplace({ ...args, accounting: { [id]: "dropped:" } });

    expect(reply.success).toBe(false);
    expect(s.state.spec).toBe(BAKERY);
  });
});

const OPEN_ORDER = "- [ ] An order placed";
const TICKED_ORDER = "- [x] An order placed";

describe("ordinary work is not asked about", () => {
  const TICKED = BAKERY.replace(OPEN_ORDER, TICKED_ORDER);
  const WITH_NOTE = `${BAKERY}\n## Notes\n\nThe list printed in 3 s.\n`;
  const WITH_NEW = BAKERY.replace(LIST_LINE, `${LIST_LINE}\n- [ ] The list names the day.`);
  const TYPO_FIXED = BAKERY.replace("sorted by shelf", "sorted by shelves");
  const TICKED_GONE = BAKERY.replace("- [x] The page shows the opening hours.\n", "");

  for (const [name, text] of [
    ["a tick", TICKED],
    ["a note", WITH_NOTE],
    ["a new criterion", WITH_NEW],
    ["a typo", TYPO_FIXED],
    ["removing a ticked line", TICKED_GONE],
  ] as const) {
    test(`${name} passes through tasks.edit without the new parameter`, async () => {
      const s = buildSetup();
      const reply = await s.edit({ specContent: text });
      expect(reply.success).toBe(true);
      expect(s.state.spec).toBe(text);
    });
  }

  test("a tick passes through tasks.spec.search_replace", async () => {
    const s = buildSetup();
    const reply = await s.searchReplace({
      search: OPEN_ORDER,
      replace: TICKED_ORDER,
    });
    expect(reply.success).toBe(true);
    expect(s.state.spec).toBe(TICKED);
  });

  test("a note passes through tasks.spec.patch", async () => {
    const s = buildSetup();
    const reply = await s.patch({
      content: "// ... existing code ...\n\n## Notes\n\nThe list printed in 3 s.\n",
    });
    expect(reply.success).toBe(true);
    expect(s.state.spec).toContain("The list printed in 3 s.");
  });

  test("a rewording passes, and the result names the old and the new line", async () => {
    const s = buildSetup();
    const next = "The baker gets one printed list per morning, sorted by shelf and by tray.";
    const reply = await s.searchReplace({ search: LIST_TEXT, replace: next });

    expect(reply.success).toBe(true);
    expect(reply.reworded).toEqual([{ from: LIST_TEXT, to: next }]);
  });
});

describe("two edits at the same time", () => {
  const DAY_LINE = "- [ ] The list names the day.";
  const addCriterion = (state: { spec: string }) => {
    state.spec = state.spec.replace(LIST_LINE, `${LIST_LINE}\n${DAY_LINE}`);
  };
  const tick = { search: OPEN_ORDER, replace: TICKED_ORDER };

  const addNote = (state: { spec: string }) => {
    state.spec = `${state.spec}\n## Notes\n\nSeen on Monday.\n`;
  };

  test("search_replace is applied again to the text that is really there", async () => {
    for (const when of ["afterFirstRead", "beforeFirstReplace"] as const) {
      const s = buildSetup({ [when]: addCriterion });

      const reply = await s.searchReplace(tick);

      expect(reply.success).toBe(true);
      expect(s.state.spec).toContain(DAY_LINE);
      expect(s.state.spec).toContain(TICKED_ORDER);
    }
  });

  test("search_replace keeps a note the other writer added", async () => {
    const s = buildSetup({ beforeFirstReplace: addNote });

    const reply = await s.searchReplace(tick);

    expect(reply.success).toBe(true);
    expect(s.state.spec).toContain("Seen on Monday.");
    expect(s.state.spec).toContain(TICKED_ORDER);
  });

  test("a full replacement is not written over a text that changed meanwhile", async () => {
    const s = buildSetup({ beforeFirstReplace: addNote });

    const reply = await s.edit({ specContent: BAKERY.replace(OPEN_ORDER, TICKED_ORDER) });

    expect(reply.success).toBe(false);
    expect(reply.error).toContain("has changed");
    expect(s.state.spec).toContain("Seen on Monday.");
    expect(s.state.spec).not.toContain(TICKED_ORDER);
  });

  test("a patch is not written over a text that changed meanwhile", async () => {
    const s = buildSetup({ beforeFirstReplace: addNote });

    const reply = await s.patch({
      instructions: "add a section",
      content: "// ... existing code ...\n## Later\n\nMore.\n",
    });

    expect(reply.success).toBe(false);
    expect(reply.error).toContain("has changed");
    expect(s.state.spec).not.toContain("## Later");
  });
});

describe("what tasks.edit reports", () => {
  const REWRITTEN = BAKERY.replace(`${LIST_LINE}\n`, "");

  test("the saved text, entries included", async () => {
    const s = buildSetup();
    const refusal = await s.edit({ specContent: REWRITTEN });
    const reply = await s.edit({
      specContent: REWRITTEN,
      accounting: { [idFor(refusal, LIST_TEXT)]: "dropped: the list is digital now" },
    });

    expect(reply.success).toBe(true);
    expect((reply.updates as { spec: string }).spec).toBe(s.state.spec);
    expect(s.state.spec).toContain("## Removed from the plan");
  });

  test("its dry run says that the edit would be refused", async () => {
    const s = buildSetup();
    const reply = await s.edit({ specContent: REWRITTEN, execute: false });

    expect(reply.success).toBe(true);
    expect(String(reply.wouldBeRefused)).toContain(LIST_TEXT);
    expect(s.state.spec).toBe(BAKERY);
  });

  test("its dry run says nothing of the kind for an ordinary edit", async () => {
    const s = buildSetup();
    const reply = await s.edit({ specContent: `${BAKERY}\nA note.\n`, execute: false });

    expect(reply.wouldBeRefused).toBeUndefined();
  });
});

describe("a draft", () => {
  const REWRITTEN = BAKERY.replace(`${LIST_LINE}\n`, "");

  test("is not asked about while the task is under two hours old and still TODO", async () => {
    const s = buildSetup({ status: "TODO", createdAt: AN_HOUR_AGO });
    expect((await s.edit({ specContent: REWRITTEN })).success).toBe(true);
    expect(s.state.spec).toBe(REWRITTEN);
  });

  test("is asked about once the task is READY, however young", async () => {
    const s = buildSetup({ status: "READY", createdAt: AN_HOUR_AGO });
    expect((await s.edit({ specContent: REWRITTEN })).success).toBe(false);
    expect(s.state.spec).toBe(BAKERY);
  });

  test("is asked about after two hours, even in PLANNING", async () => {
    const s = buildSetup({ status: "PLANNING", createdAt: DAYS_AGO });
    expect((await s.edit({ specContent: REWRITTEN })).success).toBe(false);
  });
});
