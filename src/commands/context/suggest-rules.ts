/**
 * Context suggest-rules command implementation
 *
 * CLI command that suggests rules by searching the rule files for a query.
 */

import { Command } from "commander";
import type { RuleSuggestionResponse } from "@minsky/domain/context/types";
import { log } from "@minsky/shared/logger";
import {
  RuleSimilarityService,
  type RuleSearchOutcome,
} from "@minsky/domain/rules/rule-similarity-service";

interface SuggestRulesOptions {
  json?: boolean;
  workspacePath?: string;
  limit?: string;
  threshold?: string;
  details?: boolean;
}

/** The answer, saying when only part of the rules could be searched. */
export type TextSuggestionResponse = RuleSuggestionResponse &
  Pick<RuleSearchOutcome, "degraded" | "degradedReason">;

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

export function toTextResponse(
  query: string,
  outcome: RuleSearchOutcome,
  processingTimeMs: number
): TextSuggestionResponse {
  return {
    suggestions: outcome.matches.map((m) => toTextSuggestion({ id: m.rule.id, score: m.score })),
    queryAnalysis: {
      intent: `Rule search for: ${query}`,
      keywords: query
        .toLowerCase()
        .split(/\s+/)
        .filter((w) => w.length > 2),
      suggestedCategories: [],
    },
    totalRulesAnalyzed: outcome.rulesSearched,
    processingTimeMs,
    degraded: outcome.degraded,
    degradedReason: outcome.degradedReason,
  };
}

/** A number typed on the command line. Anything else is refused, not searched with. */
export function parseNumberOption(flag: string, value: string): number {
  const parsed = Number(value);
  if (value.trim() === "" || !Number.isFinite(parsed)) {
    throw new Error(`${flag} must be a number, got "${value}"`);
  }
  return parsed;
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
    .option("--details", "Show diagnostic details", false)
    .option("--workspace-path <path>", "Workspace path for context")
    .addHelpText(
      "after",
      `
Examples:
  minsky context suggest-rules "I need to fix a bug in authentication"
  minsky context suggest-rules "refactor code organization" --json

The command searches the names, descriptions, tags and text of your workspace's rules.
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
  const workspacePath = options.workspacePath || process.cwd();
  const limit = parseNumberOption("--limit", options.limit ?? "5");
  const threshold =
    options.threshold === undefined
      ? undefined
      : parseNumberOption("--threshold", options.threshold);

  const startTime = Date.now();
  const search = RuleSimilarityService.createWithWorkspacePath(workspacePath);
  const outcome = await search.search(query, limit, threshold);
  const response = toTextResponse(query, outcome, Math.max(1, Date.now() - startTime));

  if (options.json) {
    log.cli(JSON.stringify(response, null, 2));
    return;
  }

  if (outcome.degraded) {
    log.cliWarn(`Search was degraded: ${outcome.degradedReason}`);
  }
  outcome.matches.forEach(({ rule, score }, i) => {
    log.cli(`${i + 1}. ${rule.name || rule.id} [${rule.id}] ${score.toFixed(3)}`);
    log.cli(`   ${rule.path}`);
  });
  log.cli(`${outcome.matches.length} results, ${outcome.rulesSearched} rules searched`);
}
