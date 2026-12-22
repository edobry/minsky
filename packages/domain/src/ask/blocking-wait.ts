import { sleep as defaultSleep } from "@minsky/shared/sleep";
import { isApproveShapedToken } from "@minsky/shared/ask-approval";
import { getLoggableErrorSummary } from "../errors/index";
import { BLOCKING_WAIT_KEY } from "./edit";
import type { Ask } from "./types";
import { askWaitForResponse, type AskWaitForResponseDependencies } from "./wait-for-response";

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
      /** Set when the wait ended early because its server restarts (mt#6021). */
      notFinished?: string;
    }
  | { status: "answered"; approved: boolean; response: NonNullable<Ask["response"]> }
  | { status: "expired" | "cancelled" | "unarmed"; approved: false; reason: string }
);

export interface BlockingWaitDependencies extends AskWaitForResponseDependencies {
  callerActorId?: string;
  claim?: boolean;
}

// Bind the receipt to the original question and owner. Even a process-scoped
// client without conversation attribution must present the original receipt.
// Compare tuples rather than object serialization (jsonb can reorder keys).
type Scope = Pick<
  Ask,
  "kind" | "title" | "question" | "options" | "contextRefs" | "parentTaskId" | "parentSessionId"
>;
function receiptHash(waiterId: string): string {
  return new Bun.CryptoHasher("sha256").update(waiterId).digest("hex");
}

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

export function blockingWaitDigest(waiterId: string, scope: Scope): string {
  const scopeHash = new Bun.CryptoHasher("sha256")
    .update(
      JSON.stringify([
        waiterId,
        scope.kind,
        scope.title,
        scope.question,
        scope.parentTaskId,
        scope.parentSessionId,
        scope.contextRefs?.map((ref) => [ref.kind, ref.ref, ref.description]),
        scope.options?.map((option) => [option.value, option.label, option.description]),
      ])
    )
    .digest("hex");
  return `${receiptHash(waiterId)}.${scopeHash}`;
}

function explicitApproval(ask: Ask, payload: unknown): boolean {
  if (ask.kind !== "authorization.approve") return false;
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
    // A transport can abandon a poll at any point. Only a separate, immediate
    // claim may remove the receipt. Even a late answer cannot turn a cancelled
    // create or renewal into a consumer.
    if (deps.claim && (original.state === "responded" || original.state === "closed")) {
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
    for (let window = 0; window < WINDOWS_PER_CALL; window++) {
      const result = await askWaitForResponse(
        { id, timeoutSeconds: POLL_SECONDS, intervalSeconds: POLL_SECONDS },
        deps
      );
      if (!result.resolved) {
        if (!result.terminal) {
          const { notFinished } = result;
          if (!notFinished) continue;
          return {
            id,
            status: "pending",
            approved: false,
            waiterId,
            notFinished,
            // An immediate call would find the same server and return at once, again and again.
            next: "Call asks_wait_for_response with this id and waiterId again in about a minute. Never recreate the Ask.",
          };
        }
        if (result.lastState === "expired" || result.lastState === "cancelled") {
          return {
            id,
            status: result.lastState,
            approved: false,
            reason: "Ended without a decision",
          };
        }
        return unarmed("Unexpected terminal state");
      }
      if (!owns(result.ask) || blockingWaitDigest(waiterId, result.ask) !== digest) {
        return unarmed("Owner or scope changed");
      }
      if (result.response.responder !== "operator") return unarmed("Non-operator response");
      return {
        id,
        status: "ready",
        approved: false,
        waiterId,
        next: "Immediately call asks_wait_for_response with this id, waiterId and claim:true. Only the returned decision counts.",
      };
    }
    return {
      id,
      status: "pending",
      approved: false,
      waiterId,
      next: "Keep this turn active. Call asks_wait_for_response with this id and waiterId until terminal. Never recreate the Ask.",
    };
  } catch (error) {
    return unarmed(getLoggableErrorSummary(error));
  }
}
