/**
 * CLI Command Setup and Initialization
 * @migrated Extracted from cli-command-factory.ts for focused responsibility
 */
import { Command } from "commander";
import { cliFactory, type CliFactoryConfig } from "../core/cli-command-factory-core";
import { getTasksCustomizations } from "../customizations/tasks-customizations";
import { getGitCustomizations } from "../customizations/git-customizations";
import { getSessionCustomizations } from "../customizations/session-customizations";
import {
  getConfigCustomizations,
  getPersistenceCustomizations,
} from "../customizations/config-customizations";
import { getToolsCustomizations } from "../customizations/tools-customizations";
import { getMcpCustomizations } from "../customizations/mcp-customizations";
import { getInitCustomizations } from "../customizations/init-customizations";
import { getCompileCustomizations } from "../customizations/compile-customizations";
import { getAiCustomizations } from "../customizations/ai-customizations";

/**
 * Helper function to setup common CLI command customizations
 * @param program Optional Command instance to apply customizations to
 */
export function setupCommonCommandCustomizations(program?: Command): void {
  // Initialize the factory if not already done
  if (!cliFactory["initialized"]) {
    cliFactory.initialize();
  }

  // Apply all category customizations
  const tasksConfig = getTasksCustomizations();
  cliFactory.customizeCategory(tasksConfig.category, tasksConfig.options);

  const gitConfig = getGitCustomizations();
  cliFactory.customizeCategory(gitConfig.category, gitConfig.options);

  const sessionConfig = getSessionCustomizations();
  cliFactory.customizeCategory(sessionConfig.category, sessionConfig.options);

  const configConfig = getConfigCustomizations();
  cliFactory.customizeCategory(configConfig.category, configConfig.options);

  const persistenceConfig = getPersistenceCustomizations();
  cliFactory.customizeCategory(persistenceConfig.category, persistenceConfig.options);

  const toolsConfig = getToolsCustomizations();
  cliFactory.customizeCategory(toolsConfig.category, toolsConfig.options);

  const mcpConfig = getMcpCustomizations();
  cliFactory.customizeCategory(mcpConfig.category, mcpConfig.options);

  const initConfig = getInitCustomizations();
  cliFactory.customizeCategory(initConfig.category, initConfig.options);

  const compileConfig = getCompileCustomizations();
  cliFactory.customizeCategory(compileConfig.category, compileConfig.options);

  const aiConfig = getAiCustomizations();
  cliFactory.customizeCategory(aiConfig.category, aiConfig.options);

  // `capacity plans [program]`: an optional parameter is an option unless it is named here.
  cliFactory.customizeCommand("capacity.plans", { parameters: { program: { asArgument: true } } });
}

/**
 * Initialize the CLI command system with proper customizations
 *
 * This is the recommended way to set up the CLI system.
 */
export function initializeCliCommands(program: Command, config?: Partial<CliFactoryConfig>): void {
  // Initialize the factory
  cliFactory.initialize(config);

  // Setup common customizations
  setupCommonCommandCustomizations(program);

  // Register all commands in the program
  cliFactory.registerAllCommands(program);
}
