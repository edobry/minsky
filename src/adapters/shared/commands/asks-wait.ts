/**
 * `asks.wait-for-response` — its parameters, and which of the three waits a call runs.
 *
 * Its own module, like `asks-repair.ts`, because `asks.ts` sits at the 1500-line ESLint
 * cap. The registration stays there. This module imports nothing from `./asks`, so there
 * is no import cycle to reason about.
 */

import { z } from "zod";
import {
  noteContainsQuestionSentence,
  QUESTION_IN_NOTE_GUIDANCE,
} from "@minsky/domain/ask/note-question-sentence";
import {
  waitForBlockingAsk,
  waitUntilAnswered,
  type BlockingWait,
  type BlockingWaitDependencies,
  type EndedWait,
} from "@minsky/domain/ask/blocking-wait";
import {
  askWaitForResponse,
  type AskWaitForResponseResult,
} from "@minsky/domain/ask/wait-for-response";
import {
  BLOCKING_WAIT_KEY,
  EDIT_HISTORY_METADATA_KEY,
  REPLACED_RECEIPTS_METADATA_KEY,
} from "@minsky/domain/ask/edit";
import { isTerminal } from "@minsky/domain/ask/state-machine";
import type { Ask } from "@minsky/domain/ask/types";
import { getLoggableErrorSummary, ValidationError } from "@minsky/domain/errors/index";
import { log } from "@minsky/shared/logger";
import type { CommandExecutionContext, InferParams } from "../command-registry";
import { PENDING_PRESENTATION } from "./asks-packaging-reminder";

export const READ_FULL_ANSWER =
  "Read the entire response.payload and response.note together before summarizing or acting. " +
  "Keep the choice, written reply and any limits together. A note can narrow or redirect the work " +
  "and never grants extra authority. On conflict, stop the broader action. " +
  "For a numbered chat reply read only this Ask's response.inChat.part. Otherwise read the relevant " +
  "words in response.inChat.message. The recorder's inChat.note is separate.";

export const ASKS_WAIT_DESCRIPTION = [
  "Wait for an answer, cancellation, expiry or timeout. A wake or ready signal carries no decision.",
  "With a waiterId, only the owner may act once on a successful claim.",
  READ_FULL_ANSWER,
  "This command does not change task status.",
  "A Claude chat does not hold its turn for this. It runs the waitCommand from asks.create in the " +
    "background and is woken when that wait ends, even hours later. The wait ends with the app that " +
    "started it, and pauses while the computer sleeps.",
  "`id` accepts a full UUID, an unambiguous prefix (>=8 hex chars, mt#2696), " +
    "or an `ask#N` short id (mt#2965).",
].join(" ");

/**
 * Parameters for `asks.wait-for-response`. The registration adds `callerActorId`.
 *
 * ## `timeoutSeconds` over MCP — fixed by mt#1576, and why it was broken
 *
 * The transport underneath the MCP shim applies an IDLE timeout, so a command
 * holding a request open while emitting nothing is closed before the requested
 * budget elapses (~225 s measured 2026-08-22 on the sibling
 * `deployment.wait-for-latest`). `context.onProgress?.()` (mt#2677) is the
 * mechanism that defeats it: a progress notification is transport activity.
 *
 * Until mt#1576 the emitters were only the PR-polling commands
 * (`session.pr.checks`, `session.pr.wait-for-review`, and `session.pr.drive`
 * through its delegation to the latter), and this command was not among them —
 * its execute handler did not even take a `ctx`. **It now emits once per poll**,
 * so the `[1, 1800]` clamp below is reachable over MCP as well as on the CLI.
 *
 * Mechanism: **mt#1576** Occurrence 8, and Occurrence 9 FINAL's controlled A/B.
 * Transport-side decision: **mt#4455** (the shim's ABSOLUTE bound, sized above
 * 1800 s — a different bound from the idle one this addresses).
 */
export const asksWaitParams = {
  untilAnswered: {
    schema: z.boolean(),
    required: false,
    description:
      "Wait without a time limit, in a command that a chat started in the background before it ended its turn. " +
      "Needs --waiter-id. Ends when the Ask is answered, cancelled, expired or edited, and says which. " +
      "Never prints the answer.",
    // A tool call that waits like this would hold the turn it is meant to free.
    mcpHidden: true,
  },
  claim: {
    schema: z.boolean(),
    required: false,
    description:
      "Only after ready, claim the recorded operator decision once with its waiterId. " +
      "Read response.payload and response.note together. The approval flag alone is insufficient.",
  },
  waiterId: {
    schema: z.string().uuid(),
    description:
      "Receipt from create to adopt or renew, or claim after ready. Pass it unchanged with the original id. Uses short renewable windows instead of manual polling settings.",
    required: false,
  },
  id: {
    schema: z.string().trim().min(1),
    description: "Ask ID (UUID) to wait on until it reaches responded/closed",
    required: true,
  },
  timeoutSeconds: {
    schema: z.number().int().positive(),
    description:
      "Max seconds to wait (default 600; clamped to [1, 1800]). " +
      "Reports progress on pending polls when supported. Client timeouts may be shorter.",
    required: false,
    defaultValue: 600,
  },
  intervalSeconds: {
    schema: z.number().int().positive(),
    description: "Polling interval in seconds (default 15; clamped to [5, 60])",
    required: false,
    defaultValue: 15,
  },
};

type AsksWaitParams = Partial<InferParams<typeof asksWaitParams>>;

export function validateAsksWait(params: AsksWaitParams, ctx: CommandExecutionContext): void {
  if (params.untilAnswered) {
    if (ctx.interface !== "cli")
      throw new ValidationError("untilAnswered works on the command line only");
    if (!params.waiterId) throw new ValidationError("--until-answered needs --waiter-id");
    if (params.claim)
      throw new ValidationError("--until-answered only waits. Claim in a separate call");
  }
  if (params.claim && !params.waiterId) {
    throw new ValidationError("A claim requires the original waiterId");
  }
}

const CLAIM_LIMITS = "Notes add no authority. Stop on conflict.";
const READ_BOTH = "Read payload and note together.";
const APPROVED = `Claimed approval. This chat may act on it once. ${CLAIM_LIMITS}`;
const APPROVED_WITH_CONTEXT = `${READ_BOTH} Act once within the stated limits. ${CLAIM_LIMITS}`;
const NOT_A_YES = `${READ_BOTH} Claimed, not a plain yes. No approval. ${CLAIM_LIMITS}`;
const CLAIMED_ANSWER = `${READ_BOTH} This approves nothing beyond its own words. ${CLAIM_LIMITS}`;
const UNKNOWN_QUESTION = `${READ_BOTH} Type unknown. Do not act on this as approval. ${CLAIM_LIMITS}`;
const READ_AFTER_EDIT =
  "Unverified current receipt — do not act or refile. Need a successful claim or separate explicit operator confirmation.";
const NOT_CLAIMED =
  "Not claimed yet: do not act until claim: true returns the decision. A timeout is no yes.";
const NO_ANSWER = "No answer to act on: do not act. A timeout is no yes.";
// Neither sentence sends the agent to file again: a gated action waits for a claim or for the
// operator's separate confirmation (`work-completion.mdc`, "Blocking operator Asks").
const NOT_THE_OPERATOR =
  "The operator did not answer: no yes from them, nothing to claim. Do not act until they confirm separately.";
const EDITED =
  "The Ask was edited: do not act or refile. Read it by id only to report; go on only if the operator confirms separately.";

type WaitResult = AskWaitForResponseResult | BlockingWait | EndedWait;

/**
 * Whether this chat may act on what the wait returned (mt#6160), or nothing where that
 * is not known: an operator's answer that this receipt no longer stands for, or one on
 * an Ask filed without a receipt.
 */
async function mayActOn(
  result: WaitResult,
  id: string,
  repo: BlockingWaitDependencies["repo"]
): Promise<string | undefined> {
  if (!("status" in result)) {
    if (!result.resolved) return NO_ANSWER;
    if (result.response.responder !== "operator") return NOT_THE_OPERATOR;
    return unclaimedAnswer(result.ask);
  }
  switch (result.status) {
    case "answered": {
      if (result.approved) {
        return result.response.note || result.response.inChat ? APPROVED_WITH_CONTEXT : APPROVED;
      }
      const ask = await readAsk(id, repo);
      if (!ask || ask.id !== id) return UNKNOWN_QUESTION;
      return ask.kind === "authorization.approve" ? NOT_A_YES : CLAIMED_ANSWER;
    }
    case "ready":
      return NOT_CLAIMED;
    case "closed":
      return NOT_THE_OPERATOR;
    case "edited":
      return EDITED;
    case "unarmed": {
      // `unarmed` covers several ends, so the record says which this is.
      const ask = await readAsk(id, repo);
      if (!ask) return undefined;
      if (!ask.response) return editedSinceFiled(ask) ? EDITED : NO_ANSWER;
      return ask.response.responder === "operator" ? undefined : NOT_THE_OPERATOR;
    }
    default:
      return NO_ANSWER;
  }
}

/**
 * The fields a blocking-wait receipt is made over, by their `asks.edit` and `asks.repair` names.
 * A test compares this with what `blockingWaitDigest` reads.
 */
export const RECEIPT_FIELDS = new Set([
  "title",
  "question",
  "options",
  "contextRefs",
  "parentTaskId",
]);

function editedSinceFiled(ask: Ask): boolean {
  const history = ask.metadata[EDIT_HISTORY_METADATA_KEY];
  if (!Array.isArray(history)) return false;
  return history.some((note: { fields?: string[] }) =>
    note.fields?.some((field) => RECEIPT_FIELDS.has(field))
  );
}

function unclaimedAnswer(ask: Ask): string | undefined {
  if (typeof ask.metadata[BLOCKING_WAIT_KEY] !== "string") return undefined;
  if (!editedSinceFiled(ask)) return NOT_CLAIMED;
  // A filer can receive a replacement on edit. A read cannot prove this caller holds
  // it or that it still matches. Only ready followed by a successful claim can do so.
  const replaced = ask.metadata[REPLACED_RECEIPTS_METADATA_KEY];
  return Array.isArray(replaced) && replaced.length > 0 ? READ_AFTER_EDIT : EDITED;
}

/**
 * The same rule for an Ask that is only read (`asks.get`, mt#6189). Nothing where the
 * answer is not the operator's to give, where none is shown, or for an operator's answer on
 * an Ask that holds no receipt.
 */
export function mayActOnRead(ask: Ask): string | undefined {
  if (ask.routingTarget && ask.routingTarget !== "operator") return undefined;
  const receipt = typeof ask.metadata[BLOCKING_WAIT_KEY] === "string";
  if (ask.response) {
    if (ask.response.responder !== "operator") return NOT_THE_OPERATOR;
    return unclaimedAnswer(ask);
  }
  return receipt && isTerminal(ask.state) ? NO_ANSWER : undefined;
}

/** A failed read must not cost the caller the result it already has. */
async function readAsk(id: string, repo: BlockingWaitDependencies["repo"]) {
  try {
    return await repo.getById(id);
  } catch (error) {
    log.warn("Could not read the Ask to word the answer of its wait", {
      id,
      error: getLoggableErrorSummary(error),
    });
    return null;
  }
}

export async function runAsksWait(
  params: AsksWaitParams & { id: string; callerActorId?: string },
  ctx: CommandExecutionContext,
  deps: Pick<BlockingWaitDependencies, "repo" | "now" | "sleep">
) {
  const result = await waitForAsk(params, ctx, deps);
  const mayAct = await mayActOn(result, params.id, deps.repo);
  if ("response" in result && result.response.responder === "operator") {
    // Keep the complete, original response and its limits ahead of a long Ask or a bare
    // approval flag in text clients. Do not copy any answer into a wake or an error.
    const { response, ...rest } = result;
    // A typed limit can live only in the chat message or the numbered part, even on a claim.
    const answer = { answerGuidance: READ_FULL_ANSWER, response, ...rest };
    const questionInNote =
      params.claim && mayAct && response.note && noteContainsQuestionSentence(response.note)
        ? QUESTION_IN_NOTE_GUIDANCE
        : undefined;
    const merged = questionInNote ? { ...answer, questionInNote } : answer;
    return mayAct ? { mayAct, ...merged } : merged;
  }
  return mayAct ? { ...result, mayAct } : result;
}

async function waitForAsk(
  params: AsksWaitParams & { id: string; callerActorId?: string },
  ctx: CommandExecutionContext,
  deps: Pick<BlockingWaitDependencies, "repo" | "now" | "sleep">
): Promise<AskWaitForResponseResult | BlockingWait | EndedWait> {
  const { id, waiterId } = params;
  if (waiterId && params.untilAnswered) {
    // For whoever looks into the running command. Only its end wakes the chat.
    return waitUntilAnswered(id, waiterId, { ...deps, onProgress: (line) => log.cliWarn(line) });
  }
  if (waiterId) {
    const wait = await waitForBlockingAsk(id, waiterId, {
      ...deps,
      claim: params.claim,
      callerActorId: params.callerActorId,
      onProgress: ctx.onProgress,
    });
    // Creation has a packaging reminder. Renewal, including after recovery,
    // returns just this wait. A restart can cut it short before the last read.
    if (wait.status !== "pending" || wait.notFinished !== undefined) return wait;
    return { ...wait, next: `${wait.next} ${PENDING_PRESENTATION}` };
  }
  return askWaitForResponse(
    { id, timeoutSeconds: params.timeoutSeconds, intervalSeconds: params.intervalSeconds },
    // mt#1576: without progress the transport's idle timeout ends this well
    // below its own 1800s ceiling.
    { repo: deps.repo, onProgress: ctx.onProgress }
  );
}
