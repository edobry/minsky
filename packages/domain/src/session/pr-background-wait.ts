/**
 * The review wait a chat can start in the background instead of holding its turn (mt#6293).
 *
 * The command ends when the review is in (and, after an approval, the checks), and its end wakes
 * the chat. Modelled on `backgroundWaitCommand` in `../ask/blocking-wait.ts`.
 */
import { clientFromAgentId } from "../runtime/harness-detection";
import { log } from "@minsky/shared/logger";
import { getLoggableErrorSummary } from "../errors/index";

/** `session.pr.drive`'s declared maximum: the command must outlast a slow review. */
export const BACKGROUND_REVIEW_TIMEOUT_SECONDS = 1800;
export const BACKGROUND_CHECKS_TIMEOUT_SECONDS = 1800;

/** A task or session id that stays inside single quotes. */
const QUOTABLE = /^[A-Za-z0-9#_.:-]+$/;

export interface PrBackgroundWait {
  waitCommand: string;
  waitNext: string;
}

export interface PrBackgroundWaitInput {
  task?: string;
  sessionId?: string;
  /** The server-resolved caller. Only Claude Code wakes a chat when a background command ends. */
  callerActorId?: string;
}

export function prBackgroundWait(input: PrBackgroundWaitInput): PrBackgroundWait | undefined {
  const client = input.callerActorId ? clientFromAgentId(input.callerActorId) : null;
  if (client !== "claude-code" && client !== "cursor" && client !== "grok") {
    return undefined;
  }
  const flag = input.task ? "--task" : "--session-id";
  const id = input.task ?? input.sessionId;
  if (!id || !QUOTABLE.test(id)) return undefined;

  const waitCommand =
    `minsky session pr drive ${flag} '${id}' ` +
    `--review-timeout-seconds ${BACKGROUND_REVIEW_TIMEOUT_SECONDS} ` +
    `--checks-timeout-seconds ${BACKGROUND_CHECKS_TIMEOUT_SECONDS}`;

  if (client === "cursor" || client === "grok") {
    return {
      waitCommand,
      waitNext:
        "Use one wait for this review, never two. Grok Build / Cursor serializes all Minsky MCP " +
        "calls across conversations behind a single lock, so run waitCommand once in your Shell " +
        "tool instead of calling session_pr_drive or session_pr_wait-for-review over MCP. Read " +
        "its output when it finishes. If a time limit stopped the command or it failed, check " +
        "once with session_pr_get or follow the reviewer-silence steps of the merge-coordination " +
        "skill. A worker does not start it: put waitCommand in your hand-back.",
    };
  }

  return {
    waitCommand,
    waitNext:
      "Use one wait for this review, never two. Only if you supervise other work and must not " +
      "hold your turn: instead of a wait tool, start waitCommand once with Bash and " +
      "run_in_background:true, end your turn, and read its output when it wakes you. Any other " +
      "chat waits with session_pr_wait-for-review or session_pr_drive in the turn and does not " +
      "end it. If a time limit stopped the command or it failed, start it once more; if that " +
      "one stops or fails too, read the state once with session_pr_drive and follow the " +
      "reviewer-silence steps of the merge-coordination skill. A worker does not start it: put " +
      "waitCommand in your hand-back.",
  };
}

export interface AfterPushInput {
  pushed: boolean | undefined;
  sessionId: string | undefined;
  callerActorId?: string;
  getSession: (
    sessionId: string
  ) => Promise<{ taskId?: string; pullRequest?: { state?: string } } | null | undefined>;
}

/** The wait for a `session.commit` result: only a push to an open pull request starts a review. */
export async function backgroundWaitAfterPush(
  input: AfterPushInput
): Promise<PrBackgroundWait | undefined> {
  if (!input.pushed || !input.sessionId || !input.callerActorId) return undefined;
  try {
    const record = await input.getSession(input.sessionId);
    if (record?.pullRequest?.state !== "open") return undefined;
    return prBackgroundWait({
      task: record.taskId,
      sessionId: input.sessionId,
      callerActorId: input.callerActorId,
    });
  } catch (error) {
    // The commit and push stand; only the convenience field is left out.
    log.debug(`No background review wait: ${getLoggableErrorSummary(error)}`);
    return undefined;
  }
}
