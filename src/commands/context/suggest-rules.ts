/**
 * Context suggest-rules command implementation
 *
 * CLI command for AI-powered rule suggestion based on user queries.
 */

import { Command } from "commander";
import { DefaultRuleSuggestionService } from "@minsky/domain/context/rule-suggestion";
import { RuleService } from "@minsky/domain/rules";
import { getConfiguration } from "@minsky/domain/configuration";
import type { RuleSuggestionRequest, RuleSuggestionResponse } from "@minsky/domain/context/types";
import { log } from "@minsky/shared/logger";
import fs from "fs/promises";
import { RuleSimilarityService } from "@minsky/domain/rules/rule-similarity-service";
import { first } from "@minsky/shared/array-safety";

interface SuggestRulesOptions {
  json?: boolean;
  maxSuggestions?: number;
  minRelevance?: number;
  workspacePath?: string;
  limit?: number;
  threshold?: number;
  noEmbeddings?: boolean;
  details?: boolean;
}

/**
 * A text-search hit in the shape of a suggestion. The confidence follows the score.
 */
export function toTextSuggestion(hit: {
  id: string;
  score: number;
}): RuleSuggestionResponse["suggestions"][number] {
  return {
    ruleId: hit.id,
    relevanceScore: hit.score,
    reasoning: "Rule text match",
    confidenceLevel: hit.score >= 0.7 ? "high" : hit.score >= 0.3 ? "medium" : "low",
  };
}

/**
 * Create the suggest-rules command
 */
export function createSuggestRulesCommand(): Command {
  const command = new Command("suggest-rules");

  command
    .description("Suggest rules for your current task")
    .argument("<query>", "Natural language description of what you want to accomplish")
    .option("--json", "Output results in JSON format", false)
    .option("--limit <number>", "Maximum number of suggestions to return", "5")
    .option("--threshold <number>", "Minimum match score from 0 to 1 (higher is closer)")
    .option(
      "--no-embeddings",
      "Ask the AI suggestion service instead of searching the rule files",
      false
    )
    .option("--details", "Show diagnostic details", false)
    .option("--workspace-path <path>", "Workspace path for context")
    .addHelpText(
      "after",
      `
Examples:
  minsky context suggest-rules "I need to fix a bug in authentication"
  minsky context suggest-rules "refactor code organization" --json
  minsky context suggest-rules "add tests for new feature" --max-suggestions 3
  minsky context suggest-rules "implement error handling" --ai-provider anthropic

The command analyzes your query and suggests relevant rules from your workspace
based on rule descriptions, tags, and your specific context.
`
    )
    .action(async (query: string, options: SuggestRulesOptions) => {
      try {
        await executeSuggestRules(query, options);
      } catch (error) {
        log.cliError(
          `Failed to suggest rules: ${error instanceof Error ? error.message : String(error)}`
        );
        process.exit(1);
      }
    });

  return command;
}

/**
 * Execute the suggest-rules command
 */
async function executeSuggestRules(query: string, options: SuggestRulesOptions): Promise<void> {
  // Determine workspace path
  const workspacePath = options.workspacePath || process.cwd();

  // Initialize services
  const config = getConfiguration();
  const rulesService = new RuleService(workspacePath);

  // Choose the rule-file text search unless disabled
  const useEmbeddings = options.noEmbeddings !== true;

  // Load workspace rules (for fallback/metadata enrichment)
  const workspaceRules = await rulesService.listRules();

  if (workspaceRules.length === 0) {
    log.cliWarn("No rules found in workspace. Consider adding some rules first.");
    if (options.json) {
      log.debug(JSON.stringify({ suggestions: [], message: "No rules found" }, null, 2));
    }
    return;
  }

  // Gather context hints
  const contextHints = await gatherContextHints(workspacePath);

  const startTime = Date.now();
  let totalTime = 0;
  if (useEmbeddings) {
    const sim = RuleSimilarityService.createWithWorkspacePath(workspacePath, {});
    const limit = parseInt(String(options.limit || 5), 10);
    const threshold = options.threshold === undefined ? undefined : Number(options.threshold);
    const results = await sim.searchByText(query, limit, threshold);

    // Human-readable: mirror tasks.search format (no extra analysis); show the match score
    if (!options.json) {
      const byId = new Map(workspaceRules.map((r) => [r.id, r] as const));
      const top = results.slice(0, limit);
      top.forEach((r, i) => {
        const rule = byId.get(r.id);
        const title = rule?.name || r.id;
        log.debug(`${i + 1}. ${title} [${r.id}]`);
        if (rule?.path) {
          log.debug(`Spec: ${rule.path}`);
        }
        const score = typeof r.score === "number" ? r.score.toFixed(3) : String(r.score ?? "n/a");
        log.debug(`Score: ${score}`);
        log.debug("");
      });
      log.debug(`${top.length} results found`);
      return;
    }

    // JSON path: return structured results similar to prior response shape
    const response: RuleSuggestionResponse = {
      suggestions: results.slice(0, limit).map(toTextSuggestion),
      queryAnalysis: {
        intent: `Rule search for: ${query}`,
        keywords: query
          .toLowerCase()
          .split(/\s+/)
          .filter((w) => w.length > 2),
        suggestedCategories: [],
      },
      totalRulesAnalyzed: workspaceRules.length,
      processingTimeMs: Math.max(1, Date.now() - startTime),
    };
    outputJsonResults(response);
    return;
  } else {
    // Fallback to existing AI-based suggestion service
    const { DefaultAICompletionService } = await import("@minsky/domain/ai/completion-service");
    const mockConfigService = {
      loadConfiguration: () => Promise.resolve({ resolved: config }),
    };
    const aiService = new DefaultAICompletionService(mockConfigService);
    const suggestionService = new DefaultRuleSuggestionService(aiService, rulesService, {
      maxSuggestions: parseInt(String(options.limit || 5), 10),
      minRelevanceScore: 0.1,
    });
    const request: RuleSuggestionRequest = { query, workspaceRules, contextHints };
    const response = await suggestionService.suggestRules(request);
    totalTime = Math.max(1, Date.now() - startTime);
    if (options.json) {
      outputJsonResults(response);
    } else {
      outputHumanReadableResults(response, query, totalTime);
    }
  }
}

/**
 * Gather context hints about the current workspace
 */
async function gatherContextHints(
  workspacePath: string
): Promise<RuleSuggestionRequest["contextHints"]> {
  // Basic context gathering - can be enhanced later
  const hints: RuleSuggestionRequest["contextHints"] = {
    workspacePath,
  };

  // Try to detect project type from package.json
  try {
    const packageJsonPath = `${workspacePath}/package.json`;
    const packageJson = JSON.parse(String(await fs.readFile(packageJsonPath, "utf-8")));

    if (packageJson.dependencies || packageJson.devDependencies) {
      const deps = {
        ...packageJson.dependencies,
        ...packageJson.devDependencies,
      };

      if (deps.typescript || deps["@types/node"]) {
        hints.projectType = "typescript";
      } else if (deps.react || deps["@types/react"]) {
        hints.projectType = "react";
      } else if (deps.express || deps.fastify) {
        hints.projectType = "node-backend";
      } else {
        hints.projectType = "javascript";
      }
    }
  } catch {
    // Ignore errors - context hints are optional
  }

  return hints;
}

/**
 * Output results in JSON format
 */
function outputJsonResults(response: RuleSuggestionResponse): void {
  log.debug(JSON.stringify(response, null, 2));
}

/**
 * Output results in human-readable format
 */
function outputHumanReadableResults(
  response: RuleSuggestionResponse,
  query: string,
  totalTime: number
): void {
  log.debug(`\n🔍 Rule suggestions for: "${query}"\n`);

  // Query analysis
  log.debug(`📝 Analysis:`);
  log.debug(`   Intent: ${response.queryAnalysis.intent}`);
  log.debug(`   Keywords: ${response.queryAnalysis.keywords.join(", ")}`);
  if (response.queryAnalysis.suggestedCategories.length > 0) {
    log.debug(`   Categories: ${response.queryAnalysis.suggestedCategories.join(", ")}`);
  }
  log.debug("");

  // Suggestions
  if (response.suggestions.length === 0) {
    log.debug("❌ No relevant rules found for your query.");
    log.debug(
      "   Try rephrasing your query or check if you have applicable rules in your workspace."
    );
  } else {
    log.debug(
      `✨ Found ${response.suggestions.length} relevant rule${response.suggestions.length > 1 ? "s" : ""}:\n`
    );

    response.suggestions.forEach((suggestion, index) => {
      const confidenceEmoji = getConfidenceEmoji(suggestion.confidenceLevel);
      const scoreFormatted = (suggestion.relevanceScore * 100).toFixed(0);

      log.debug(`${index + 1}. ${suggestion.ruleId} ${confidenceEmoji}`);
      log.debug(`   Relevance: ${scoreFormatted}% (${suggestion.confidenceLevel} confidence)`);
      log.debug(`   Reasoning: ${suggestion.reasoning}`);
      log.debug("");
    });
  }

  // Performance info
  log.debug(`📊 Performance:`);
  log.debug(`   Analyzed ${response.totalRulesAnalyzed} rules in ${response.processingTimeMs}ms`);
  log.debug(`   Total time: ${totalTime}ms`);
  log.debug("");

  // Usage hints
  if (response.suggestions.length > 0) {
    log.debug(`💡 To use a rule: Add it to your Cursor Rules or check its content with:`);
    log.debug(`   minsky rules get ${first(response.suggestions, "suggestions").ruleId}`);
  }
}

/**
 * Get emoji for confidence level
 */
function getConfidenceEmoji(confidence: string): string {
  switch (confidence) {
    case "high":
      return "🎯";
    case "medium":
      return "📌";
    case "low":
      return "💭";
    default:
      return "📌";
  }
}
