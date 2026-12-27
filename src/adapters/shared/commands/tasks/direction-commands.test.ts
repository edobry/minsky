/**
 * The direction lines in the answers of `tasks.get` and `tasks.spec.get`, and the
 * two commands that read a list on purpose (mt#6168). Every text is made up.
 *
 * `tasks.get` and `tasks.spec.get` keep their marks in the process's own memory,
 * so each test here names a conversation of its own.
 */
import { describe, test, expect } from "bun:test";
import { Command } from "commander";
import { FakeTaskService } from "@minsky/domain/tasks/fake-task-service";
import type { TaskGraphService } from "@minsky/domain/tasks/task-graph-service";
import type { Task } from "@minsky/domain/tasks/types";
import { getTasksCustomizations } from "../../../cli/customizations/tasks-customizations";
import { parameterProcessor } from "../../bridges/cli/parameter-processor";
import { normalizeCliParameters } from "../../bridges/parameter-mapper";
import type { CommandExecutionContext, InferParams, SharedCommand } from "../../command-registry";
import { TasksGetCommand } from "./crud-commands";
import {
  createTasksDirectionLinesCommand,
  createTasksDirectionListCommand,
} from "./direction-commands";
import type { DirectionFieldDeps } from "./direction-field";
import { TasksSpecCommand } from "./spec-command";
import { tasksGetParams, tasksSpecParams } from "./task-parameters";
import { collectMcpHiddenParamKeys } from "../../../mcp/shared-command-integration";

// The lines of this list name no day. `tasks.get` and `tasks.spec.get` read the real clock to
// decide whether a day's year is printed, so a day here would make these tests fail when the
// year turns. The day and its year are tested below, with a clock that is passed in.
const LIST = [
  "## Direction (Eugene's words)",
  "",
  "### D1. Boats are painted before they are launched",
  "> paint every boat before it goes into the water",
  "State: decided.",
  "### D2. One ledger for all moorings",
  "> keep a single ledger for the moorings",
  "State: leaning.",
  "Carried by: nobody.",
].join("\n");
const D1 = 'D1 [decided] "paint every boat before it goes into the water"';
const D2 = 'D2 [leaning] "keep a single ledger for the moorings" · nobody carries it';

const umbrella: Task = { id: "mt#100", title: "Harbour", status: "IN-PROGRESS", spec: LIST };
const child: Task = {
  id: "mt#101",
  title: "Paint the dinghies",
  status: "READY",
  spec: "## Summary\n",
};
const loner: Task = { id: "mt#200", title: "Order a ledger", status: "TODO", spec: "## Summary\n" };

const service = () => new FakeTaskService({ initialTasks: [umbrella, child, loner] });
const graph = {
  getAncestors: async (id: string) => (id === "mt#101" ? ["mt#100"] : []),
  listChildren: async () => [],
} as unknown as TaskGraphService;
const brokenGraph = {
  getAncestors: async () => {
    throw new Error("connection lost");
  },
  listChildren: async () => [],
} as unknown as TaskGraphService;

const MCP = { interface: "mcp", format: "json" } as CommandExecutionContext;
type Answer = {
  success: boolean;
  directions?: { home: string | null; lines: string[]; more: number; couldNotLook?: string };
};

describe("tasks.get", () => {
  const get = (taskId: string, callerActorId: string, graphService = graph) =>
    new TasksGetCommand(undefined, () => graphService, service).execute(
      { taskId, json: true, callerActorId } as InferParams<typeof tasksGetParams>,
      MCP
    ) as Promise<Answer>;

  test("the first opening shows the lines, the second in the same conversation does not", async () => {
    const first = await get("mt#101", "conv:get-once");
    expect(first.directions).toEqual({ home: "mt#100", lines: [D2, D1], more: 0 });
    const second = await get("mt#101", "conv:get-once");
    expect(second.success).toBe(true);
    expect("directions" in second).toBe(false);
    // Another conversation has not seen them.
    expect((await get("mt#101", "conv:get-other")).directions?.lines).toEqual([D2, D1]);
  });

  test("a task that serves no recorded direction has no such field", async () => {
    expect("directions" in (await get("mt#200", "conv:get-loner"))).toBe(false);
  });

  test("a list that cannot be read does not fail the command; the field says so", async () => {
    const answer = await get("mt#101", "conv:get-broken", brokenGraph);
    expect(answer.success).toBe(true);
    expect(answer.directions).toMatchObject({ lines: [], couldNotLook: "connection lost" });
  });
});

describe("tasks.spec.get", () => {
  const spec = (callerActorId: string, json = true, graphService = graph) =>
    new TasksSpecCommand(undefined, service, () => graphService).execute(
      { taskId: "mt#101", json, callerActorId } as InferParams<typeof tasksSpecParams>,
      MCP
    );

  describe("reading a complete specification in pages", () => {
    // mt#6596: a bounded read must surface the original long spec without repeating it.
    const caller = "conv:spec-pages";
    const taskId = child.id;
    type PageAnswer = Answer & {
      task: { id: string };
      content: string;
      page: { number: number; total: number; sha256: string };
    };
    const request = (
      body: string,
      page: number,
      opts: { json?: boolean; section?: string; callerActorId?: string } = {}
    ) => {
      const fake = () =>
        new FakeTaskService({ initialTasks: [umbrella, { ...child, spec: body }] });
      const command = new TasksSpecCommand(undefined, fake, () => graph);
      return command.execute(
        { taskId, json: true, callerActorId: caller, page, ...opts } as InferParams<
          typeof tasksSpecParams
        >,
        MCP
      ) as Promise<PageAnswer>;
    };

    test("preserves the entire Unicode text and directions without echoing the spec on every page", async () => {
      const original = `## Summary\n${"a".repeat(4083)}${'🌊水\n"\\\r\t'.repeat(4100)}END\n`;
      const first = await request(original, 1);
      expect(first.directions?.lines).toEqual([D2, D1]);
      expect(first).toHaveProperty("page");
      expect(first.page.total).toBeGreaterThan(1);
      const pieces: string[] = [];
      const digest = new Bun.CryptoHasher("sha256").update(original).digest("hex");
      for (let number = 1; number <= first.page.total; number++) {
        const answer = number === 1 ? first : await request(original, number);
        expect(answer.task.id).toBe(taskId);
        expect(answer.task).not.toHaveProperty("spec");
        expect(answer.page).toEqual({ number, total: first.page.total, sha256: digest });
        expect(Buffer.byteLength(JSON.stringify(answer.content))).toBeLessThanOrEqual(4098);
        expect(answer.content).not.toContain("�");
        if (number > 1) expect(answer).not.toHaveProperty("directions");
        expect(answer.content.length).toBeGreaterThan(0);
        pieces.push(answer.content);
      }
      expect(pieces.join("")).toBe(original);
    });

    test("rejects nonexistent pages, sections and plain text before returning a fragment", async () => {
      const body = "## Summary\nOnly one page.\n";
      const invalid = { callerActorId: "conv:invalid-pages" };
      for (const page of [0, -1, 1.5, 2])
        await expect(request(body, page, invalid)).rejects.toThrow(/page/i);
      await expect(request(body, 1, { ...invalid, json: false })).rejects.toThrow(/json/i);
      await expect(request(body, 1, { ...invalid, section: "Summary" })).rejects.toThrow(
        /section/i
      );
    });
  });

  test("the structured answer carries the lines once per conversation", async () => {
    const first = (await spec("conv:spec-once")) as Answer & { content: string };
    expect(first.content).toBe("## Summary\n");
    expect(first.directions?.lines).toEqual([D2, D1]);
    expect("directions" in ((await spec("conv:spec-once")) as Answer)).toBe(false);
  });

  test("the plain text of a task stays the text alone", async () => {
    expect(await spec("conv:spec-plain", false)).toBe("## Summary\n");
  });

  test("a list that cannot be read does not fail the command", async () => {
    const answer = (await spec("conv:spec-broken", true, brokenGraph)) as Answer;
    expect(answer.directions).toMatchObject({ couldNotLook: "connection lost" });
  });
});

describe("tasks direction lines / list", () => {
  const deps = (): DirectionFieldDeps => ({ taskService: service(), graph });
  const JSON_CTX = { format: "json" } as CommandExecutionContext;
  const TEXT_CTX = { format: "text" } as CommandExecutionContext;

  test("lines --json prints the object the hook reads", async () => {
    const command = createTasksDirectionLinesCommand(deps);
    expect(await command.execute({ taskId: "mt#101", max: 1, json: true }, JSON_CTX)).toEqual({
      home: "mt#100",
      lines: [D2],
      more: 1,
    });
  });

  test("list prints the whole list as text", async () => {
    const command = createTasksDirectionListCommand(deps);
    expect(await command.execute({ taskId: "mt#101", json: false }, TEXT_CTX)).toBe(
      ["Direction list in mt#100:", D2, D1].join("\n")
    );
  });

  test("a task without a home, and a service that is missing, are said in words", async () => {
    const lines = createTasksDirectionLinesCommand(deps);
    expect(await lines.execute({ taskId: "mt#200", max: 5, json: false }, TEXT_CTX)).toBe(
      "mt#200 serves no recorded direction."
    );
    const broken = createTasksDirectionLinesCommand(() => {
      throw new Error("TaskGraphService not available");
    });
    expect(await broken.execute({ taskId: "mt#101", max: 5, json: true }, JSON_CTX)).toEqual({
      home: null,
      lines: [],
      more: 0,
      couldNotLook: "TaskGraphService not available",
    });
  });

  test("both print a day of another year with its year, as the directions field does", async () => {
    const dated: Task = {
      id: "mt#300",
      // No word of the title is in a line, so the lines come newest first.
      title: "Harbour yard",
      status: "IN-PROGRESS",
      spec: [
        "## Direction (Eugene's words)",
        "",
        "### D1. The long shed",
        "> store the boats in the long shed over the winter",
        "— 2025-12-20 08:00 EST, chat harbor-2",
        "### D2. The slipway",
        "> keep the slipway clear until the last boat is out",
        "— 2026-01-10 08:00 EST, chat harbor-3",
      ].join("\n"),
    };
    const datedDeps = (): DirectionFieldDeps => ({
      taskService: new FakeTaskService({ initialTasks: [dated] }),
      graph,
    });
    const clock = () => new Date("2026-06-15T12:00:00Z");
    const expected = [
      'D2 "keep the slipway clear until the last boat is out" — Jan 10',
      'D1 "store the boats in the long shed over the winter" — Dec 20, 2025',
    ];
    const list = createTasksDirectionListCommand(datedDeps, clock);
    expect(await list.execute({ taskId: "mt#300", json: true }, JSON_CTX)).toEqual({
      home: "mt#300",
      lines: expected,
      more: 0,
    });
    const lines = createTasksDirectionLinesCommand(datedDeps, clock);
    expect(await lines.execute({ taskId: "mt#300", max: 5, json: true }, JSON_CTX)).toEqual({
      home: "mt#300",
      lines: expected,
      more: 0,
    });
    // A year later last January's line is no longer this year's.
    const nextYear = createTasksDirectionListCommand(
      datedDeps,
      () => new Date("2027-06-15T12:00:00Z")
    );
    expect(await nextYear.execute({ taskId: "mt#300", json: true }, JSON_CTX)).toMatchObject({
      lines: [
        'D2 "keep the slipway clear until the last boat is out" — Jan 10, 2026',
        'D1 "store the boats in the long shed over the winter" — Dec 20, 2025',
      ],
    });
  });

  test("on the command line the task is given by position", async () => {
    const definition = createTasksDirectionLinesCommand(deps) as unknown as SharedCommand;
    const options = getTasksCustomizations().options.commandOptions?.[definition.id] ?? {};
    const command = new Command(definition.name).exitOverride().configureOutput({
      writeErr: () => undefined,
      writeOut: () => undefined,
    });
    parameterProcessor.setupCommandParameters(command, definition, options);
    expect(command.usage()).toContain("<taskId>");
    let result: unknown;
    command.action(async (...args: unknown[]) => {
      const instance = args[args.length - 1] as Command;
      const raw = parameterProcessor.extractRawParameters(
        definition.parameters,
        instance.opts(),
        args.slice(0, -1),
        definition,
        options
      );
      result = await definition.execute(
        normalizeCliParameters(definition.parameters, raw),
        JSON_CTX
      );
    });
    await command.parseAsync(["mt#101", "--json"], { from: "user" });
    expect(result).toEqual({ home: "mt#100", lines: [D2, D1], more: 0 });
  });
});

describe("the conversation reaches tasks.get and tasks.spec.get", () => {
  test("both declare the server-injected caller id, hidden from the advertised schema", () => {
    // The server injects `callerActorId` for the tools in its set and refuses a parameter a
    // command does not declare: a tool in the set without the declaration would fail on
    // every call. That the server does inject it for both, and that the lines then show once
    // per conversation, is tested through a server in
    // `src/mcp/server-direction-lines-caller.test.ts`.
    expect(collectMcpHiddenParamKeys(tasksGetParams as never)).toEqual(["callerActorId"]);
    expect(collectMcpHiddenParamKeys(tasksSpecParams as never)).toEqual(["callerActorId"]);
  });
});
