/**
 * Starts a Claude cloud session, or queues a message into a saved one, through an injected
 * process. Each call submits at most once: an unconfirmed result may already be running at the
 * provider, so nothing here retries.
 */
import {
  claudeNotSubmitted,
  createClaudeStartReader,
  isClaudeSessionId,
  readClaudeFollowUp,
  type ClaudeCloudEvidence,
  type ClaudeProcessEnd,
} from "@minsky/domain/session/cloud/claude-session";

export type ClaudeCloudRequest = {
  /** Chosen upstream; ties the result and notifications to one invocation. */
  launchId: string;
  /**
   * An absolute path on this machine. A new session takes its repository and branch from this
   * directory's GitHub remote, so the branch must be pushed. The program has no option for either.
   */
  directory: string;
  brief: string;
} & (
  | {
      kind: "start";
      /** The cloud environment (`env_...`) for this session only. Without it, the user's default. */
      environmentId?: string;
      /** The session's display name. Without it, Claude takes one from the first message. */
      name?: string;
    }
  | { kind: "follow-up"; sessionId: string }
);

export interface ClaudeCommand {
  program: "claude";
  args: string[];
  directory: string;
  /** The program refuses to start a cloud session when its output is not a terminal. */
  terminal: boolean;
  /** Written to standard input, which is then closed. `null` leaves the input empty. */
  stdin: string | null;
}

export interface ClaudeProcess {
  /** The terminal's output, or standard output when there is no terminal. */
  output: AsyncIterable<Uint8Array>;
  /** Exit code, or `null` when the process was killed. */
  exited: Promise<number | null>;
}

export interface ClaudeCloudDependencies {
  /**
   * Must throw only when no process started. Without a terminal it must discard or drain standard
   * error itself, so that a full pipe cannot stall the process.
   */
  spawn: (command: ClaudeCommand) => ClaudeProcess;
  now: () => number;
}

export interface ClaudeCloudObserver {
  /** A new session's id, before the program ends. Save it here: a lost process keeps it. */
  onSession?: (event: { launchId: string; sessionId: string }) => void | Promise<void>;
}

export type ClaudeCloudResult = ClaudeCloudEvidence & {
  launchId: string;
  requestedAtMs: number;
  endedAtMs: number;
  /** The observer threw or rejected, so the caller may not have saved the session. */
  notificationFailed: boolean;
};

// Linux refuses a single argument over 128 KiB, and a new session's brief is an argument.
const MAX_BRIEF_BYTES = 100_000;
const ENVIRONMENT_ID = /^env_[A-Za-z0-9]+$/;
// `claude --cloud <value>` attaches to an existing session when the value names one.
const NAMES_A_SESSION = /^(?:(?:session|cse)_[A-Za-z0-9]+|https?:\/\/claude\.ai\/\S*)$/;

function isStartBrief(brief: string): boolean {
  return (
    !brief.startsWith("-") &&
    !brief.includes("\0") &&
    !NAMES_A_SESSION.test(brief.trim()) &&
    new TextEncoder().encode(brief).length <= MAX_BRIEF_BYTES
  );
}

function isSessionName(name: string): boolean {
  return name.trim() !== "" && !name.startsWith("-") && !/\p{Cc}/u.test(name);
}

/**
 * `--settings` counts for this one call, so the user's saved default stays as it is. The option
 * `--environment` is no substitute: it takes a self-hosted environment.
 */
function environmentArgs(environmentId: string | undefined): string[] {
  if (environmentId === undefined) return [];
  return ["--settings", JSON.stringify({ remote: { defaultEnvironmentId: environmentId } })];
}

function buildCommand(request: ClaudeCloudRequest): ClaudeCommand | undefined {
  const { launchId, directory, brief } = request;
  if (launchId.trim() === "" || brief.trim() === "" || !directory.startsWith("/")) return undefined;
  if (request.kind === "start") {
    const { environmentId, name } = request;
    if (!isStartBrief(brief)) return undefined;
    if (name !== undefined && !isSessionName(name)) return undefined;
    if (environmentId !== undefined && !ENVIRONMENT_ID.test(environmentId)) return undefined;
    return {
      program: "claude",
      args: [
        ...environmentArgs(environmentId),
        ...(name === undefined ? [] : ["--name", name]),
        "--cloud",
        brief,
      ],
      directory,
      terminal: true,
      stdin: null,
    };
  }
  if (!isClaudeSessionId(request.sessionId)) return undefined;
  return {
    program: "claude",
    args: ["-p", "--cloud", request.sessionId, "--output-format", "json"],
    directory,
    terminal: false,
    stdin: brief,
  };
}

/** Feeds the output to `push` and returns how the process ended. */
async function drain(
  child: ClaudeProcess,
  push: (chunk: Uint8Array) => unknown
): Promise<ClaudeProcessEnd> {
  // Handled before reading, so an early rejection is never left unhandled.
  const exited = child.exited.then(
    (exitCode): ClaudeProcessEnd => ({ kind: "exited", exitCode }),
    (): ClaudeProcessEnd => ({ kind: "interrupted" })
  );
  try {
    for await (const chunk of child.output) push(chunk);
  } catch {
    // intentional-swallow: reported as a typed issue. The process may still be running, so
    // waiting for its exit here could hang.
    return { kind: "interrupted" };
  }
  return exited;
}

export async function runClaudeCloudRequest(
  request: ClaudeCloudRequest,
  deps: ClaudeCloudDependencies,
  observer: ClaudeCloudObserver = {}
): Promise<ClaudeCloudResult> {
  const { launchId } = request;
  const requestedAtMs = deps.now();
  let notification = Promise.resolve();
  let notificationFailed = false;

  const toResult = async (evidence: ClaudeCloudEvidence): Promise<ClaudeCloudResult> => {
    const endedAtMs = deps.now();
    await notification;
    return { launchId, ...evidence, requestedAtMs, endedAtMs, notificationFailed };
  };

  const command = buildCommand(request);
  if (!command) return toResult(claudeNotSubmitted("invalid_input"));

  let child: ClaudeProcess;
  try {
    child = deps.spawn(command);
  } catch {
    // intentional-swallow: a launch error can quote the command and its brief
    return toResult(claudeNotSubmitted("launch_failed"));
  }

  if (request.kind === "follow-up") {
    const chunks: Uint8Array[] = [];
    const end = await drain(child, (chunk) => chunks.push(chunk));
    return toResult(readClaudeFollowUp(request.sessionId, Buffer.concat(chunks), end));
  }

  const reader = createClaudeStartReader((sessionId) => {
    notification = notification
      .then(() => observer.onSession?.({ launchId, sessionId }))
      .catch(() => {
        // intentional-swallow: the result flags the failure without exposing error details
        notificationFailed = true;
      });
  });
  return toResult(reader.finish(await drain(child, (chunk) => reader.push(chunk))));
}
