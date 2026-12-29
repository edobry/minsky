import { describe, expect, test } from "bun:test";
import { z } from "zod";
import type { AskRepository } from "@minsky/domain/ask/repository";
import {
  MapLruStrikeTracker,
  type StrikeKey,
  type StrikeTracker,
} from "@minsky/domain/ask/strike-tracker";
import { CommandMapper } from "../../mcp/command-mapper";
import type { MinskyMCPServer, ToolDefinition } from "../../mcp/server";
import { CommandCategory, type SharedCommand } from "../shared/command-registry";
import { registerSharedCommandsWithMcp } from "./shared-command-integration";

const sample = {
  assignmentId: "fixture-brief",
  type: "fixture-kind",
  instructions: "fixture-start\r\nCafe\u0301\r\n",
  model: "fixture-choice",
  workerCatalog: "fixture-rows",
};
const names = [
  "session.prepare_public_review",
  "session.prepare_public_codex_review",
  "session_prepare_public_review",
  "session_prepare_public_codex_review",
];
const invalid = "Invalid public review input";
const failure = "Public review preparation failed";
const output = { text: "fixture-response" };

type Options = {
  validate?: SharedCommand["validate"];
  execute?: SharedCommand["execute"];
  instructions?: z.ZodType;
  integrated?: boolean;
  failNotification?: boolean;
  caller?: () => "a" | "b" | undefined;
  view?: (value: unknown) => unknown;
};
type Registration = Parameters<CommandMapper["addCommand"]>[0];

function fixture(id: string, options: Options = {}) {
  const calls: unknown[] = [];
  const diagnostics: unknown[] = [];
  const strikes: StrikeKey[] = [];
  const notices: Record<string, unknown>[] = [];
  const events = (...args: unknown[]) => {
    diagnostics.push(args);
  };
  const executionLog = { debug: events, error: events, warn: events };
  const command: SharedCommand = {
    id,
    category: CommandCategory.SESSION,
    name: id,
    description: "Invented reader",
    requiresSetup: false,
    parameters: Object.fromEntries(
      Object.keys(sample).map((key) => [
        key,
        {
          schema:
            key === "instructions" && options.instructions ? options.instructions : z.string(),
          required: true,
        },
      ])
    ),
    validate: options.validate,
    execute:
      options.execute ??
      (async (args, ctx) => {
        calls.push({ args, signal: ctx.callSignal, debug: ctx.debug });
        return output;
      }),
  };
  function observe(tracker: StrikeTracker): StrikeTracker {
    return {
      recordSuccess(task, tool) {
        events(task, tool);
        tracker.recordSuccess(task, tool);
      },
      recordError(key, err) {
        strikes.push(key);
        events(key, err);
        return tracker.recordError(key, err);
      },
    };
  }
  const callers = { a: observe(new MapLruStrikeTracker()), b: observe(new MapLruStrikeTracker()) };
  const registrations: Registration[] = [];
  const tools: ToolDefinition[] = [];
  const mapper = options.integrated
    ? new CommandMapper(
        { addTool: (tool: ToolDefinition) => tools.push(tool) } as unknown as MinskyMCPServer,
        undefined,
        executionLog
      )
    : ({
        addCommand: (item: Registration) => registrations.push(item),
      } as unknown as CommandMapper);
  registerSharedCommandsWithMcp(mapper, {
    categories: [command.category],
    registry: { getCommandsByCategory: () => [command] },
    executionLog,
    debugContextLog: events,
    strikeTracker: observe(new MapLruStrikeTracker()),
    // These fixtures model one trusted caller unless a test selects another or no binding.
    publicReviewStrikes: () => {
      const scope = options.caller ? options.caller() : "a";
      return scope ? callers[scope] : undefined;
    },
    commandOverrides: options.view
      ? { [id]: { modelView: { description: "Alternate view", project: options.view } } }
      : undefined,
    askRepository: {
      async create(notice: Record<string, unknown>) {
        notices.push(notice);
        events(notice);
        if (options.failNotification) throw new Error("fixture-notification");
      },
    } as unknown as AskRepository,
  });
  const run = async (input: Record<string, unknown>, signal?: AbortSignal) => {
    if (options.integrated) {
      const mapped = tools[0]?.handler;
      if (!mapped) throw new Error("Missing mapper");
      return mapped(input, undefined, undefined, signal);
    }
    const handler = registrations[0]?.handler;
    if (!handler) throw new Error("Missing command");
    return handler(input, undefined, undefined, undefined, signal);
  };
  return { run, calls, diagnostics, strikes, notices };
}

function expectOmitted(diagnostics: unknown[]) {
  const text = Bun.inspect(diagnostics, { depth: 30 });
  expect(text).not.toContain("fixture-");
  for (const key of Object.keys(sample)) expect(text).not.toContain(key);
}

for (const name of names) {
  describe(name, () => {
    test("forwards the original five strings, with no diagnostic copy", async () => {
      const { run, calls, diagnostics } = fixture(name);
      const { signal } = new AbortController();
      expect(await run(sample, signal)).toBe(output);
      expect(calls).toEqual([{ args: sample, signal, debug: false }]);
      expect(diagnostics.length).toBeGreaterThan(0);
      expectOmitted(diagnostics);
    });

    test("rejects unknown fields before stripping, debug, validation or attribution", async () => {
      const validated: unknown[] = [];
      const { run, calls, diagnostics, strikes, notices } = fixture(name, {
        validate: async (args) => {
          validated.push(args);
        },
      });
      for (const selector of ["task", "session", "project", "json", "debug", "fixture-other"]) {
        await expect(run({ ...sample, [selector]: "fixture-selector" })).rejects.toThrow(invalid);
      }
      const { type, ...missing } = sample;
      for (const input of [
        missing,
        { ...missing, TYPE: type },
        { ...sample, model: { nested: type } },
      ]) {
        await expect(run(input)).rejects.toThrow(invalid);
      }
      expect(validated).toHaveLength(0);
      expect(calls).toHaveLength(0);
      expect(strikes).toHaveLength(9);
      expect(strikes.every((s) => s.taskId === "unknown")).toBe(true);
      expect(notices).toHaveLength(1);
      expect(notices[0]?.parentTaskId).toBeUndefined();
      expect(notices[0]?.parentSessionId).toBeUndefined();
      expectOmitted(diagnostics);
    });

    test("keeps schema rejection and refuses any text transformation", async () => {
      for (const schema of [z.string().trim(), z.string().refine(() => false, "fixture-schema")]) {
        const { run, diagnostics, calls } = fixture(name, { instructions: schema });
        await expect(run(sample)).rejects.toThrow(invalid);
        expect(calls).toHaveLength(0);
        expectOmitted(diagnostics);
      }
    });

    test("reports only the failure category through the tracker and notification", async () => {
      const nested = new Error("fixture-secret", { cause: new Error("fixture-cause") });
      nested.stack = "fixture-stack";
      for (const source of [nested, "fixture-string", { message: "fixture-object" }]) {
        const fail = async () => {
          throw source;
        };
        const { run, diagnostics, notices, strikes } = fixture(name, {
          execute: fail,
          failNotification: true,
        });
        for (let i = 0; i < 2; i++) {
          const error = await run(sample).catch((err: unknown) => err);
          expect(error).toBeInstanceOf(Error);
          expect((error as Error).message).toBe(failure);
          expect((error as Error).cause).toBeUndefined();
          expectOmitted([error, (error as Error).stack]);
        }
        expect(strikes.map((s) => s.errorSignature)).toEqual([failure, failure]);
        expect(notices).toHaveLength(1);
        expectOmitted(diagnostics);
      }
    });

    test("protects a shared validation failure through both real layers", async () => {
      const { run, diagnostics, calls, strikes } = fixture(name, {
        integrated: true,
        validate: async () => {
          throw new Error("fixture-validation");
        },
      });
      await expect(run(sample)).rejects.toThrow(invalid);
      expect(calls).toHaveLength(0);
      expect(strikes).toHaveLength(1);
      expectOmitted(diagnostics);
    });

    test("cancellation in validation prevents execution without disclosing the reason", async () => {
      const controller = new AbortController();
      const { run, calls, diagnostics } = fixture(name, {
        validate: async () => controller.abort(new Error("fixture-cancel")),
      });
      const error = await run(sample, controller.signal).catch((err: unknown) => err);
      expect(error).toMatchObject({ name: "AbortError" });
      expect(calls).toHaveLength(0);
      expectOmitted([...diagnostics, error]);
    });
  });
}

test("an ordinary lookalike retains debug, transformation and task attribution", async () => {
  const name = "session.prepare_public_review_extra";
  const { run, calls, diagnostics } = fixture(name, { instructions: z.string().trim() });
  expect(await run({ ...sample, debug: "true" })).toBe(output);
  expect(calls).toEqual([
    {
      args: { ...sample, instructions: sample.instructions.trim() },
      signal: undefined,
      debug: true,
    },
  ]);
  expect(Bun.inspect(diagnostics, { depth: 12 })).toContain(sample.assignmentId);
  const error = new Error("fixture-ordinary");
  const other = fixture(name, {
    execute: async () => {
      throw error;
    },
  });
  await expect(other.run({ ...sample, task: "fixture-task" })).rejects.toBe(error);
  expect(other.strikes[0]?.taskId).toBe("fixture-task");
});

test("one failure per caller does not trigger a repeated-failure notification", async () => {
  let caller: "a" | "b" = "a";
  const { run, strikes, notices, diagnostics } = fixture("session.prepare_public_review", {
    integrated: true,
    caller: () => caller,
    execute: async () => {
      throw new Error("fixture-first");
    },
  });
  await expect(run(sample)).rejects.toThrow(failure);
  caller = "b";
  await expect(run(sample)).rejects.toThrow(failure);
  expect(strikes).toHaveLength(2);
  expect(notices).toHaveLength(0);
  caller = "a";
  await expect(run(sample)).rejects.toThrow(failure);
  expect(notices).toHaveLength(1);
  expectOmitted(diagnostics);
});

test("another caller's success cannot clear the first caller's strikes", async () => {
  let caller: "a" | "b" = "a";
  const { run, notices, diagnostics } = fixture("session_prepare_public_codex_review", {
    caller: () => caller,
    execute: async () => {
      if (caller === "a") throw new Error("fixture-failure");
      return output;
    },
  });
  await expect(run(sample)).rejects.toThrow(failure);
  caller = "b";
  expect(await run(sample)).toBe(output);
  caller = "a";
  await expect(run(sample)).rejects.toThrow(failure);
  expect(notices).toHaveLength(1);
  expectOmitted(diagnostics);
});

test("an unbound caller neither increments nor resets a shared counter", async () => {
  const { run, notices, strikes, diagnostics } = fixture("session_prepare_public_review", {
    caller: () => undefined,
  });
  const spoof = { ...sample, task: "fixture-spoof" };
  await expect(run(spoof)).rejects.toThrow(invalid);
  await expect(run(spoof)).rejects.toThrow(invalid);
  expect(await run(sample)).toBe(output);
  expect(strikes).toHaveLength(0);
  expect(notices).toHaveLength(0);
  expect(Bun.inspect(diagnostics)).not.toContain("unknown");
  expectOmitted(diagnostics);
});

test("a configured view leaves a valid five-field packet untouched", async () => {
  let projections = 0;
  const { run, calls, diagnostics } = fixture("session.prepare_public_codex_review", {
    integrated: true,
    view: () => {
      projections++;
      return {};
    },
  });
  expect(await run(sample)).toBe(output);
  expect(calls).toEqual([{ args: sample, signal: undefined, debug: false }]);
  expect(projections).toBe(0);
  expectOmitted(diagnostics);
});
