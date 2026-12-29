import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { CommandMapper } from "./command-mapper";
import type { MinskyMCPServer, ToolDefinition } from "./server";

const names = [
  "session.prepare_public_review",
  "session.prepare_public_codex_review",
  "session_prepare_public_review",
  "session_prepare_public_codex_review",
];
const request = {
  assignmentId: "marker-one",
  type: "marker-two",
  instructions: "marker-three\r\nCafe\u0301",
  model: "marker-four",
  workerCatalog: "marker-five",
};
const schema = z.object({
  assignmentId: z.string(),
  type: z.string(),
  instructions: z.string(),
  model: z.string(),
  workerCatalog: z.string(),
});
const reply = { prepared: "marker-result" };
const invalid = "Invalid public review input";
const failed = "Public review preparation failed";

async function mapped(name: string, lazy: boolean, failure?: () => never) {
  const tools: ToolDefinition[] = [];
  const events: unknown[] = [];
  const calls: unknown[] = [];
  const collect = (...args: unknown[]) => {
    events.push(args);
  };
  const mapper = new CommandMapper(
    { addTool: (tool: ToolDefinition) => tools.push(tool) } as unknown as MinskyMCPServer,
    undefined,
    { debug: collect, error: collect }
  );
  const handler: NonNullable<Parameters<CommandMapper["addCommand"]>[0]["handler"]> = async (
    args,
    _context,
    _progress,
    _client,
    signal
  ) => {
    calls.push({ args, signal });
    if (failure) failure();
    return reply;
  };
  mapper.addCommand({
    name,
    description: "Fixture",
    parameters: schema,
    ...(lazy ? { getHandler: async () => handler } : { handler }),
  });
  const tool = tools[0];
  const run = tool?.handler ?? (await tool?.getHandler?.());
  if (!run) throw new Error("Missing mapped handler");
  return { run, events, calls };
}

function expectNoInput(events: unknown[]) {
  const printed = Bun.inspect(events, { depth: 20 });
  expect(printed).not.toContain("marker-");
  for (const key of Object.keys(request)) expect(printed).not.toContain(key);
}

for (const name of names) {
  for (const lazy of [false, true]) {
    describe(name + (lazy ? " lazy" : " eager"), () => {
      test("delivers both original calls without recording fields or result text", async () => {
        const { run, events, calls } = await mapped(name, lazy);
        const { signal } = new AbortController();
        const second = { ...request, instructions: "marker-next\r\n" };
        expect(await run(request, undefined, undefined, signal)).toBe(reply);
        expect(await run(second)).toBe(reply);
        expect(calls).toEqual([
          { args: request, signal },
          { args: second, signal: undefined },
        ]);
        expect(events.length).toBeGreaterThan(0);
        expectNoInput(events);
      });

      test("refuses bad keys and values before a handler or diagnostic can see them", async () => {
        const { run, events, calls } = await mapped(name, lazy);
        const { model, ...missing } = request;
        let getterCalls = 0;
        const accessor = Object.defineProperty({ ...missing }, "model", {
          enumerable: true,
          get() {
            getterCalls++;
            return model;
          },
        });
        for (const input of [
          missing,
          { ...missing, Model: model },
          { ...request, model: { key: model } },
          { ...request, type: 9 },
          { ...request, "marker-unknown": model },
          { ...request, debug: true },
          { ...request, json: false },
          { ...request, [Symbol("marker-symbol")]: model },
          Object.defineProperty({ ...request }, "marker-hidden", { value: model }),
          Object.assign(Object.create({ model }), missing),
          accessor,
        ]) {
          await expect(run(input)).rejects.toThrow(invalid);
        }
        expect(getterCalls).toBe(0);
        expect(calls).toHaveLength(0);
        expectNoInput(events);
      });

      test("replaces the original error, its cause and non-Error throws", async () => {
        for (const thrown of [
          new Error("marker-error", { cause: new Error("marker-cause") }),
          "marker-string",
        ]) {
          const { run, events, calls } = await mapped(name, lazy, () => {
            throw thrown;
          });
          const error = await run(request).catch((reason: unknown) => reason);
          expect(error).toBeInstanceOf(Error);
          expect((error as Error).message).toBe(failed);
          expect((error as Error).cause).toBeUndefined();
          expect(calls).toHaveLength(1);
          expectNoInput([...events, error, (error as Error).stack]);
        }
      });

      test("preserves cancellation without forwarding its reason", async () => {
        const { run, events, calls } = await mapped(name, lazy);
        const controller = new AbortController();
        controller.abort(new Error("marker-abort"));
        const error = await run(request, undefined, undefined, controller.signal).catch(
          (reason: unknown) => reason
        );
        expect(error).toMatchObject({ name: "AbortError" });
        expect(calls).toHaveLength(0);
        expectNoInput([...events, error]);
      });
    });
  }
}

test("a similarly named command still receives debug and uses the ordinary error path", async () => {
  const name = "session.prepare_public_review_extra";
  const failure = new Error("marker-control");
  const { run, calls, events } = await mapped(name, false, () => {
    throw failure;
  });
  const input = { ...request, debug: true };
  await expect(run(input)).rejects.toBe(failure);
  expect(calls).toEqual([{ args: input, signal: undefined }]);
  expect(Bun.inspect(events, { depth: 12 })).toContain(request.assignmentId);
});

for (const lazy of [false, true]) {
  test(`a punctuation collision keeps its ordinary contract (lazy=${lazy})`, async () => {
    const { run, calls, events } = await mapped("session.prepare_public_review!", lazy);
    const input = { ...request, debug: true };
    expect(await run(input)).toBe(reply);
    expect(calls).toEqual([{ args: input, signal: undefined }]);
    expect(Bun.inspect(events, { depth: 12 })).toContain(request.assignmentId);
  });
}
