/**
 * MCP adapter for session commands
 */
import type { CommandMapper } from "../../mcp/command-mapper";
import { registerSessionCommandsWithMcp } from "./shared-command-integration";
import { log } from "@minsky/shared/logger";

/**
 * Registers session tools with the MCP command mapper
 */
export function registerSessionTools(
  commandMapper: CommandMapper,
  container?: import("@minsky/domain/composition/types").AppContainerInterface
): void {
  log.debug("Registering session commands with MCP");

  // Use the bridge integration to automatically register all session commands
  registerSessionCommandsWithMcp(commandMapper, {
    container,
    debug: true,
    commandOverrides: {
      "session.list": {
        description: "List all sessions",
      },
      "session.get": {
        description: "Get a specific session by name or task ID",
      },
      "session.start": {
        description: "Start a new session",
      },
      "session.delete": {
        description: "Delete a session",
      },
      "session.dir": {
        description: "Get the directory path for a session",
      },
      "session.update": {
        description: "Update a session with the latest changes",
      },
      "session.pr.create": {
        description: "Create a pull request for a session",
      },
      "session.pr.list": {
        description:
          "List pull requests for sessions. A `task` filter also finds the pull request of a " +
          "task whose session was cleaned up (for example after its merge); that row has no sessionId.",
      },
      "session.pr.get": {
        description:
          "Get a specific pull request for a session. With `task`, also works after the session " +
          "was cleaned up (for example after its merge); the result then has no sessionId.",
      },
      "session.inspect": {
        hidden: true, // Hide from MCP - no "current session" context in remote calls
      },
    },
  });

  log.debug("Session commands registered successfully with MCP");
}
