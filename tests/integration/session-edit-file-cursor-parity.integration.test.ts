import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { z } from "zod";
import { _resetDefaultLoggerForTests, TEST_LOGGER_SILENCED_FLAG } from "@minsky/shared/logger";
import { DefaultAICompletionService } from "@minsky/domain/ai/completion-service";
import { applyEditPattern } from "@minsky/domain/ai/edit-pattern-service";
import { configurationSchema } from "@minsky/domain/configuration/schemas/index";

// Mock file system for testing
export const mockFiles = new Map<string, string>();

export function createMockFile(sessionId: string, path: string, content: string): void {
  const key = sessionId ? `${sessionId}/${path}` : path;
  mockFiles.set(key, content);
}

export function getMockFile(sessionId: string, path: string): string | undefined {
  const key = sessionId ? `${sessionId}/${path}` : path;
  return mockFiles.get(key);
}

export function resetMockFiles(): void {
  mockFiles.clear();
}

const syntheticKey = "offline-morph-fixture-only";
const localEndpoint = "http://127.0.0.1:1/v1";

function createConfig(baseUrl = localEndpoint) {
  const parsed = configurationSchema.safeParse({
    ai: {
      defaultProvider: "morph",
      providers: { morph: { enabled: true, apiKey: syntheticKey, baseUrl } },
    },
  });
  if (!parsed.success || parsed.data.ai?.providers?.morph?.baseUrl !== baseUrl) {
    throw new Error("Expected an isolated Morph configuration");
  }
  return parsed.data;
}

const morphRequest = z.object({
  model: z.literal("morph-v3-large"),
  messages: z.array(z.object({ role: z.string(), content: z.string() })),
});

const originalBody = `export class Calculator {
  add(a: number, b: number): number {
    return a + b;
  }`;
const originalContent = `${originalBody}\n}`;
const marker = "// ... existing code ...";
const editPattern = `${marker}

  multiply(a: number, b: number): number {
    return a * b;
  }
}`;
const instruction = "Place the new method after the existing add method";
const expectedContent = editPattern.replace(marker, originalBody);

describe.if(!!process.env.RUN_INTEGRATION_TESTS)(
  "session.edit_file Cursor Parity Integration (offline)",
  () => {
    // A provider failure can be logged before applyEditPattern rejects. Keep the harness's
    // Console transports silent for this suite even when DEBUG_TESTS enables other diagnostics.
    const globals = globalThis as Record<string, unknown>;
    let previousSilence: unknown;

    beforeAll(() => {
      previousSilence = globals[TEST_LOGGER_SILENCED_FLAG];
      if (previousSilence !== true) {
        globals[TEST_LOGGER_SILENCED_FLAG] = true;
        _resetDefaultLoggerForTests();
      }
    });

    afterAll(() => {
      if (previousSilence === true) return;
      if (previousSilence === undefined) {
        delete globals[TEST_LOGGER_SILENCED_FLAG];
      } else {
        globals[TEST_LOGGER_SILENCED_FLAG] = previousSilence;
      }
      _resetDefaultLoggerForTests();
    });

    test("should have valid Morph configuration", () => {
      const morph = createConfig().ai?.providers?.morph;
      expect(morph?.enabled).toBe(true);
      expect(morph?.apiKey === syntheticKey).toBe(true);
      expect(morph?.baseUrl).toBe(localEndpoint);
    });

    test("should create AI completion service successfully", async () => {
      const config = createConfig();
      expect(config).toBeDefined();
      expect(config.ai?.providers?.morph).toBeDefined();
      const service = new DefaultAICompletionService({
        loadConfiguration: async () => ({ resolved: config }),
      });
      const validation = await service.validateConfiguration();
      expect(validation.valid).toBe(true);
      expect(validation.warnings.length).toBe(0);
    });

    test("should handle simple function addition with existing code markers", async () => {
      let receivedEdit = false;
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(request) {
          const body = morphRequest.safeParse(await request.json());
          const prompt = [
            `<instruction>${instruction}</instruction>`,
            `<code>${originalContent}</code>`,
            `<update>${editPattern}</update>`,
          ].join("\n");
          receivedEdit =
            request.method === "POST" &&
            new URL(request.url).pathname === "/v1/chat/completions" &&
            request.headers.get("authorization") === `Bearer ${syntheticKey}` &&
            body.success &&
            body.data.messages.some(
              (message) => message.role === "user" && message.content === prompt
            );
          return Response.json({
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: expectedContent },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
          });
        },
        error: () => new Response("Invalid offline request", { status: 400 }),
      });

      try {
        const config = createConfig(new URL("/v1", server.url).href);
        const result = await applyEditPattern(originalContent, editPattern, instruction, {
          config,
        }).catch(() => {
          // Provider errors can include the request body and authorization header.
          throw new Error("Offline edit request failed");
        });

        expect(receivedEdit).toBe(true);
        expect(result === expectedContent).toBe(true);
        // Validate functional correctness of the edit
        expect(result).toBeDefined();
        expect(typeof result).toBe("string");
        expect(result.length).toBeGreaterThan(0);

        // Verify the edit worked: both original and new methods should be present
        expect(result).toContain("add(a: number, b: number): number");
        expect(result).toContain("multiply(a: number, b: number): number");
        expect(result).toContain("return a + b"); // Original implementation
        expect(result).toContain("return a * b"); // New implementation

        // Verify class structure is preserved
        expect(result).toContain("export class Calculator");
        expect(result).toContain("class Calculator {");

        // Verify markers are properly processed (should be removed in final output)
        expect(result).not.toContain(marker);

        // Verify the result is longer than the original (original + new content)
        expect(result.length).toBeGreaterThan(originalContent.length);

        // Verify the result is well-formed TypeScript (basic syntax check)
        expect(result).toMatch(/export class Calculator \{[\s\S]*\}/);
        expect(result.split("{").length).toBe(result.split("}").length); // Balanced braces
      } finally {
        server.stop(true);
      }
    });
  }
);
