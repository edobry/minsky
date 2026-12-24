/**
 * mt#6316: what the file-edit and spec-patch tools say when the fast-apply
 * provider cannot be used.
 *
 * The provider is stubbed at the AI SDK call, so the real path runs from there:
 * the completion service, its error transform, `applyEditPattern` and, for the
 * spec patch, the tool handler.
 */
import { describe, test, expect } from "bun:test";
import { APICallError } from "ai";
import type { CommandMapper } from "../../mcp/command-mapper";
import { applyEditPattern } from "@minsky/domain/ai/edit-pattern-service";
import type { AICompletionServiceDeps } from "@minsky/domain/ai/completion-service";
import type { Configuration } from "@minsky/domain/configuration/schemas/index";
import { AIProviderError } from "@minsky/domain/ai/types";
import { toEditProviderUnavailableError } from "@minsky/domain/ai/edit-provider-unavailable";
import { generateSubagentPrompt } from "@minsky/domain/session/prompt-generation";
import { registerSessionEditTools } from "./session-edit-tools";
import { registerTaskEditTools, TASK_SPEC_PATCH_DESCRIPTION } from "./task-edit-tools";

const SPEC = "## Summary\n\nThe bakery page takes orders.\n\n## Scope\n\nOrders only.\n";
/** Changes an existing line, so it is none of the shapes that skip the model. */
const EDIT =
  "// ... existing code ...\nThe bakery page takes morning orders.\n// ... existing code ...";
const MASKED_COMMAND = "minsky config credentials add morph";
const MASKED_FORM = "cockpit credentials form";
/** mt#6379: the old text put the key on the command line. */
const KEY_AS_ARGUMENT = /config set|<key>|--token/;

function expectMaskedWayOnly(text: string | undefined): void {
  expect(text).toContain(MASKED_COMMAND);
  expect(text).toContain(MASKED_FORM);
  expect(text).not.toMatch(KEY_AS_ARGUMENT);
}

function configWithMorph(apiKey?: string): Configuration {
  return {
    ai: { providers: { morph: { enabled: true, ...(apiKey ? { apiKey } : {}) } } },
  } as unknown as Configuration;
}

function providerAnswering(statusCode: number) {
  const calls: number[] = [];
  const generateText = (async () => {
    calls.push(statusCode);
    throw new APICallError({
      message: "made-up provider text",
      url: "https://provider.invalid/v1/chat/completions",
      requestBodyValues: {},
      statusCode,
      isRetryable: false,
    });
  }) as unknown as AICompletionServiceDeps["generateText"];
  return { calls, completion: { generateText } };
}

async function messageOf(promise: Promise<unknown>): Promise<{ message: string; cause: unknown }> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof Error) return { message: error.message, cause: error.cause };
    throw error;
  }
  throw new Error("expected the call to fail");
}

function fileEdit(config: Configuration, completion: Partial<AICompletionServiceDeps>) {
  return messageOf(applyEditPattern(SPEC, EDIT, undefined, { config, completion }));
}

interface Reply {
  success?: boolean;
  error?: string;
}
type Handler = (args: Record<string, unknown>) => Promise<Reply>;

async function specPatch(
  config: Configuration,
  completion: Partial<AICompletionServiceDeps>
): Promise<Reply> {
  const task = { id: "mt#1", title: "Bakery orders", status: "READY", spec: SPEC };
  const taskService = {
    listTasks: async () => [task],
    getTask: async () => task,
    getTaskStatus: async () => task.status,
    getTaskSpecContent: async () => ({ task, specPath: "", content: SPEC }),
    getWorkspacePath: () => "/fake/workspace",
    listBackends: () => [],
  };
  const container = {
    has: (key: string) => key === "persistence" || key === "taskService",
    get: (key: string) => (key === "taskService" ? taskService : {}),
  } as unknown as Parameters<typeof registerTaskEditTools>[1];
  const handlers = new Map<string, () => Promise<Handler>>();
  const mapper = {
    addCommand: (command: { name: string; getHandler: () => Promise<Handler> }) =>
      handlers.set(command.name, command.getHandler),
  } as unknown as CommandMapper;

  registerTaskEditTools(mapper, container, { editDependencies: { config, completion } });

  const getHandler = handlers.get("tasks.spec.patch");
  if (!getHandler) throw new Error("tasks.spec.patch was not registered");
  return (await getHandler())({ taskId: task.id, content: EDIT });
}

describe.each([401, 403])("the provider answers %i", (status) => {
  const refused = `The morph provider refused Minsky's API key (HTTP ${status})`;

  test("a file edit names the provider, the masked way and the two file tools", async () => {
    const { completion } = providerAnswering(status);
    const { message, cause } = await fileEdit(configWithMorph("made-up"), completion);

    expect(message).toContain(refused);
    expectMaskedWayOnly(message);
    expect(message).toContain("session_search_replace");
    expect(message).toContain("session_write_file");
    expect(message).not.toContain("made-up");
    expect(cause).toBeInstanceOf(Error);
    // The CLI cuts an error at 300 characters, its own prefix included.
    expect(`Failed to edit file: ${message}`.length).toBeLessThanOrEqual(300);
  });

  test("a spec patch names the shapes and the tool that still work", async () => {
    const { completion } = providerAnswering(status);
    const reply = await specPatch(configWithMorph("made-up"), completion);

    expect(reply.success).toBe(false);
    expect(reply.error).toContain(refused);
    expectMaskedWayOnly(reply.error);
    expect(reply.error).toContain("append");
    expect(reply.error).toContain("prepend");
    expect(reply.error).toContain("anchored");
    expect(reply.error).toContain("tasks_spec_search_replace");
    expect(reply.error).not.toContain("session_write_file");
  });
});

describe("no key is configured", () => {
  const missing = "Minsky has no API key for the morph provider";

  test("a file edit says so without calling the provider", async () => {
    const { calls, completion } = providerAnswering(401);
    const { message } = await fileEdit(configWithMorph(), completion);

    expect(message).toContain(missing);
    expectMaskedWayOnly(message);
    expect(message).toContain("session_search_replace");
    expect(calls).toHaveLength(0);
  });

  test("a spec patch says so without calling the provider", async () => {
    const { calls, completion } = providerAnswering(401);
    const reply = await specPatch(configWithMorph(), completion);

    expect(reply.error).toContain(missing);
    expect(reply.error).toContain("tasks_spec_search_replace");
    expect(calls).toHaveLength(0);
  });
});

describe("the texts a worker reads before calling (mt#6379)", () => {
  test("both tool descriptions name the masked way and no key argument", () => {
    const descriptions = new Map<string, string>();
    const mapper = {
      addCommand: (command: { name: string; description: string }) =>
        descriptions.set(command.name, command.description),
    } as unknown as CommandMapper;
    registerSessionEditTools(mapper);

    expectMaskedWayOnly(descriptions.get("session.edit_file"));
    expectMaskedWayOnly(TASK_SPEC_PATCH_DESCRIPTION);
  });

  test("the worker prompt names the masked way and no key argument", () => {
    const { prompt } = generateSubagentPrompt({
      sessionDir: "/fake/workspace",
      sessionId: "made-up-session",
      taskId: "1",
      instructions: "Count the loaves.",
      harness: "claude-code",
      type: "implementation",
    });

    expectMaskedWayOnly(prompt);
  });
});

describe("the edit provider has no masked way in", () => {
  test("the error says so instead of naming a command that would refuse it", () => {
    // mt#6390: was "openai", which has a credential provider now.
    const refusal = new AIProviderError("made-up", "voyage", "PROVIDER_NOT_CONFIGURED");
    const message = toEditProviderUnavailableError(refusal, "voyage", "file-edit")?.message;

    expect(message).toContain("Minsky has no API key for the voyage provider");
    expect(message).not.toContain("credentials add");
    expect(message).not.toMatch(KEY_AS_ARGUMENT);
  });
});

describe("the provider answers 500", () => {
  const unchanged = "AI completion failed: morph provider error (HTTP 500)";

  test("a file edit keeps its message", async () => {
    const { completion } = providerAnswering(500);
    const { message } = await fileEdit(configWithMorph("made-up"), completion);

    expect(message).toBe(unchanged);
  });

  test("a spec patch keeps its message", async () => {
    const { completion } = providerAnswering(500);
    const reply = await specPatch(configWithMorph("made-up"), completion);

    expect(reply.error).toBe(unchanged);
  });
});
