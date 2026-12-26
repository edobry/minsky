/**
 * AI Completion Service
 *
 * Core service for multi-provider AI completions using Vercel AI SDK.
 * Supports OpenAI, Anthropic, Google, and other providers with unified interface.
 */

import { injectable } from "tsyringe";
import {
  generateText,
  streamText,
  generateObject,
  jsonSchema,
  InvalidToolArgumentsError,
  LanguageModel,
  NoSuchToolError,
  ToolCallRepairError,
  ToolExecutionError,
} from "ai";
import { z } from "zod";

import {
  AICompletionService,
  AICompletionRequest,
  AICompletionResponse,
  AIModel,
  AIObjectGenerationRequest,
  ValidationResult,
  ValidationError,
  ValidationWarning,
} from "./types";
import { DefaultAIConfigurationService, type AnyConfigService } from "./config-service";
import { DefaultModelCacheService } from "./model-cache";
import { createModelCacheServiceWithFetchers } from "./service-factory";
import {
  resolveLanguageModel,
  resolveModelAndProvider,
  withCallerTemperatureOnly,
} from "./provider-model-factory";
import { generateMeasuredObject } from "@minsky/domain/ai/object-usage";
import { InternalUsageMeter } from "@minsky/domain/ai/internal-usage";
import {
  getPrimaryModels,
  getFallbackModels,
  refreshProviderModelsInBackground,
} from "./model-catalog";
import {
  getAIErrorLogContext,
  getLoggableProvider,
  transformUsage,
  mapFinishReason,
  transformError,
} from "./completion-transforms";
import { log } from "@minsky/shared/logger";

/**
 * Injectable seam over the Vercel AI SDK's top-level functions (mt#3622).
 *
 * Defaults to the real "ai" package exports; tests supply fakes here instead
 * of `spyOn`-patching the "ai" module's namespace object, so interception no
 * longer depends on Bun's ESM live-binding semantics keeping a named import
 * and its namespace-object property aliased to the same export slot.
 */
export interface AICompletionServiceDeps {
  logger?: Pick<typeof log, "debug" | "error" | "warn"> & {
    systemDebug(message: string, fields: ReturnType<typeof getAIErrorLogContext>): void;
  };
  usageMeter?: InternalUsageMeter;
  resolveModel?: typeof resolveModelAndProvider;
  generateText: typeof generateText;
  streamText: typeof streamText;
  generateObject: typeof generateObject;
}

const defaultAICompletionServiceDeps: Required<AICompletionServiceDeps> = {
  logger: {
    debug: log.debug,
    error: log.error,
    warn: log.warn,
    // systemDebug takes one string and reaches stderr even on an interactive terminal.
    systemDebug: (message, fields) => log.systemDebug(`${message} ${JSON.stringify(fields)}`),
  },
  usageMeter: new InternalUsageMeter(),
  resolveModel: resolveModelAndProvider,
  generateText,
  streamText,
  generateObject,
};

/** A failed tool call raises a stream error event too, but the provider's own step completes. */
function isToolError(error: unknown): boolean {
  return (
    ToolExecutionError.isInstance(error) ||
    NoSuchToolError.isInstance(error) ||
    InvalidToolArgumentsError.isInstance(error) ||
    ToolCallRepairError.isInstance(error)
  );
}

/**
 * Default AI completion service implementation
 */
@injectable()
export class DefaultAICompletionService implements AICompletionService {
  private configService: DefaultAIConfigurationService;
  private providerModels: Map<string, LanguageModel> = new Map();
  private modelCacheService: DefaultModelCacheService;
  private readonly deps: Required<AICompletionServiceDeps>;

  constructor(configurationService: AnyConfigService, deps: Partial<AICompletionServiceDeps> = {}) {
    this.configService = new DefaultAIConfigurationService(configurationService);

    // Register every fetcher the registry declares, rather than a hardcoded
    // pair. This used to construct OpenAI + Anthropic directly, which meant
    // PROVIDER_FETCHER_REGISTRY and this constructor were two independent
    // sources of truth: a fetcher added to the registry was silently absent
    // here (mt#3337).
    this.modelCacheService = createModelCacheServiceWithFetchers();
    this.deps = { ...defaultAICompletionServiceDeps, ...deps };
  }

  /**
   * Resolve the model for a request, stripping `temperature` when the caller
   * did not ask for one.
   *
   * mt#2733 stopped this service from FABRICATING a temperature, but the AI SDK
   * re-inserts `temperature: 0` downstream of our call arguments, so omission
   * alone never reached the provider (mt#2735). `withCallerTemperatureOnly`
   * removes it at the only layer that runs late enough, and takes the caller's
   * original intent so an EXPLICIT value — including an explicit `0` — still
   * reaches the model unchanged.
   */
  private async resolveModelForRequest(request: {
    provider?: string;
    model?: string;
    temperature?: number;
  }) {
    const resolved = await this.deps.resolveModel(
      this.configService,
      this.providerModels,
      request.provider,
      request.model
    );

    return {
      ...resolved,
      model: withCallerTemperatureOnly(resolved.model, request.temperature),
    };
  }

  /**
   * Generate a complete response from AI provider
   */
  async complete(request: AICompletionRequest): Promise<AICompletionResponse> {
    try {
      const { model } = await this.resolveModelForRequest(request);
      const startTime = Date.now();

      this.deps.logger.debug("Starting AI completion", {
        provider: getLoggableProvider(request.provider),
        hasTools: !!request.tools?.length,
        stream: request.stream === true,
      });

      // Prepare tools for Vercel AI SDK format
      const tools = request.tools
        ? Object.fromEntries(
            request.tools.map((tool) => [
              tool.name,
              {
                description: tool.description,
                parameters: tool.parameters,
                execute: tool.execute,
              },
            ])
          )
        : undefined;

      const result = await this.deps.generateText({
        model,
        prompt: request.prompt,
        system: request.systemPrompt,
        ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
        // Conditional, matching `temperature` above and `generateObject` below (mt#4314
        // PR #3156 R1). This path always SET the key, so an unset cap reached the SDK as
        // `maxTokens: undefined` — the same shape mt#2733 recorded as being read downstream
        // as a value rather than an absence.
        //
        // `system`, `tools` and `maxSteps` below are still unconditional. Same shape, and
        // deliberately NOT changed here: mt#2733 converged `temperature` on evidence and
        // this converges `maxTokens` on evidence, whereas flipping the rest would be an
        // unmeasured behaviour change to fields nothing in this task exercises.
        ...(request.maxTokens !== undefined ? { maxTokens: request.maxTokens } : {}),
        tools,
        maxSteps: request.maxSteps,
      });

      const duration = Date.now() - startTime;
      this.deps.logger.debug("AI completion completed", {
        provider: getLoggableProvider(request.provider),
        duration,
        totalTokens: Number.isSafeInteger(result.usage?.totalTokens)
          ? result.usage.totalTokens
          : undefined,
      });

      return {
        content: result.text,
        model: request.model || "unknown",
        provider: request.provider || "unknown",
        usage: transformUsage(result.usage),
        toolCalls: result.toolCalls?.map((call) => ({
          id: call.toolCallId,
          name: call.toolName,
          arguments: call.args as Record<string, unknown>,
          result: (call as Record<string, unknown>).result,
        })),
        steps: result.steps?.map((step) => ({
          type: step.toolCalls ? "tool-call" : "text",
          content: step.text,
          toolCalls: step.toolCalls?.map((call) => ({
            id: call.toolCallId,
            name: call.toolName,
            arguments: call.args as Record<string, unknown>,
            result: (call as Record<string, unknown>).result,
          })),
          usage: transformUsage(step.usage),
        })),
        finishReason: mapFinishReason(result.finishReason),
        metadata: {
          duration,
          modelId: result.experimental_providerMetadata?.modelId,
        },
      };
    } catch (error) {
      this.deps.logger.systemDebug(
        "AI completion failed",
        getAIErrorLogContext(error, request.provider)
      );
      throw transformError(error, request.provider, request.model);
    }
  }

  /**
   * Stream AI completion responses
   */
  async *stream(request: AICompletionRequest): AsyncIterable<AICompletionResponse> {
    // An error event can be thrown below after it was reported on arrival.
    const reported = new Set<unknown>();
    const reportFailure = (error: unknown) => {
      if (reported.has(error)) return;
      reported.add(error);
      this.deps.logger.error(
        "AI streaming completion failed",
        getAIErrorLogContext(error, request.provider)
      );
    };
    const providerErrors: unknown[] = [];
    let receivedText = false;
    try {
      const { model } = await this.resolveModelForRequest(request);

      this.deps.logger.debug("Starting AI streaming completion", {
        provider: getLoggableProvider(request.provider),
        hasTools: !!request.tools?.length,
      });

      const tools = request.tools
        ? Object.fromEntries(
            request.tools.map((tool) => [
              tool.name,
              {
                description: tool.description,
                parameters: tool.parameters,
                execute: tool.execute,
              },
            ])
          )
        : undefined;

      const streamResult = this.deps.streamText({
        model,
        // The SDK can emit an error part without throwing from the text iterator.
        onError: ({ error }) => {
          if (!isToolError(error)) providerErrors.push(error);
          reportFailure(error);
        },
        prompt: request.prompt,
        system: request.systemPrompt,
        ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
        // Conditional, matching `temperature` above and `generateObject` below (mt#4314
        // PR #3156 R1). This path always SET the key, so an unset cap reached the SDK as
        // `maxTokens: undefined` — the same shape mt#2733 recorded as being read downstream
        // as a value rather than an absence.
        //
        // `system`, `tools` and `maxSteps` below are still unconditional. Same shape, and
        // deliberately NOT changed here: mt#2733 converged `temperature` on evidence and
        // this converges `maxTokens` on evidence, whereas flipping the rest would be an
        // unmeasured behaviour change to fields nothing in this task exercises.
        ...(request.maxTokens !== undefined ? { maxTokens: request.maxTokens } : {}),
        tools,
        maxSteps: request.maxSteps,
      });

      for await (const delta of streamResult.textStream) {
        receivedText = true;
        yield {
          content: delta,
          model: request.model || "unknown",
          provider: request.provider || "unknown",
          usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
          finishReason: "stop",
          metadata: { streaming: true },
        };
      }

      // The provider failed and sent no text. If that was before the first step, the SDK never
      // settles the promises below; if it was inside one, they describe an empty response.
      // Decided here, not in `onError`, because text can still follow an error event.
      if (providerErrors.length > 0 && !receivedText) {
        throw providerErrors[0];
      }

      const finalText = await streamResult.text;
      const usage = await streamResult.usage;

      yield {
        content: finalText,
        model: request.model || "unknown",
        provider: request.provider || "unknown",
        usage: transformUsage(usage),
        toolCalls: (await streamResult.toolCalls)?.map((call) => ({
          id: call.toolCallId,
          name: call.toolName,
          arguments: call.args as Record<string, unknown>,
          result: (call as Record<string, unknown>).result,
        })),
        finishReason: mapFinishReason((await streamResult.finishReason) || "stop"),
        metadata: { streaming: false, final: true },
      };
    } catch (error) {
      reportFailure(error);
      throw transformError(error, request.provider, request.model);
    }
  }

  /**
   * Generate structured object using AI provider
   */
  async generateObject(request: AIObjectGenerationRequest): Promise<unknown> {
    try {
      const resolved = await this.resolveModelForRequest(request);

      this.deps.logger.debug("Starting AI object generation", {
        provider: getLoggableProvider(request.provider),
        hasSchema: !!request.schema,
      });

      // AI SDK v4's built-in Zod→JSON-Schema path predates Zod v4's internal
      // restructure and silently emits `{type: "string"}` for any `z.object(...)`,
      // which Anthropic rejects. Convert explicitly with Zod v4's native
      // `z.toJSONSchema` and wrap in the AI SDK's `jsonSchema()` helper.
      // Target draft-07 (Anthropic's expected dialect); cast is required because
      // Zod v4's emitted `JSONSchema` allows `exclusiveMaximum: number | boolean`
      // (draft-04 compat) while AI SDK's `JSONSchema7Definition` restricts it to
      // `number`. The runtime shape is fine either way.
      const schemaJson = z.toJSONSchema(request.schema, { target: "draft-07" });
      return await generateMeasuredObject(resolved, request, this.deps.usageMeter, (model) =>
        this.deps.generateObject({
          model,
          messages: request.messages as import("ai").CoreMessage[],
          schema: jsonSchema(schemaJson as Record<string, unknown>),
          ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
          // mt#4314: this line was missing. `maxTokens` is declared on
          // `AIObjectGenerationRequest` and forwarded by `generateText` and `streamText`
          // above — only this path dropped it, so a caller's cap typechecked, looked
          // honored, and never reached the provider. Two production callers had been
          // passing one since they were written.
          //
          // Conditional-spread rather than the siblings' unconditional `maxTokens:
          // request.maxTokens`, matching the `temperature` treatment one line up: mt#2733
          // is this file's record of an unset field forwarded as `undefined` being read
          // downstream as a value. Omitting the key when unset cannot reproduce that class.
          ...(request.maxTokens !== undefined ? { maxTokens: request.maxTokens } : {}),
          // mt#4317: the structured-output strategy. Conditional for the same reason as the two
          // fields above — omitted means the SDK's own default ("auto"), which is what every
          // caller got before this existed, so adding the field changes nothing for a caller
          // that does not set it.
          ...(request.mode !== undefined ? { mode: request.mode } : {}),
        })
      );
    } catch (error) {
      this.deps.logger.debug(
        "AI object generation failed",
        getAIErrorLogContext(error, request.provider)
      );
      throw transformError(error, request.provider, request.model);
    }
  }

  /**
   * Get available models for a provider
   */
  async getAvailableModels(provider?: string): Promise<AIModel[]> {
    try {
      if (provider) {
        return this.getProviderModels(provider);
      }

      const allModels: AIModel[] = [];
      const defaultProvider = await this.configService.getDefaultProvider();
      const providerConfig = await this.configService.getProviderConfig(defaultProvider);

      if (providerConfig) {
        allModels.push(...(await this.getProviderModels(defaultProvider)));
      }

      return allModels;
    } catch (error) {
      this.deps.logger.systemDebug(
        "Failed to get available models",
        getAIErrorLogContext(error, provider)
      );
      return [];
    }
  }

  /**
   * Validate configuration and provider connectivity
   */
  async validateConfiguration(): Promise<ValidationResult> {
    const errors: ValidationError[] = [];
    const warnings: ValidationWarning[] = [];

    try {
      const defaultProvider = await this.configService.getDefaultProvider();
      const providerConfig = await this.configService.getProviderConfig(defaultProvider);

      if (!providerConfig) {
        errors.push({
          field: "defaultProvider",
          message: `Default provider '${defaultProvider}' is not configured`,
          code: "PROVIDER_NOT_CONFIGURED",
        });
      } else {
        const isValid = await this.configService.validateProviderKey(
          defaultProvider,
          providerConfig.apiKey || ""
        );

        if (!isValid) {
          errors.push({
            field: `providers.${defaultProvider}.apiKey`,
            message: `Invalid API key format for provider '${defaultProvider}'`,
            code: "INVALID_API_KEY_FORMAT",
          });
        }

        try {
          const model = await resolveLanguageModel(
            this.configService,
            this.providerModels,
            defaultProvider
          );
          if (!model) {
            warnings.push({
              field: `providers.${defaultProvider}.model`,
              message: `Could not initialize model for provider '${defaultProvider}'`,
              code: "MODEL_INITIALIZATION_WARNING",
            });
          }
        } catch (error) {
          warnings.push({
            field: `providers.${defaultProvider}.model`,
            message: `Model initialization warning: ${error instanceof Error ? error.message : String(error)}`,
            code: "MODEL_INITIALIZATION_WARNING",
          });
        }
      }

      return { valid: errors.length === 0, errors, warnings };
    } catch (error) {
      this.deps.logger.error("Configuration validation failed", getAIErrorLogContext(error));
      return {
        valid: false,
        errors: [
          {
            field: "configuration",
            message: `Configuration validation failed: ${error instanceof Error ? error.message : String(error)}`,
            code: "VALIDATION_ERROR",
          },
        ],
        warnings,
      };
    }
  }

  /**
   * Get available models for a specific provider using cache service
   */
  private async getProviderModels(provider: string): Promise<AIModel[]> {
    const providerConfig = await this.configService.getProviderConfig(provider);

    if (!providerConfig) {
      return [];
    }

    try {
      const cachedModels = await this.modelCacheService.getCachedModels(provider);

      if (cachedModels.length > 0) {
        if (await this.modelCacheService.isCacheStale(provider)) {
          refreshProviderModelsInBackground(provider, providerConfig, this.modelCacheService);
        }

        return cachedModels.map((m) => ({
          id: m.id,
          provider: m.provider,
          name: m.name,
          description: m.description,
          capabilities: m.capabilities,
          contextWindow: m.contextWindow,
          maxOutputTokens: m.maxOutputTokens,
          costPer1kTokens: m.costPer1kTokens,
        }));
      }

      if (providerConfig.apiKey) {
        this.deps.logger.debug("No cached models, attempting fresh fetch", {
          provider: getLoggableProvider(provider),
        });
        await refreshProviderModelsInBackground(provider, providerConfig, this.modelCacheService);

        const refreshedModels = await this.modelCacheService.getCachedModels(provider);
        if (refreshedModels.length > 0) {
          return refreshedModels.map((m) => ({
            id: m.id,
            provider: m.provider,
            name: m.name,
            description: m.description,
            capabilities: m.capabilities,
            contextWindow: m.contextWindow,
            maxOutputTokens: m.maxOutputTokens,
            costPer1kTokens: m.costPer1kTokens,
          }));
        }
      }

      return getPrimaryModels(provider, providerConfig) ?? [];
    } catch (error) {
      this.deps.logger.warn(
        "Failed to get models, falling back to minimal set",
        getAIErrorLogContext(error, provider)
      );
      return getFallbackModels(provider, providerConfig);
    }
  }
}
