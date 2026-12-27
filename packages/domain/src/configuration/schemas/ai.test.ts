import { describe, expect, test } from "bun:test";
import { aiProvidersConfigSchema, aiConfigSchema, createAiProvidersConfigSchema } from "./ai";

/** Parse a providers section, recording what reaches the warn sink. */
function parseRecordingWarnings(providers: unknown) {
  const warnings: Array<{ context: string; unknownKeys: string[] }> = [];
  const schema = createAiProvidersConfigSchema((_message, fields) => warnings.push(fields));
  const result = schema.safeParse(providers);
  return { result, warnings };
}

describe("AI Configuration Schema - Unknown Field Handling", () => {
  test("should handle unknown AI providers gracefully", () => {
    const configWithUnknownProvider = {
      openai: {
        enabled: true,
        apiKey: "test-key",
      },
      morph: {
        enabled: true,
        apiKey: "morph-key",
        model: "morph-v3-large",
        baseUrl: "https://api.morphllm.com/v1",
      },
      unknownProvider: {
        enabled: true,
        apiKey: "unknown-key",
      },
    };

    const result = aiProvidersConfigSchema.safeParse(configWithUnknownProvider);

    expect(result.success).toBe(true);
    expect(result.data).toEqual({
      morph: {
        apiKey: "morph-key",
        baseUrl: "https://api.morphllm.com/v1",
        enabled: true,
        model: "morph-v3-large",
        models: [],
      },
      openai: {
        apiKey: "test-key",
        enabled: true,
        models: [],
      },
    });

    expect(parseRecordingWarnings(configWithUnknownProvider).warnings).toEqual([
      { context: "ai.providers", unknownKeys: ["unknownProvider"] },
    ]);
  });

  test("should not warn when all fields are known", () => {
    const validConfig = {
      openai: {
        enabled: true,
        apiKey: "test-key",
      },
      anthropic: {
        enabled: false,
      },
    };

    const { result, warnings } = parseRecordingWarnings(validConfig);

    expect(result.success).toBe(true);
    expect(warnings).toEqual([]);
  });

  test("should handle unknown fields in individual providers", () => {
    const configWithUnknownProviderFields = {
      openai: {
        enabled: true,
        apiKey: "test-key",
        unknownField: "should-be-stripped",
      },
    };

    const result = aiProvidersConfigSchema.safeParse(configWithUnknownProviderFields);

    expect(result.success).toBe(true);
    expect(result.data?.openai).not.toHaveProperty("unknownField");
  });

  test("should validate known fields correctly", () => {
    const configWithInvalidValues = {
      openai: {
        enabled: "not-a-boolean", // Invalid type
        apiKey: "test-key",
      },
    };

    const result = aiProvidersConfigSchema.safeParse(configWithInvalidValues);
    expect(result.success).toBe(false);
  });

  test("should handle complete AI config with unknown providers", () => {
    const aiConfigWithUnknown = {
      defaultProvider: "openai",
      providers: {
        openai: {
          enabled: true,
          apiKey: "test-key",
        },
        morph: {
          enabled: true,
          apiKey: "morph-key",
          model: "morph-v3-large",
          baseUrl: "https://api.morphllm.com/v1",
        },
      },
    };

    const result = aiConfigSchema.safeParse(aiConfigWithUnknown);

    expect(result.success).toBe(true);
    expect(result.data?.providers).toHaveProperty("morph");
    expect(result.data?.providers?.morph).toEqual({
      enabled: true,
      apiKey: "morph-key",
      models: [],
      model: "morph-v3-large",
      baseUrl: "https://api.morphllm.com/v1",
    });
    // No warnings should be logged since morph is now a valid provider
    expect(parseRecordingWarnings(aiConfigWithUnknown.providers).warnings).toEqual([]);
  });
});
