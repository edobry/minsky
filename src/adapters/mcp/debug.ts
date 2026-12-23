/**
 * MCP adapter for debug commands
 */
import type { CommandMapper } from "../../mcp/command-mapper";
import { registerDebugCommandsWithMcp } from "./shared-command-integration";
import { readRulePointer } from "../shared/commands/read-rule-pointer";
import { log } from "@minsky/shared/logger";

/**
 * Registers debug tools with the MCP command mapper
 * These tools are primarily for development and debugging purposes
 */
export function registerDebugTools(
  commandMapper: CommandMapper,
  container?: import("@minsky/domain/composition/types").AppContainerInterface
): void {
  log.debug("Registering debug commands via shared command integration");

  // Use the bridge integration to automatically register all debug commands
  registerDebugCommandsWithMcp(commandMapper, {
    container,
    debug: true,
    commandOverrides: {
      "debug.listMethods": {
        description: "List all registered MCP methods for debugging",
      },
      "debug.echo": {
        description: "Echo back the provided parameters for testing MCP communication",
      },
      "debug.systemInfo": {
        description:
          "Get system information about the MCP server. How to read `mcpDisconnects`: " +
          `${readRulePointer("mcp-disconnect-cadence")}; \`subagentDispatches\`: ` +
          `${readRulePointer("subagent-dispatch-cadence")}.`,
      },
    },
  });

  log.debug("Debug commands registered successfully via shared integration");
}
