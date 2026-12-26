import { wrapLanguageModel, type LanguageModel } from "ai";
import type { AIObjectGenerationRequest } from "@minsky/domain/ai/types";
import type {
  InternalUsageMeter,
  ReportedUsage,
  UsageContext,
} from "@minsky/domain/ai/internal-usage";

type Counts = Pick<Awaited<ReturnType<LanguageModel["doGenerate"]>>, "usage" | "providerMetadata">;

function tokenCount(value: unknown): number | null {
  return typeof value === "number" ? value : null;
}

function reported(provider: string, { usage, providerMetadata }: Counts): ReportedUsage {
  const cache = providerMetadata?.[provider];
  return {
    inputTokens: usage?.promptTokens,
    outputTokens: usage?.completionTokens,
    cacheReadTokens: tokenCount(
      provider === "anthropic"
        ? cache?.cacheReadInputTokens
        : provider === "openai"
          ? cache?.cachedPromptTokens
          : undefined
    ),
    cacheWriteTokens: provider === "anthropic" ? tokenCount(cache?.cacheCreationInputTokens) : null,
  };
}

/**
 * The SDK retries inside generateObject. Record rejected attempts at doGenerate, then wait for
 * both the SDK parser and the caller's schema before declaring the returned attempt successful.
 * The SDK's computed totalTokens is not an independent provider count.
 */
export async function generateMeasuredObject(
  {
    model,
    provider,
    route,
  }: { model: LanguageModel; provider: string; route?: UsageContext["route"] },
  { schema, operation }: Pick<AIObjectGenerationRequest, "schema" | "operation">,
  meter: InternalUsageMeter,
  generate: (model: LanguageModel) => Promise<Counts & { object: unknown }>
): Promise<unknown> {
  const finish = meter.recorder({
    kind: "object",
    operation,
    provider,
    route,
    model: model.modelId,
    inputs: 1,
  });
  let pending: ReportedUsage | undefined;
  const observed = wrapLanguageModel({
    model,
    middleware: {
      middlewareVersion: "v1",
      wrapGenerate: async ({ doGenerate }) => {
        try {
          const response = await doGenerate();
          pending = reported(provider, response);
          return response;
        } catch (error) {
          finish(false);
          throw error;
        }
      },
    },
  });

  let successful = false;
  try {
    const result = await generate(observed);
    // A supplied generator can return directly without going through the SDK middleware.
    pending ??= reported(provider, result);
    const parsed = schema.parse(result.object);
    successful = true;
    return parsed;
  } finally {
    // A preflight rejection never reached the provider. A rejected doGenerate was counted above.
    if (pending) finish(successful, pending);
  }
}
