/**
 * Who gave an answer to an ask, decided by Minsky instead of the caller (mt#2898).
 *
 * `operator` on an answer is what the merge guard, the ask-permission bridge and
 * a blocking wait read as the operator's own decision. It used to be whatever
 * the caller wrote, and the default. Here it follows from how the answer came in:
 *
 * - **Not from a terminal** (MCP): an agent. Its id is set by the server; without
 *   one, the answer is still not the operator's.
 * - **From a terminal that belongs to an agent client** (Claude Code, Codex): that
 *   agent. Cursor is not told apart, because its variables are also set in a
 *   terminal a person types in.
 * - **From any other terminal**: the operator, or the other name the caller gave.
 *   A weaker name is never raised to `operator`.
 *
 * This ends mistaken attribution, not forgery: a program on the operator's
 * machine can clear the variables or use the local Cockpit.
 */
import { resolveCallerActorId } from "@minsky/domain/agent-identity/caller";
import { respondAndCloseAsk, type AskRepository } from "@minsky/domain/ask/repository";
import type { AnswerPath, Ask } from "@minsky/domain/ask/types";
import { detectAgentHarness } from "@minsky/domain/runtime/harness-detection";

export const OPERATOR = "operator";
const UNIDENTIFIED_AGENT = "unknown:caller:unidentified";

export interface AnswerSource {
  responder: string;
  answeredVia: AnswerPath;
}

/** The agent whose shell this process runs in, or `null` in an ordinary terminal. */
export function agentOfThisShell(): string | null {
  const named = resolveCallerActorId();
  if (named) return named;
  if (detectAgentHarness() === "claude-code")
    return "com.anthropic.claude-code:caller:unidentified";
  const codexThread = process.env.CODEX_THREAD_ID?.trim() || process.env.CODEX_SESSION_ID?.trim();
  return codexThread ? `com.openai.codex:conv:${codexThread}` : null;
}

export function resolveAnswerSource(input: {
  /** `CommandExecutionContext.interface`. Anything but `cli` counts as an agent. */
  interface: string | undefined;
  /** Set by the MCP server, which overwrites any value the caller sent. */
  callerActorId?: string;
  /** The name the caller asked for. */
  requested?: string;
  shellAgent?: () => string | null;
}): AnswerSource {
  if (input.interface !== "cli") {
    return { responder: input.callerActorId?.trim() || UNIDENTIFIED_AGENT, answeredVia: "mcp" };
  }
  const agent = (input.shellAgent ?? agentOfThisShell)();
  return { responder: agent ?? (input.requested?.trim() || OPERATOR), answeredVia: "cli" };
}

/** What an agent has to know about the answer it just recorded, or `undefined`. */
export function describeAgentAnswer(ask: Ask, source: AnswerSource): string | undefined {
  if (source.responder === OPERATOR) return undefined;
  if (ask.routingTarget && ask.routingTarget !== OPERATOR) return undefined;
  return (
    `Recorded as an answer from ${source.responder}, not from the operator. ` +
    "This ask is now closed and the operator can no longer answer it. It opens no guard, and a " +
    "blocking wait on it ends without a decision. If the operator's decision is needed, " +
    "file a new ask and leave it for the Cockpit."
  );
}

/**
 * Typed input for `respondToAsk`.
 *
 * NOT a handler annotation type (mt#2779): the `asks.respond` execute handler
 * derives its params from the map by inference; this type only covers direct
 * programmatic callers of the helper.
 */
// eslint-disable-next-line custom/no-hand-rolled-command-params -- internal-helper input type for direct programmatic callers, not a handler annotation (mt#2779)
export interface RespondToAskParams extends AnswerSource {
  id: string;
  message: string;
}

/**
 * Result shape returned by `respondToAsk`. Always reflects the closed Ask
 * (post `responded → closed` walk) so callers see the final state, not the
 * intermediate `responded`.
 */
export type RespondToAskResult = {
  ask: Ask;
  /** Set when an agent answered: whose answer was recorded, and what it does not do. */
  notice?: string;
};

/**
 * Validate inputs to `respondToAsk`. Mirrors the zod schema on the
 * `asks.respond` shared command. The schema applies trim() at the surface;
 * this helper applies the same enforcement so direct programmatic callers
 * see the same validation behavior.
 */
function validateRespondParams(params: RespondToAskParams): void {
  if (!params.id || params.id.trim() === "") {
    throw new Error("asks.respond: id is required and must not be empty");
  }
  if (!params.message || params.message.trim() === "") {
    throw new Error("asks.respond: message is required and must not be empty");
  }
  if (params.responder.trim() === "") {
    throw new Error("asks.respond: responder must not be empty");
  }
}

/**
 * Record an answer to a suspended Ask, under the name and path the calling surface decided.
 *
 * Walks the persisted Ask atomically from `"suspended"` to `"closed"` via
 * `repo.respondAndClose`, recording the operator's message as the response
 * payload and `attentionCost` on the closed row (per the `Ask.response`
 * contract in `types.ts` — "`attentionCost` is filled on close").
 *
 * Atomicity (concurrency safety): the underlying `respondAndClose` uses
 * optimistic-concurrency in the Drizzle backend (`WHERE state = 'suspended'`),
 * so a concurrent cancel/expire/close between read and write surfaces a
 * `ConcurrentTransitionError` rather than leaving the Ask stuck in a
 * partially-updated state. The Fake backend mirrors the same precondition.
 *
 * Pre-conditions (validated up front; throw clear errors on violation):
 *   - `params.id` is a non-empty string.
 *   - `params.message` is a non-empty (post-trim) string.
 *   - Ask exists (`repo.getById` returns non-null).
 *   - Ask is in `"suspended"` state. Earlier states (detected/classified/routed)
 *     mean no transport has dispatched yet; terminal states
 *     (closed/cancelled/expired) cannot be responded to.
 *
 * Note: at v1, `routingTarget === "operator"` is NOT enforced. The router
 * (`policyFirstRoute`) does not persist `routingTarget`, so the persisted
 * row keeps `routingTarget = undefined`. By elimination at v1, every Ask
 * that legitimately reaches `"suspended"` is operator-bound. When a non-
 * operator transport starts using `"suspended"`, re-introduce a gate here.
 *
 * Per mt#454 slim research output (Q3): v1 verb set is `list` + `respond`
 * only. `claim` / `release` / `close` / `reopen` are deferred to mt#454-impl.
 */
export async function respondToAsk(
  repo: AskRepository,
  params: RespondToAskParams
): Promise<RespondToAskResult> {
  validateRespondParams(params);

  // Trim before constructing the payload so direct programmatic callers
  // see the same normalized message that CLI/MCP callers do (the schema
  // applies trim() at the surface).
  const message = params.message.trim();

  // Delegates the suspended-state precondition check, responder trimming,
  // and ConcurrentTransitionError handling to the shared domain function
  // (mt#2615) — this surface's only job is to shape the plain-message
  // payload and the fixed inbox/CLI attentionCost.
  const { ask } = await respondAndCloseAsk(repo, {
    id: params.id,
    responder: params.responder,
    answeredVia: params.answeredVia,
    payload: { message },
    attentionCost: {
      // The operator responded via the inbox/CLI surface. The original
      // transport is preserved on the Ask record; the attentionCost.transport
      // here records the surface that *resolved* it.
      transport: "inbox",
      resolvedIn: "inbox",
      // operatorCost is intentionally absent at v1 — deferred to mt#454-impl
      // along with claim/release semantics.
    },
  });

  return { ask };
}
