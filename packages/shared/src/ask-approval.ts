/**
 * Canonical vocabulary for "approval" values on `authorization.approve` Asks
 * (mt#3203).
 *
 * This is the SINGLE source of truth for what counts as an approve-shaped
 * token. Two independent surfaces need to agree on it:
 *
 *   - Redemption time: `.minsky/hooks/ask-verification.ts`'s
 *     `isApprovingPayload` — the guard-override verifier that decides
 *     whether an operator's response to an `authorization.approve` Ask
 *     counts as approval.
 *   - Authoring time: `asks_create`'s option validation — which rejects an
 *     `authorization.approve` Ask whose options contain no approve-shaped
 *     `value`, so the footgun is caught before the Ask is ever routed
 *     instead of surfacing as a confusing "not approved" error at merge
 *     time after the operator already approved.
 *
 * A second, independently-maintained copy of this regex in either file is
 * exactly how mt#3203 happened in the first place: the verifier's
 * vocabulary silently drifted out of the authoring path's awareness, so a
 * descriptive button label (e.g. "Approve the override and merge") became
 * an unverifiable "approval" once `asks_create` defaulted the option's
 * `value` to its `label`. Both surfaces MUST import from here — never
 * redefine the pattern locally.
 *
 * Lives in `packages/shared` (not `packages/domain`) so it can be imported
 * by BOTH sides without a layering violation: `.minsky/hooks/*` are
 * self-contained scripts that avoid importing `src/` (`.minsky/hooks/SPEC.md`)
 * but already depend on `@minsky/shared` elsewhere (e.g.
 * `record-subagent-invocation.ts` imports `@minsky/shared/safe-truncate`),
 * and `packages/domain` already declares `@minsky/shared` as a dependency —
 * so neither side needs to reach across a boundary it doesn't already cross.
 */

/**
 * Tokens that count as approval when they appear as a response/option
 * VALUE. Deliberately narrow — see `.minsky/hooks/ask-verification.ts`'s
 * `isApprovingPayload` doc for why a value must be one of these exact
 * tokens rather than resolved against an option list.
 */
export const APPROVAL_TOKEN = /^(approved?|yes)$/i;

/** Human-readable examples of accepted tokens, for warning/error messages. */
export const APPROVAL_TOKEN_EXAMPLES = ["approve", "approved", "yes"] as const;

/**
 * True when `value` is itself one of the approve-shaped tokens.
 *
 * This checks the token in isolation — it does not resolve a `{chosen}`-
 * style value against any option list. That distinction matters: the
 * verifier's `isApprovingPayload` deliberately refuses to treat "the
 * operator chose SOME option" as approval, because that would make
 * declining an authorization Ask read as approving it.
 */
export function isApproveShapedToken(value: unknown): boolean {
  return typeof value === "string" && APPROVAL_TOKEN.test(value.trim());
}

// ---------------------------------------------------------------------------
// Is this ask an approval that the operator gave?
//
// The judging part of `.minsky/hooks/ask-verification.ts` (mt#2823), kept here
// so that the merge guard and the migrate command (mt#6081) judge with the same
// code. How the ask is fetched stays with each caller. Pure: no I/O.
//
// What it requires:
//   - the ask exists
//   - its kind is exactly "authorization.approve"
//   - its state is "responded" or "closed": an ask in any other state cannot
//     carry a valid answer, and a cancelled or expired one may still hold a
//     stale approving response (mt#3007)
//   - `response.responder` is "operator". An agent can record a verified
//     operator reply from chat. A receipt saying the question was not shown
//     cannot establish approval, even with a matching answer.
//   - the response value is a structured approval
// ---------------------------------------------------------------------------

/** States in which an ask can carry an operator's answer. */
const ANSWERABLE_STATES = new Set(["responded", "closed"]);

export interface AskVerificationResult {
  verdict: "approved" | "not-approved" | "unavailable";
  detail: string;
}

/** The part of an ask that the judgment reads. */
export interface AskRow {
  id?: unknown;
  kind?: unknown;
  state?: unknown;
  response?: {
    responder?: unknown;
    payload?: unknown;
    inChat?: { questionShownBefore?: unknown } | null;
  } | null;
}

/**
 * Keys whose string value is treated as the operator's chosen response.
 *
 * `value` is the cockpit-resolve shape; `chosen`/`option` are what the inbox
 * writes when the operator picks an option button (mt#3007).
 *
 * `message` is deliberately ABSENT: a free-text prose response is not a
 * structured approval signal, and accepting one would let an agent mint
 * authorization by writing prose into an ask response.
 */
const CHOICE_KEYS = ["value", "chosen", "option"] as const;

/**
 * True when a response payload expresses approval: `{ approved: true }` or an
 * approve-shaped option value. Everything else is NOT approval, absent payloads
 * and free text included.
 *
 * A chosen value is accepted only when it is itself approve-shaped. Accepting
 * any chosen option would make DECLINING an authorization ask read as approving
 * it, which is the one error this function must never make.
 */
export function isApprovingPayload(payload: unknown): boolean {
  if (payload === null || payload === undefined) return false;
  if (typeof payload === "string") return APPROVAL_TOKEN.test(payload.trim());
  if (typeof payload === "object") {
    const rec = payload as Record<string, unknown>;
    if (rec.approved === true) return true;
    for (const key of CHOICE_KEYS) {
      const candidate = rec[key];
      if (typeof candidate === "string" && APPROVAL_TOKEN.test(candidate.trim())) return true;
    }
  }
  return false;
}

/** Judge the ask `askId` among `rows` against the approval criteria. */
export function evaluateAskRows(rows: AskRow[], askId: string): AskVerificationResult {
  const ask = rows.find((r) => typeof r.id === "string" && r.id === askId);
  if (!ask) {
    return {
      verdict: "not-approved",
      detail: `ask ${askId} not found among recent responded/closed authorization.approve asks`,
    };
  }
  if (ask.kind !== "authorization.approve") {
    return {
      verdict: "not-approved",
      detail: `ask ${askId} has kind "${String(ask.kind)}", not authorization.approve`,
    };
  }
  if (typeof ask.state !== "string" || !ANSWERABLE_STATES.has(ask.state)) {
    return {
      verdict: "not-approved",
      detail: `ask ${askId} is in state "${String(ask.state)}", not responded/closed`,
    };
  }
  const responder = ask.response?.responder;
  if (responder !== "operator") {
    return {
      verdict: "not-approved",
      detail: `ask ${askId} responder is "${String(responder ?? "absent")}", not operator`,
    };
  }
  if (ask.response?.inChat?.questionShownBefore === false) {
    return {
      verdict: "not-approved",
      detail: `ask ${askId} question was not shown before the chat reply`,
    };
  }
  if (!isApprovingPayload(ask.response?.payload)) {
    return {
      verdict: "not-approved",
      detail: `ask ${askId} response value is not an approval`,
    };
  }
  return { verdict: "approved", detail: `ask ${askId} approved by operator` };
}
