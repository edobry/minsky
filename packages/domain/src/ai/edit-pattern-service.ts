/**
 * Edit Pattern Service
 *
 * Domain logic for applying AI-powered edit patterns to file content.
 * Handles provider selection (fast-apply vs fallback), prompt construction,
 * completion-service wiring, and error mapping.
 *
 * Used by both session edit tools and task edit tools (via the MCP adapters).
 */
import { resolveProviderKey } from "./provider-connection";
import { EnhancedAICompletionService } from "./enhanced-completion-service";
import { DefaultAICompletionService, type AICompletionServiceDeps } from "./completion-service";
import { toEditProviderUnavailableError, type EditSurface } from "./edit-provider-unavailable";
import { IntelligentRetryService } from "./intelligent-retry-service";
import { RateLimitError, AuthenticationError, ServerError } from "./enhanced-error-types";
import { first } from "@minsky/shared/array-safety";
import {
  analyzeEditPattern,
  createMorphCompletionParams,
  preserveTrailingNewline,
  type MorphFastApplyRequest,
} from "./edit-pattern-utils";
import { getConfiguration } from "../configuration";
import type { Configuration } from "../configuration/schemas/index";
import { log } from "@minsky/shared/logger";
import { getAIErrorLogContext, getLoggableProvider } from "./completion-transforms";

/**
 * Apply an edit pattern using fast-apply providers with fallback support.
 *
 * Uses AI-powered editing to replace legacy string-based pattern matching.
 * The optional `dependencies.config` is provided for test injection — when
 * omitted, configuration is read from the global configuration service.
 */
export async function applyEditPattern(
  originalContent: string,
  editContent: string,
  instruction?: string,
  dependencies?: {
    config?: Configuration;
    /** Which tool is asking: it decides what the no-provider error offers instead. */
    surface?: EditSurface;
    /** Stands in for the AI SDK in a test. */
    completion?: Partial<AICompletionServiceDeps>;
  }
): Promise<string> {
  // Get AI configuration (use injected config or fallback to global)
  const config = dependencies?.config || getConfiguration();
  const aiConfig = config.ai;

  if (!aiConfig?.providers) {
    throw new Error("No AI providers configured for edit operations");
  }

  // Analyze edit pattern for validation and optimization
  const analysis = analyzeEditPattern(editContent);
  if (!analysis.validation.isValid) {
    log.warn("Edit pattern validation issues detected", {
      issues: analysis.validation.issues,
      suggestions: analysis.validation.suggestions,
    });
  }

  // Find fast-apply capable provider (currently Morph, extendable to others)
  const fastApplyProviders = Object.entries(aiConfig.providers)
    .filter(
      ([name, providerConfig]) => providerConfig?.enabled && name === "morph" // Add other fast-apply providers here as needed
    )
    .map(([name]) => name);

  let provider: string;
  let model: string | undefined;
  let isFastApply = false;

  if (fastApplyProviders.length > 0) {
    // Use fast-apply provider
    provider = first(fastApplyProviders, "fast-apply providers");
    model = provider === "morph" ? "morph-v3-large" : undefined;
    isFastApply = true;
    log.debug("Using fast-apply provider", { provider: getLoggableProvider(provider) });
  } else {
    // Fallback to default provider
    provider = aiConfig.defaultProvider || "anthropic";

    // Simple fallback - try to find an enabled provider with API key
    const fallbackConfig = aiConfig.providers[provider];
    if (!fallbackConfig?.enabled || !resolveProviderKey(fallbackConfig)) {
      // Try Anthropic as ultimate fallback
      provider = "anthropic";
    }

    log.debug("Using fallback provider", { provider: getLoggableProvider(provider) });
  }

  // Create enhanced AI completion service with retry logic and circuit breaker
  const defaultCompletionService = new DefaultAICompletionService(
    { loadConfiguration: () => Promise.resolve({ resolved: config }) },
    dependencies?.completion
  );
  const retryService = new IntelligentRetryService();
  const completionService = new EnhancedAICompletionService(defaultCompletionService, retryService);

  try {
    let completionParams;

    // Use Morph Fast Apply format for fast-apply providers
    if (isFastApply && provider === "morph") {
      const morphRequest: MorphFastApplyRequest = {
        instruction: instruction || "Apply the edit pattern to the original code",
        originalCode: originalContent,
        editPattern: editContent,
      };

      completionParams = createMorphCompletionParams(morphRequest, {
        provider,
        model,
        temperature: 0.1,
        maxTokens: Math.max(originalContent.length * 2, 4000),
      });

      log.debug("Using Morph Fast Apply format", {
        provider,
        model,
        hasMarkers: analysis.hasMarkers,
        markerCount: analysis.markerCount,
        editLength: editContent.length,
      });
    } else {
      // Generic fallback prompt format
      const prompt = `Apply the following edit pattern to the original content:

Original content:
\`\`\`
${originalContent}
\`\`\`

Edit pattern:
\`\`\`
${editContent}
\`\`\`

Instructions:
- Apply the edits shown in the edit pattern to the original content
- The edit pattern uses "// ... existing code ..." markers to indicate unchanged sections
- Return ONLY the complete updated file content
- Preserve all formatting, indentation, and structure
- Do not include explanations or markdown formatting`;

      completionParams = {
        prompt,
        provider,
        model,
        temperature: 0.1, // Low temperature for precise edits
        maxTokens: Math.max(originalContent.length * 2, 4000),
        systemPrompt:
          "You are a precise code editor. Apply the edit pattern exactly as specified and return only the final updated content.",
      };

      log.debug("Using generic edit format", {
        provider: getLoggableProvider(provider),
        hasMarkers: analysis.hasMarkers,
      });
    }

    // Generate the edited content using the enhanced completion service
    const response = await completionService.complete(completionParams);
    const result = preserveTrailingNewline(response.content, originalContent);

    // Log usage for monitoring
    log.debug(`Edit completed using ${isFastApply ? "fast-apply" : "fallback"} provider`, {
      provider: getLoggableProvider(provider),
      model,
      originalLength: originalContent.length,
      editLength: editContent.length,
      resultLength: result.length,
      hasMarkers: analysis.hasMarkers,
      markerCount: analysis.markerCount,
    });

    return result;
  } catch (error) {
    const context = getAIErrorLogContext(error, provider);
    const unavailable = toEditProviderUnavailableError(
      error,
      getLoggableProvider(provider),
      dependencies?.surface ?? "file-edit"
    );
    if (unavailable) {
      log.error("Edit provider unavailable", context);
      throw unavailable;
    } else if (error instanceof RateLimitError) {
      log.warn("Rate limit encountered", context);
      // Use the enhanced user-friendly message
      throw new Error(error.getUserFriendlyMessage());
    } else if (error instanceof AuthenticationError) {
      log.error("Authentication failed", context);
      throw new Error(error.getUserFriendlyMessage());
    } else if (error instanceof ServerError) {
      log.error("AI provider server error", context);
      throw new Error(`Server error from ${provider} (${error.statusCode}): ${error.message}`);
    } else {
      log.error("Unexpected error during AI completion", context);
      throw error;
    }
  }
}
