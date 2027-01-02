import { log } from "@minsky/shared/logger";
import { conversationIdFromAgentId } from "../agent-identity/format";
import { sleep as defaultSleep } from "@minsky/shared/sleep";
import { evaluateAskRows, isApproveShapedToken } from "@minsky/shared/ask-approval";
import {
  MinskyError,
  ResourceNotFoundError,
  ValidationError,
  getCauseChain,
  getLoggableErrorSummary,
} from "../errors/index";
import { clientFromAgentId } from "../runtime/harness-detection";
import { withDeadline } from "../utils/deadline";
import {
  ADOPTED_WAIT_METADATA_KEY,
  CONVERSATION_WAIT_METADATA_KEY,
  BLOCKING_WAIT_KEY,
  REPLACED_RECEIPTS_METADATA_KEY,
} from "./edit";
import { blockingWaitDigest, receiptHash } from "./receipt-digest";
import { isTerminal, type OpenAskState } from "./state-machine";
import type { Ask, AskState } from "./types";
import {
  askWaitForResponse,
  isResponseBearing,
  notifyAskWaitProgress,
  type AskWaitForResponseDependencies,
} from "./wait-for-response";
import { SERVER_RESTARTS, type EndedForRestart } from "../utils/server-restart";

// Keep the outer call short even on clients that do not request progress.
// Each inner deadline renews on the same UUID, never on the create path.
const POLL_SECONDS = 15;
const WINDOWS_PER_CALL = 3;

export type BlockingWait = { id: string } & (
  | {
      status: "pending" | "ready";
      approved: false;
      waiterId: string;
      next: string;
      /** Why the wait ended early (mt#6021). It says what happened, `next` says what to do. */
      notFinished?: string;
    }
  | { status: "answered"; approved: boolean; response: NonNullable<Ask["response"]> }
  | { status: "expired" | "cancelled" | "unarmed"; approved: false; reason: string }
);

type UnansweredEnd = Exclude<AskState, OpenAskState | "closed">;

/** Derived from the state machine, so that a final state added later ends a wait too. */
function endedUnanswered(state: AskState): state is UnansweredEnd {
  return isTerminal(state) && !isResponseBearing(state);
}

/** What a chat learns when its background wait ends. Never the answer, so never an approval. */
export type EndedWait = { id: string; ask: string; approved: false } & (
  | { status: "ready"; waiterId: string; next: string }
  | { status: UnansweredEnd | "edited" | "closed" | "unarmed"; reason: string }
);

export interface BlockingWaitDependencies extends AskWaitForResponseDependencies {
  callerActorId?: string;
  claim?: boolean;
}

export { blockingWaitDigest };

// Spend one ordinary poll interval on uncertain filing. The second retry
// waits twice as long as the first. This does not bound a known pending Ask.
const FIRST_RETRY_MS = (POLL_SECONDS * 1000) / 3;
const RECOVERY_DELAYS = [FIRST_RETRY_MS, FIRST_RETRY_MS * 2];

export async function recoverBlockingAsk(
  repo: BlockingWaitDependencies["repo"],
  waiterId: string,
  owner?: string,
  sleep: NonNullable<BlockingWaitDependencies["sleep"]> = defaultSleep
) {
  let result = await locateFiling(repo, waiterId, owner);
  for (const delay of RECOVERY_DELAYS) {
    if (result.recovery === "matched" || result.recovery === "ambiguous") break;
    await sleep(delay);
    result = await locateFiling(repo, waiterId, owner);
  }
  if (result.recovery === "matched") return result;
  return {
    ...result,
    status: "unarmed",
    reason: "Filing uncertain. Stop and report. Do not retry creation or recovery.",
  };
}

async function locateFiling(
  repo: BlockingWaitDependencies["repo"],
  waiterId: string,
  owner?: string
) {
  const matches = await repo.findBlockingWait(receiptHash(waiterId), owner?.trim() || undefined);
  const [ask] = matches;
  if (!ask) return { recovery: "not-visible", asks: [] };
  if (matches.length !== 1) return { recovery: "ambiguous", asks: [] };
  const routing = ask.state === "detected" || ask.state === "classified";
  // A response may already be recorded. Recovery only locates the row.
  return { recovery: routing ? "routing" : "matched", asks: [{ id: ask.id }] };
}

function explicitApproval(ask: Ask, payload: unknown): boolean {
  // A receipt may report an answer even when it cannot prove authorization.
  // Apply the same proof as the migration and merge guards before checking the offered choice.
  if (evaluateAskRows([ask], ask.id).verdict !== "approved") return false;
  const offered = (value: unknown) =>
    isApproveShapedToken(value) &&
    (!ask.options?.length || ask.options.some((option) => option.value === value));
  if (typeof payload === "string") return offered(payload);
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
  const record = payload as Record<string, unknown>;
  const choiceKeys = ["value", "chosen", "option"];
  // An unexplained second signal (for example a qualification in free text)
  // must be read by the owner before any action can be considered.
  if (Object.keys(record).some((key) => key !== "approved" && !choiceKeys.includes(key)))
    return false;
  const choices = choiceKeys.filter((k) => k in record).map((k) => record[k]);
  if ("approved" in record && record.approved !== true) return false;
  if (choices.length === 0) return record.approved === true;
  return offered(choices[0]) && choices.every((value) => value === choices[0]);
}

/** An answer is a receipt, never a grant. The scoped action still runs its own guards. */
export async function waitForBlockingAsk(
  id: string,
  waiterId: string,
  deps: BlockingWaitDependencies
): Promise<BlockingWait> {
  const unarmed = (reason: string): BlockingWait => ({
    id,
    status: "unarmed",
    approved: false,
    reason,
  });
  const pending = (restart?: EndedForRestart): BlockingWait => {
    const next = pendingNext(id, waiterId, deps.callerActorId);
    return {
      id,
      status: "pending",
      approved: false,
      waiterId,
      next: restart ? `${next} ${PACE_DURING_RESTART}` : next,
      ...restart,
    };
  };
  const owns = (ask: Ask) =>
    ask.id === id &&
    ask.routingTarget === "operator" &&
    ask.filedByAgentId === (deps.callerActorId?.trim() || undefined);
  try {
    const original = await deps.repo.getById(id);
    if (!original || !owns(original)) return unarmed("Missing Ask or wrong owner or route");
    const digest = blockingWaitDigest(waiterId, original);
    if (original.metadata[BLOCKING_WAIT_KEY] !== digest) {
      return unarmed("Receipt absent, already consumed or scope changed");
    }
    const readyOrUnarmed = (ask: Ask): BlockingWait => {
      if (
        !owns(ask) ||
        ask.metadata[BLOCKING_WAIT_KEY] !== digest ||
        blockingWaitDigest(waiterId, ask) !== digest
      ) {
        return unarmed("Owner, receipt or scope changed");
      }
      if (ask.response?.responder !== "operator") return unarmed("Non-operator response");
      return {
        id,
        status: "ready",
        approved: false,
        waiterId,
        next: "Immediately call asks_wait_for_response with this id, waiterId and claim:true. Only the returned decision counts.",
      };
    };
    // A transport can abandon a poll at any point. Only a separate, immediate
    // claim may remove the receipt. Even a late answer cannot turn a cancelled
    // create or renewal into a consumer.
    if (deps.claim && isResponseBearing(original.state)) {
      const claimed = await deps.repo.consumeBlockingWait(id, digest);
      if (
        !claimed ||
        !owns(claimed) ||
        blockingWaitDigest(waiterId, claimed) !== digest ||
        claimed.response?.responder !== "operator"
      )
        return unarmed("No unique operator decision for this waiter");
      return {
        id,
        status: "answered",
        response: claimed.response,
        approved: explicitApproval(claimed, claimed.response.payload),
      };
    }
    if (deps.claim) return unarmed("No decision ready to claim");
    if (
      conversationIdFromAgentId(original.filedByAgentId) &&
      !isTerminal(original.state) &&
      !isResponseBearing(original.state) &&
      original.metadata[CONVERSATION_WAIT_METADATA_KEY] !== true &&
      original.metadata[ADOPTED_WAIT_METADATA_KEY] !== true
    ) {
      try {
        await deps.repo.recordConversationWait(original, digest);
      } catch (error) {
        // A presentation failure must never cancel a valid wait or change who can claim it.
        log.warn("Could not record conversation wait", {
          id,
          error: getLoggableErrorSummary(error),
        });
      }
    }
    for (let window = 0; window < WINDOWS_PER_CALL; window++) {
      const result = await askWaitForResponse(
        { id, timeoutSeconds: POLL_SECONDS, intervalSeconds: POLL_SECONDS },
        deps
      );
      if (!result.resolved) {
        if (!result.terminal) {
          if (result.notFinished) return pending({ notFinished: SERVER_RESTARTS });
          continue;
        }
        if (endedUnanswered(result.lastState)) {
          return {
            id,
            status: result.lastState,
            approved: false,
            reason: "Ended without a decision",
          };
        }
        return unarmed("Unexpected terminal state");
      }
      return readyOrUnarmed(result.ask);
    }
    // Reconcile the final sleep interval against the live record before returning
    // pending. A state change arriving after this read is caught on the next renewal or claim.
    const latest = await deps.repo.getById(id);
    if (!latest || !owns(latest)) return unarmed("Missing Ask or wrong owner or route");
    if (endedUnanswered(latest.state)) {
      return {
        id,
        status: latest.state,
        approved: false,
        reason: "Ended without a decision",
      };
    }
    if (isResponseBearing(latest.state)) return readyOrUnarmed(latest);
    if (isTerminal(latest.state)) return unarmed("Unexpected terminal state");
    if (
      latest.metadata[BLOCKING_WAIT_KEY] !== digest ||
      blockingWaitDigest(waiterId, latest) !== digest
    ) {
      return unarmed("Receipt absent, already consumed or scope changed");
    }
    return pending();
  } catch (error) {
    return unarmed(getLoggableErrorSummary(error));
  }
}

/**
 * The command a Claude chat runs in the background so that it can end its turn.
 *
 * Claude Code starts a new turn in a chat when its background command ends, however it
 * ends. No other client is known to do that, so every other caller gets no command and
 * keeps its turn open instead.
 */
export function backgroundWaitCommand(
  id: string,
  waiterId: string,
  callerActorId: string | undefined
): string | undefined {
  if (clientFromAgentId(callerActorId) !== "claude-code") return undefined;
  return `minsky tools asks wait-for-response ${id} --waiter-id ${waiterId} --until-answered`;
}

/**
 * How a chat starts its background wait, and what it does when the wait stops
 * (`work-completion.mdc`, "Blocking operator Asks"). A create hands this out beside the
 * command, and so does a wait that is still pending.
 */
export function backgroundWaitSteps(command: string): string {
  return `If you will act on the answer, start \`${command}\` once with Bash and run_in_background:true, whatever else you are doing, then go on with other work or end your turn. It wakes you when the wait is over: read its output. Stopped by a time limit: start it again. Failed: start it once more. If it fails again or cannot run here, keep calling asks_wait-for-response with this id and waiterId. Never recreate the Ask.`;
}

function pendingNext(id: string, waiterId: string, callerActorId: string | undefined): string {
  const command = backgroundWaitCommand(id, waiterId, callerActorId);
  return command
    ? backgroundWaitSteps(command)
    : "Keep this turn active. Call asks_wait_for_response with this id and waiterId until terminal. Never recreate the Ask.";
}

const PACE_DURING_RESTART =
  "Until the server has restarted, such a call returns at once, so leave about a minute between calls.";

// Two looks a minute wake the chat within a minute of the answer.
const BACKGROUND_POLL_MS = 30_000;
// An hour of tries if they fail at once, four if none of them ever comes back. Reads are
// counted and not time, because a computer that was asleep has let time pass without trying.
const MAX_FAILED_READS = 120;
// Under TLS a read on a dead connection never settles. Without TLS the database layer ends it
// itself, at the latest after 85 seconds with its default settings (connecting included).
const READ_TIMEOUT_MS = 90_000;

/**
 * Wait for one Ask without a time limit, for a chat that has ended its turn.
 *
 * It only observes. The receipt stays in place for the claim, and the answer is left out
 * of the result, so whoever reads the result has not been given a decision. A lost wait
 * throws: the process then fails, and that wakes the chat too.
 */
export async function waitUntilAnswered(
  id: string,
  waiterId: string,
  deps: Pick<BlockingWaitDependencies, "repo" | "sleep" | "onProgress"> & {
    readTimeoutMs?: number;
  }
): Promise<EndedWait> {
  const { sleep = defaultSleep, readTimeoutMs = READ_TIMEOUT_MS } = deps;
  for (let failedReads = 0; ; await sleep(BACKGROUND_POLL_MS)) {
    let ask: Ask | null;
    try {
      ask = await withDeadline(deps.repo.getById(id), readTimeoutMs);
    } catch (error) {
      failedReads += 1;
      // The outer message of a database error is the whole query.
      const lastError = getCauseChain(error).at(-1);
      if (failedReads >= MAX_FAILED_READS) {
        throw new MinskyError(
          `The wait for ${id} is lost. The Ask could not be read ${failedReads} times in a row. Last error: ${lastError}`
        );
      }
      if (failedReads === 1) {
        notifyAskWaitProgress(
          deps.onProgress,
          `Could not read the Ask, trying again. Error: ${lastError}`
        );
      }
      continue;
    }
    failedReads = 0;
    if (!ask) throw new ResourceNotFoundError(`Ask not found: ${id}`);
    const ended = endOfWait(ask, waiterId);
    if (ended) return ended;
  }
}

/** Why the wait is over, or undefined while the Ask is still open. */
function endOfWait(ask: Ask, waiterId: string): EndedWait | undefined {
  const about = {
    id: ask.id,
    ask: `${ask.shortId ?? ask.id}: ${ask.title}`,
    approved: false as const,
  };
  if (endedUnanswered(ask.state)) {
    return { ...about, status: ask.state, reason: "Ended without a decision" };
  }
  const answered = isResponseBearing(ask.state);
  const receipt = ask.metadata[BLOCKING_WAIT_KEY];
  if (typeof receipt !== "string") {
    if (!answered) throw new ValidationError(`${about.ask} has no receipt to take an answer with`);
    return {
      ...about,
      status: "unarmed",
      reason:
        "No receipt is left on this Ask. Its answer was already taken, or it was filed without a receipt",
    };
  }
  if (receipt !== blockingWaitDigest(waiterId, ask)) {
    const mine = receiptHash(waiterId);
    if (receipt.split(".")[0] !== mine) {
      const replaced = ask.metadata[REPLACED_RECEIPTS_METADATA_KEY];
      if (!Array.isArray(replaced) || !replaced.includes(mine)) {
        throw new ValidationError(`This waiterId is not the receipt of ${about.ask}`);
      }
      return {
        ...about,
        status: "edited",
        reason:
          "The chat that filed this Ask changed it and was given a new receipt with that edit, so this receipt cannot take its answer",
      };
    }
    return {
      ...about,
      status: "edited",
      reason: "The Ask was changed after it was filed, so this receipt cannot take its answer",
    };
  }
  if (!answered) return undefined;
  if (ask.response?.responder !== "operator") {
    return {
      ...about,
      status: "closed",
      reason: `Closed by ${ask.response?.responder ?? "Minsky"}, not answered by the operator`,
    };
  }
  return {
    ...about,
    status: "ready",
    waiterId,
    next: "Call asks_wait-for-response with this id, waiterId and claim:true. Only the decision it returns counts.",
  };
}
