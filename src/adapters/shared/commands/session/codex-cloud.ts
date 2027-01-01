/**
 * Runs one Codex Cloud turn through an injected process. Each call submits at most once: an
 * unconfirmed result may already be running at the provider, so nothing here retries.
 */
import {
  createCodexTurnReader,
  isCodexConversationId,
  notSubmittedEvidence,
  type CodexTurnEnd,
  type CodexTurnEvidence,
} from "@minsky/domain/session/cloud/codex-turn";

export type CodexCloudRequest = {
  /** Chosen upstream; ties the result and notifications to one invocation. */
  launchId: string;
  brief: string;
} & ({ kind: "start"; environmentId: string } | { kind: "resume"; conversationId: string });

export interface CodexCommand {
  program: "codex";
  args: string[];
  /** Written to standard input, which is then closed. */
  stdin: string;
}

export interface CodexProcess {
  stdout: AsyncIterable<Uint8Array>;
  /** Exit code, or `null` when the process was killed. */
  exited: Promise<number | null>;
}

export interface CodexCloudDependencies {
  /**
   * Must throw only when no process started. Must discard or drain stderr itself, so that a
   * full pipe cannot stall the process.
   */
  spawn: (command: CodexCommand) => CodexProcess;
  now: () => number;
}

export interface CodexCloudObserver {
  onConversation?: (event: { launchId: string; conversationId: string }) => void | Promise<void>;
  onStarted?: (event: {
    launchId: string;
    startedAtMs: number;
    providerTurnId?: string;
  }) => void | Promise<void>;
}

export type CodexCloudTurnResult = CodexTurnEvidence & {
  launchId: string;
  requestedAtMs: number;
  /** Time of turn.started, independent of process launch and observer latency. */
  startedAtMs?: number;
  endedAtMs: number;
  /** An observer callback threw or rejected, so the caller may not have recorded the event. */
  notificationFailed: boolean;
};

// A leading "-" would be read by the CLI as a flag.
const ENVIRONMENT_ID_PATTERN = /^[^\s-]\S*$/;

function buildCommand(request: CodexCloudRequest): CodexCommand | undefined {
  if (
    typeof request.launchId !== "string" ||
    request.launchId.trim() === "" ||
    typeof request.brief !== "string" ||
    request.brief.trim() === ""
  ) {
    return undefined;
  }

  let args: string[];
  if (request.kind === "start") {
    if (
      typeof request.environmentId !== "string" ||
      /\p{Cc}/u.test(request.environmentId) ||
      !ENVIRONMENT_ID_PATTERN.test(request.environmentId)
    ) {
      return undefined;
    }
    args = ["exec", "--cloud", "--env", request.environmentId, "--json", "-"];
  } else if (request.kind === "resume") {
    if (!isCodexConversationId(request.conversationId)) return undefined;
    args = ["exec", "--cloud", "--json", "resume", request.conversationId, "-"];
  } else {
    return undefined;
  }
  return { program: "codex", args, stdin: request.brief };
}

export async function runCodexCloudTurn(
  request: CodexCloudRequest,
  deps: CodexCloudDependencies,
  observer: CodexCloudObserver = {}
): Promise<CodexCloudTurnResult> {
  const { launchId } = request;
  const requestedAtMs = deps.now();
  let startedAtMs: number | undefined;
  let notifications = Promise.resolve();
  let notificationFailed = false;

  // Record the conversation before its turn. Reading the stream can continue during storage.
  const notify = (send: () => void | Promise<void>) => {
    notifications = notifications.then(send).catch(() => {
      // intentional-swallow: the result flags observer failure without exposing error details
      notificationFailed = true;
    });
  };

  const toResult = async (evidence: CodexTurnEvidence): Promise<CodexCloudTurnResult> => {
    const endedAtMs = deps.now();
    await notifications;
    return {
      launchId,
      ...evidence,
      requestedAtMs,
      ...(startedAtMs === undefined ? {} : { startedAtMs }),
      endedAtMs,
      notificationFailed,
    };
  };

  const command = buildCommand(request);
  if (!command) return toResult(notSubmittedEvidence("invalid_input"));

  const reader = createCodexTurnReader({
    ...(request.kind === "resume" ? { expectedConversationId: request.conversationId } : {}),
    onConversation: (conversationId) =>
      notify(() => observer.onConversation?.({ launchId, conversationId })),
    onStarted: (providerTurnId) => {
      const observedAt = deps.now();
      startedAtMs = observedAt;
      notify(() =>
        observer.onStarted?.({
          launchId,
          startedAtMs: observedAt,
          ...(providerTurnId === undefined ? {} : { providerTurnId }),
        })
      );
    },
  });

  let child: CodexProcess;
  try {
    child = deps.spawn(command);
  } catch {
    // intentional-swallow: a launch error can quote the command and its input
    return toResult(notSubmittedEvidence("launch_failed"));
  }

  // Handled before reading, so an early rejection is never left unhandled.
  const exited: Promise<CodexTurnEnd> = child.exited.then(
    (exitCode): CodexTurnEnd => ({ kind: "exited", exitCode }),
    (): CodexTurnEnd => ({ kind: "interrupted" })
  );

  try {
    for await (const chunk of child.stdout) reader.push(chunk);
  } catch {
    // intentional-swallow: reported as a typed issue. The process may still be running, so
    // waiting for its exit here could hang.
    return toResult(reader.finish({ kind: "interrupted" }));
  }

  return toResult(reader.finish(await exited));
}
