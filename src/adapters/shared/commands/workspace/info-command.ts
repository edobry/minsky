/**
 * workspace.info Command
 *
 * Returns information about the current workspace context (main vs session,
 * paths, active backends).  Marked requiresSetup: false so it is callable from
 * any directory, including uninitialised ones and fresh session workspaces.
 */

import { z } from "zod";
import {
  sharedCommandRegistry,
  CommandCategory,
  defineCommand,
  type CommandExecutionContext,
} from "../../command-registry";
import { getWorkspaceInfo } from "@minsky/domain/workspace/info";
import type { SessionProviderInterface } from "@minsky/domain/session/index";
import { createExactSessionLookupProvider } from "@minsky/domain/session/session-auto-repair-provider";
import { log } from "@minsky/shared/logger";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";

const workspaceInfoParams = {
  cwd: {
    schema: z.string().optional(),
    description:
      "Directory to inspect. Defaults to the server's process.cwd(). " +
      "Pass an explicit path when calling from a different working directory.",
    required: false,
  },
};

function resolveSessionProvider(
  context?: CommandExecutionContext
): SessionProviderInterface | undefined {
  const container = context?.container;
  if (!container?.has("sessionProvider")) {
    return undefined;
  }

  try {
    return createExactSessionLookupProvider(container.get("sessionProvider"));
  } catch (err) {
    log.debug("workspace.info: sessionProvider unavailable from execution context", {
      error: getLoggableErrorSummary(err),
    });
    return undefined;
  }
}

const workspaceInfoCommand = defineCommand({
  id: "workspace.info",
  category: CommandCategory.WORKSPACE,
  name: "info",
  description:
    "Returns information about the current workspace context (main vs session, paths, " +
    "active backends). Call this first to inform subsequent tool calls.",
  parameters: workspaceInfoParams,
  requiresSetup: false,
  execute: async (params, context) => {
    const sessionProvider = resolveSessionProvider(context);
    const info = await getWorkspaceInfo(
      params.cwd,
      sessionProvider ? { sessionProvider } : undefined
    );
    return { success: true, ...info };
  },
});

/**
 * Register all workspace commands in the shared command registry.
 */
export function registerWorkspaceCommands(): void {
  sharedCommandRegistry.registerCommand(workspaceInfoCommand);
}
