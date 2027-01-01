import { isAbsolute } from "node:path";
import {
  isCodexConversationId,
  notSubmittedEvidence,
} from "@minsky/domain/session/cloud/codex-turn";
import type {
  CloudWorkspaceConnectRequest,
  CloudWorkspaceConnectResult,
  CodexWorkspaceProvider,
} from "@minsky/domain/session/cloud/workspace-provider";
import {
  runCodexCloudTurn,
  type CodexCloudObserver,
  type CodexCloudTurnResult,
  type CodexCommand,
  type CodexProcess,
} from "./codex-cloud";

export interface CodexCloudProviderDependencies {
  /** Bind the command to this checkout, drain stderr and throw only before a process starts. */
  spawn(command: CodexCommand, directory: string): CodexProcess;
  now(): number;
  verifyConnection(request: CloudWorkspaceConnectRequest): Promise<CloudWorkspaceConnectResult>;
  onStarted?: CodexCloudObserver["onStarted"];
}

// Project trust and the checkout on the worker are checked by the launcher.
function validDirectory(directory: string): boolean {
  return typeof directory === "string" && isAbsolute(directory) && !/\p{Cc}/u.test(directory);
}

/** Each call has its own process, directory, launch ID and notification queue. */
export function createCodexCloudProvider(
  deps: CodexCloudProviderDependencies
): CodexWorkspaceProvider {
  const inDirectory = (directory: string) => ({
    spawn: (command: CodexCommand) => deps.spawn(command, directory),
    now: () => deps.now(),
  });

  const invalid = (launchId: string): CodexCloudTurnResult => ({
    launchId,
    requestedAtMs: deps.now(),
    ...notSubmittedEvidence("invalid_input"),
    endedAtMs: deps.now(),
    notificationFailed: false,
  });

  return {
    provider: "codex-cloud",

    async start({ launchId, directory, environmentId, brief }, onSession) {
      if (!validDirectory(directory) || environmentId === null) return invalid(launchId);
      return runCodexCloudTurn(
        { kind: "start", launchId, environmentId, brief },
        inDirectory(directory),
        { onConversation: onSession, onStarted: deps.onStarted }
      );
    },

    async connect({ conversationId, directory }) {
      if (!validDirectory(directory) || !isCodexConversationId(conversationId)) {
        return {
          status: "failed",
          failedStep: "session",
          message: "Invalid Codex workspace target",
        };
      }
      const message = "Could not verify the Codex workspace connection";
      try {
        const result = await deps.verifyConnection({ conversationId, directory });
        if (result.status === "failed") {
          return { status: "failed", failedStep: result.failedStep, message };
        }
        if (result.status === "connected" && typeof result.alreadyConnected === "boolean") {
          return {
            status: "connected",
            alreadyConnected: result.alreadyConnected,
            ...(result.address === undefined ? {} : { address: result.address }),
          };
        }
      } catch {
        // intentional-swallow: a verifier can include private network details in its error.
      }
      return { status: "failed", failedStep: "network", message };
    },

    async send({ launchId, conversationId, directory, brief }) {
      if (!validDirectory(directory)) return invalid(launchId);
      return runCodexCloudTurn(
        { kind: "resume", launchId, conversationId, brief },
        inDirectory(directory),
        { onStarted: deps.onStarted }
      );
    },
  };
}
