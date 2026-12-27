/**
 * Rules list and search commands
 */
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import {
  CommandCategory,
  type CommandDefinition,
  type CommandParameterMap,
  type CommandExecutionContext,
} from "../../command-registry";
import { type RuleFormat } from "@minsky/domain/rules";
import { log } from "@minsky/shared/logger";
import { resolveWorkspacePath as defaultResolveWorkspacePath } from "@minsky/domain/workspace";
import {
  searchRulesEnhanced as defaultSearchRulesEnhanced,
  listRulesFiltered,
} from "@minsky/domain/rules/rules-command-operations";
import { rulesListCommandParams, rulesSearchCommandParams } from "./rules-parameters";

/**
 * Dependencies for rules list/search commands (injectable for testing)
 */
export interface RulesListSearchCommandsDeps {
  searchRulesEnhanced?: typeof defaultSearchRulesEnhanced;
  resolveWorkspacePath?: typeof defaultResolveWorkspacePath;
}

export function registerListSearchCommands(
  targetRegistry: {
    registerCommand: <T extends CommandParameterMap>(cmd: CommandDefinition<T>) => void;
  },
  deps?: RulesListSearchCommandsDeps
): void {
  const { searchRulesEnhanced = defaultSearchRulesEnhanced } = deps ?? {};
  const resolveWorkspacePath = deps?.resolveWorkspacePath ?? defaultResolveWorkspacePath;
  targetRegistry.registerCommand({
    id: "rules.list",
    category: CommandCategory.RULES,
    name: "list",
    description: "List all rules in the workspace",
    parameters: rulesListCommandParams,
    execute: async (params) => {
      log.debug("Executing rules.list command", { params });
      try {
        const workspacePath = await resolveWorkspacePath({});
        return await listRulesFiltered({
          workspacePath,
          format: params.format as RuleFormat | undefined,
          tag: params.tag,
          since: params.since,
          until: params.until,
          debug: params.debug,
        });
      } catch (error) {
        log.error("Failed to list rules", { error: getLoggableErrorSummary(error) });
        throw error;
      }
    },
  });

  targetRegistry.registerCommand({
    id: "rules.search",
    category: CommandCategory.RULES,
    name: "search",
    description: "Search for rules by name, description, tags and text",
    parameters: rulesSearchCommandParams,
    execute: async (params, ctx?: CommandExecutionContext) => {
      log.debug("Executing rules.search command", { params });
      try {
        const workspacePath = await resolveWorkspacePath({});
        const limit = params.limit ?? 10;
        const quiet = Boolean(params.quiet);
        const json = Boolean(params.json) || ctx?.format === "json";

        if (!quiet && !json && params.query) {
          log.cliWarn(`Searching for rules matching: "${params.query}" ...`);
        }

        if (params.details) {
          log.cliWarn(`Limit: ${limit}`);
          log.cliWarn(`Threshold: ${String(params.threshold ?? "(none)")}`);
        }

        const { results, ...how } = await searchRulesEnhanced({
          workspacePath,
          query: params.query,
          limit,
          threshold: params.threshold,
        });

        return {
          success: true,
          count: results.length,
          results,
          ...how,
          details: params.details,
        };
      } catch (error) {
        log.error("Failed to search rules", {
          error: getLoggableErrorSummary(error),
          query: params.query,
        });
        throw error;
      }
    },
  });
}
