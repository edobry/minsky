/**
 * AI Configuration Schema
 *
 * Defines the schema for AI provider configuration including API keys, models,
 * and provider-specific settings for OpenAI, Anthropic, Google, Cohere, and Mistral.
 */

import { z } from "zod";
import { baseSchemas, enumSchemas } from "./base";
import { log } from "@minsky/shared/logger";
import { first } from "@minsky/shared/array-safety";

/** Receives the unknown-fields warning, and what it is about. */
type UnknownFieldsWarnSink = (
  message: string,
  fields: { context: string; unknownKeys: string[] }
) => void;

/**
 * Detect unknown fields in an object and log warnings
 */
const detectAndWarnUnknownFields = (
  data: unknown,
  schema: z.ZodObject<z.ZodRawShape>,
  context: string,
  logWarn: UnknownFieldsWarnSink
): unknown => {
  if (!data || typeof data !== "object") {
    return data;
  }

  const knownKeys = new Set(Object.keys(schema.shape));
  const dataKeys = Object.keys(data as Record<string, unknown>);
  const unknownKeys = dataKeys.filter((key) => !knownKeys.has(key));

  if (unknownKeys.length > 0) {
    logWarn(
      `Configuration Warning: Unknown fields in ${context}: ${unknownKeys.join(", ")}. These fields will be ignored.`,
      { context, unknownKeys }
    );
  }

  return data;
};

/**
 * Individual AI provider configuration
 */
export const aiProviderConfigSchema = z.object({
  // API key for the provider
  apiKey: baseSchemas.optionalNonEmptyString,

  // Path to file containing the API key
  apiKeyFile: baseSchemas.optionalNonEmptyString,

  // Whether this provider is enabled
  enabled: z.boolean().default(true),

  // Default model to use for this provider
  model: baseSchemas.modelName.optional(),

  // Available models for this provider
  models: z.array(baseSchemas.modelName).default([]),

  // Base URL for the API (for custom endpoints)
  baseUrl: baseSchemas.url.optional(),

  // Maximum tokens for requests
  maxTokens: baseSchemas.maxTokens.optional(),

  // Temperature setting (0-2)
  temperature: baseSchemas.temperature.optional(),

  // Custom headers for API requests
  headers: z.record(z.string(), z.string()).optional(),
});

/**
 * OpenAI-specific configuration
 */
export const openaiConfigSchema = aiProviderConfigSchema.extend({
  // OpenAI-specific organization ID
  organization: baseSchemas.optionalNonEmptyString,
});

/**
 * Anthropic-specific configuration
 */
export const anthropicConfigSchema = aiProviderConfigSchema.extend({
  /**
   * A long-lived subscription token from `claude setup-token`, distinct from
   * `apiKey` in the one way that matters: **billing**. `apiKey` is metered
   * against API credits; this authenticates against a Claude subscription.
   *
   * The distinction is carried in the key NAMES on purpose. Nothing else in
   * the config vocabulary separates "already paid for" from "new spend", and
   * an agent choosing between them can only see that difference if the schema
   * shows it (mt#5019).
   *
   * Consumed by a headless `claude` run whose config dir is relocated, where
   * the OAuth session does not follow. The consumption path is the
   * **`CLAUDE_CODE_OAUTH_TOKEN`** environment variable, which is what
   * `claude setup-token` mints this value for.
   *
   * An earlier version of this docblock named `apiKeyHelper via --settings`,
   * read off `claude --help`'s `--bare` text. That text is about `--bare`'s
   * auth restrictions and is not the documented path for a setup-token; the
   * error mattered because mt#5018's harness design was written against it
   * (mt#5023). Format: `sk-ant-oat01-…`, distinct from `apiKey`'s
   * `sk-ant-api03-…`.
   */
  authToken: baseSchemas.optionalNonEmptyString,
});

/**
 * Google-specific configuration
 */
export const googleConfigSchema = aiProviderConfigSchema.extend({
  // Google-specific settings can be added here
});

/**
 * Cohere-specific configuration
 */
export const cohereConfigSchema = aiProviderConfigSchema.extend({
  // Cohere-specific settings can be added here
});

/**
 * Mistral-specific configuration
 */
export const mistralConfigSchema = aiProviderConfigSchema.extend({
  // Mistral-specific settings can be added here
});

/**
 * NVIDIA-specific configuration. The key is held for tools on this machine; Minsky's
 * own AI calls do not use NVIDIA, so it is absent from the completion provider lists.
 */
export const nvidiaConfigSchema = aiProviderConfigSchema.extend({});

/**
 * Morph-specific configuration
 */
export const morphConfigSchema = aiProviderConfigSchema
  .extend({
    // Default model for Morph (fast-apply models)
    model: z.string().default("morph-v3-large"),

    // Base URL defaults to Morph API
    baseUrl: z.string().default("https://api.morphllm.com/v1"),
  })
  .strict(); // Keep .strict() — chained after .extend(), can't use z.strictObject()

/**
 * All AI providers configuration with unknown field detection
 */
const baseAiProvidersSchema = z.object({
  openai: openaiConfigSchema.optional(),
  anthropic: anthropicConfigSchema.optional(),
  google: googleConfigSchema.optional(),
  cohere: cohereConfigSchema.optional(),
  mistral: mistralConfigSchema.optional(),
  morph: morphConfigSchema.optional(),
  nvidia: nvidiaConfigSchema.optional(),
});

export function createAiProvidersConfigSchema(
  logWarn: UnknownFieldsWarnSink = (message) => log.warn(message)
) {
  return z
    .unknown()
    .transform((data) =>
      detectAndWarnUnknownFields(data, baseAiProvidersSchema, "ai.providers", logWarn)
    )
    .pipe(baseAiProvidersSchema);
}

export const aiProvidersConfigSchema = createAiProvidersConfigSchema();

/**
 * Every AI provider the configuration schema can hold a credential for, derived
 * from the schema itself rather than restated (mt#3569).
 *
 * `aiProvidersConfigSchema` above wraps the base object in a `transform().pipe()`,
 * which erases `.shape` — so a consumer that needs the key set cannot get it from
 * the exported schema. That is why `config credentials list` maintained its own
 * provider list and silently omitted `openai` and `morph`: there was no reachable
 * derivation to use. Anything enumerating credential-bearing AI providers reads
 * THIS, so adding a provider above is the only edit required.
 */
export type AIProviderId = keyof typeof baseAiProvidersSchema.shape;

/**
 * Compile-time proof that {@link AIProviderId} is a closed union, not `string`.
 *
 * This lives in SOURCE rather than in a test on purpose. `packages/**` test files
 * are not part of any tsconfig `include` — the root project covers `src`/`types`/
 * `tests`, and `packages/domain` has no typecheck script of its own — so a
 * `@ts-expect-error` guard written in `schema-derived.test.ts` is never compiled and
 * silently proves nothing. (Found by running the control: widening this type to
 * `string` left the test-file guard green.) Source files ARE checked, because they
 * are reachable by import from `src/`.
 *
 * If the union ever widens back to `string`, the conditional resolves to `never`,
 * `true` is no longer assignable, and the build fails here.
 */
type AssertNotAssignable<T, U> = T extends U ? never : true;
export const AI_PROVIDER_ID_UNION_IS_CLOSED: AssertNotAssignable<
  "definitely-not-a-provider",
  AIProviderId
> = true;

// `Object.keys` is typed `string[]`, which would erase the union this export
// exists to preserve — a drift hole at the type layer in the very export added to
// close one at the value layer (PR #2654 R1). The assertion is sound because the
// keys come from the schema shape itself: adding a provider widens the union and
// the array together, and removing one narrows both.
export const AI_PROVIDER_IDS: readonly AIProviderId[] = Object.freeze(
  Object.keys(baseAiProvidersSchema.shape) as AIProviderId[]
);

/**
 * Dotted config paths that hold a credential for `providerId`. Both count as
 * "configured" — `aiValidation.hasApiKey` treats them equivalently.
 */
export function aiProviderCredentialPaths(providerId: AIProviderId): readonly string[] {
  return [`ai.providers.${providerId}.apiKey`, `ai.providers.${providerId}.apiKeyFile`];
}

/**
 * Complete AI configuration
 */
export const aiConfigSchema = z
  .looseObject({
    // Default provider to use when no specific provider is requested
    defaultProvider: enumSchemas.aiProvider.optional(),

    // Provider-specific configurations
    providers: aiProvidersConfigSchema.default({}),
  })
  .default({
    providers: {},
  });

// Type exports
export type AIProviderConfig = z.infer<typeof aiProviderConfigSchema>;
export type OpenAIConfig = z.infer<typeof openaiConfigSchema>;
export type AnthropicConfig = z.infer<typeof anthropicConfigSchema>;
export type GoogleConfig = z.infer<typeof googleConfigSchema>;
export type CohereConfig = z.infer<typeof cohereConfigSchema>;
export type MistralConfig = z.infer<typeof mistralConfigSchema>;
export type MorphConfig = z.infer<typeof morphConfigSchema>;
export type AIProvidersConfig = z.infer<typeof aiProvidersConfigSchema>;
export type AIConfig = z.infer<typeof aiConfigSchema>;

/**
 * Validation functions for AI configuration
 */
export const aiValidation = {
  /**
   * Check if a provider has an API key configured
   */
  hasApiKey: (config: AIProviderConfig): boolean => {
    return !!(config.apiKey || config.apiKeyFile);
  },

  /**
   * Check if a provider is enabled and has valid configuration
   */
  isProviderReady: (config: AIProviderConfig): boolean => {
    return config.enabled && aiValidation.hasApiKey(config);
  },

  /**
   * Get all enabled providers
   */
  getEnabledProviders: (config: AIConfig): string[] => {
    const providers: string[] = [];

    if (config.providers.openai?.enabled) providers.push("openai");
    if (config.providers.anthropic?.enabled) providers.push("anthropic");
    if (config.providers.google?.enabled) providers.push("google");
    if (config.providers.cohere?.enabled) providers.push("cohere");
    if (config.providers.mistral?.enabled) providers.push("mistral");
    if (config.providers.morph?.enabled) providers.push("morph");

    return providers;
  },

  /**
   * Get all ready providers (enabled + have API keys)
   */
  getReadyProviders: (config: AIConfig): string[] => {
    const providers: string[] = [];

    if (config.providers.openai && aiValidation.isProviderReady(config.providers.openai)) {
      providers.push("openai");
    }
    if (config.providers.anthropic && aiValidation.isProviderReady(config.providers.anthropic)) {
      providers.push("anthropic");
    }
    if (config.providers.google && aiValidation.isProviderReady(config.providers.google)) {
      providers.push("google");
    }
    if (config.providers.cohere && aiValidation.isProviderReady(config.providers.cohere)) {
      providers.push("cohere");
    }
    if (config.providers.mistral && aiValidation.isProviderReady(config.providers.mistral)) {
      providers.push("mistral");
    }
    if (config.providers.morph && aiValidation.isProviderReady(config.providers.morph)) {
      providers.push("morph");
    }

    return providers;
  },

  /**
   * Get the effective default provider
   */
  getDefaultProvider: (config: AIConfig): string | null => {
    if (config.defaultProvider) {
      return config.defaultProvider;
    }

    // Fall back to first ready provider
    const readyProviders = aiValidation.getReadyProviders(config);
    return readyProviders.length > 0 ? first(readyProviders, "ready AI providers") : null;
  },

  /**
   * Get provider configuration by name
   */
  getProviderConfig: (config: AIConfig, provider: string): AIProviderConfig | null => {
    switch (provider) {
      case "openai":
        return config.providers.openai || null;
      case "anthropic":
        return config.providers.anthropic || null;
      case "google":
        return config.providers.google || null;
      case "cohere":
        return config.providers.cohere || null;
      case "mistral":
        return config.providers.mistral || null;
      case "morph":
        return config.providers.morph || null;
      default:
        return null;
    }
  },
} as const;

/**
 * Environment variable mapping for AI configuration
 */
export const aiEnvMapping = {
  // OpenAI
  OPENAI_API_KEY: "ai.providers.openai.apiKey",
  OPENAI_ORGANIZATION: "ai.providers.openai.organization",
  OPENAI_BASE_URL: "ai.providers.openai.baseUrl",

  // Anthropic
  ANTHROPIC_API_KEY: "ai.providers.anthropic.apiKey",
  ANTHROPIC_BASE_URL: "ai.providers.anthropic.baseUrl",

  // Google AI
  GOOGLE_API_KEY: "ai.providers.google.apiKey",
  GOOGLE_AI_API_KEY: "ai.providers.google.apiKey",
  GOOGLE_PROJECT_ID: "ai.providers.google.projectId",

  // Cohere
  COHERE_API_KEY: "ai.providers.cohere.apiKey",

  // Mistral
  MISTRAL_API_KEY: "ai.providers.mistral.apiKey",

  // Morph
  MORPH_API_KEY: "ai.providers.morph.apiKey",
  MORPH_BASE_URL: "ai.providers.morph.baseUrl",

  // General AI settings
  AI_DEFAULT_PROVIDER: "ai.defaultProvider",
} as const;
