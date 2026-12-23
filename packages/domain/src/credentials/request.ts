/**
 * Agent-initiated credential request (mt#4030).
 *
 * Gives an agent a way to ASK the principal for a credential it cannot read,
 * without the value ever entering the transcript. Every function here is pure:
 * the request is BUILT here, the satisfaction decision is MADE here, and the IO
 * (creating the ask, reading the credential listing, closing the ask) lives in
 * the callers — so the whole decision surface is testable with no database and
 * no network.
 *
 * **Data-path invariant.** The credential value travels browser → cockpit server
 * → `~/.config/minsky/config.yaml` and touches nothing in this module. There is
 * deliberately no parameter, field, or return value here capable of carrying a
 * secret; see `mem#564` for why chat is the forbidden transport (the transcript
 * is persisted to disk AND ingested into the transcripts DB).
 *
 * @see docs/architecture/adr-008-attention-allocation-subsystem.md — the ask entity
 * @see packages/domain/src/credentials/providers/index.ts — the provider registry
 */
import {
  CREDENTIAL_REQUEST_METADATA_KEY,
  readCredentialRequest,
} from "@minsky/shared/credential-request";
import type { CredentialRequestPayload } from "@minsky/shared/credential-request";
import type { Ask, AskKind } from "../ask/types";
import {
  isPendingRequestState,
  selectPendingPresenceRequests,
  selectSatisfiedPresenceRequests,
  type PresenceRequestShape,
} from "../ask/presence-backed-request";
import type { CredentialProvider } from "./types";

/**
 * The payload contract is defined in `@minsky/shared` and re-exported here.
 *
 * Both sides need it — this module builds and resolves the request, and the
 * browser-bundled cockpit reads it off an ask to pick a render mode — and this
 * module is Node-reaching, so the browser cannot import it
 * (`custom/no-node-import-in-cockpit-web`, mt#3239). Re-exported rather than
 * redefined so the key string has exactly one definition.
 */
export {
  CREDENTIAL_REQUEST_METADATA_KEY,
  readCredentialRequest,
  type CredentialRequestPayload,
} from "@minsky/shared/credential-request";

/**
 * The kind a credential request is filed under.
 *
 * `authorization.approve`, NOT the semantically-nearer `capability.escalate`:
 * per `pickTransport` (`../ask/router.ts`) that kind binds to `subagent`, which
 * would route a request for an operator-held secret to an agent holding
 * strictly fewer capabilities than the one that asked. This kind binds to the
 * operator inbox, which is where a human can actually answer it.
 *
 * That choice carries a known exposure — see {@link isPolicyResolved}.
 */
export const CREDENTIAL_REQUEST_ASK_KIND: AskKind = "authorization.approve";

/** Inputs for {@link buildCredentialRequestAsk}. Carries no secret-shaped field. */
export interface BuildCredentialRequestInput {
  /** The registered provider whose credential is wanted. */
  readonly provider: CredentialProvider;
  /** Human-readable reason shown to the principal — why this is needed now. */
  readonly reason: string;
  /** Task this request blocks, when there is one. */
  readonly parentTaskId?: string;
  /**
   * The parent's status at the moment it was blocked (mt#4486).
   *
   * The CALLER decides this and passes it in — this builder is pure and cannot
   * read a task. Omitted when there is no parent, or when the parent could not
   * be blocked, and its absence is what tells the resolver there is nothing to
   * release.
   */
  readonly parentEntryStatus?: string;
}

/** The ask-shaped result: exactly the fields a caller passes to ask creation. */
export interface CredentialRequestAskDraft {
  readonly kind: AskKind;
  readonly title: string;
  readonly question: string;
  readonly parentTaskId?: string;
  readonly metadata: Record<string, unknown>;
}

/**
 * Build the ask for a credential request.
 *
 * Pure — returns the draft rather than creating anything, so the wording, the
 * metadata shape, and the absence of any value-bearing field are all assertable
 * without a repository.
 *
 * Wording notes, both load-bearing rather than stylistic:
 * - The provider's `acquireUrl` is embedded, which is what keeps the body clear
 *   of the form-lint `portal-no-link` check — a request that names a dashboard
 *   without linking it makes the principal go find it.
 * - The body says "project" rather than "production" and states plainly that
 *   nothing is broken. A credential request is an operator-only chore but NOT a
 *   severity event, so it must not read like one; per
 *   `communication-contract.mdc` both halves are required for the severity
 *   marker and only one holds here.
 */
export function buildCredentialRequestAsk(
  input: BuildCredentialRequestInput
): CredentialRequestAskDraft {
  const { provider, reason, parentTaskId, parentEntryStatus } = input;
  const payload: CredentialRequestPayload = {
    provider: provider.id,
    // Only when there is actually a parent to release — a stray entry status
    // with no `parentTaskId` would give the resolver a task id it does not have.
    ...(parentTaskId && parentEntryStatus ? { parentEntryStatus } : {}),
  };

  const question = [
    `**I need the ${provider.displayName} credential. Please enter it below; it goes straight to the credential store and never through this conversation.**`,
    "",
    reason.trim(),
    "",
    `You can get it here: ${provider.acquireUrl}`,
    "",
    provider.scopeGuidance.trim(),
    "",
    `It lands at \`${provider.configPath}\`. Nothing is broken — a queued step is waiting on it. Decline if you would rather not.`,
  ].join("\n");

  return {
    kind: CREDENTIAL_REQUEST_ASK_KIND,
    title: `I need the ${provider.displayName} credential`,
    question,
    ...(parentTaskId ? { parentTaskId } : {}),
    metadata: { [CREDENTIAL_REQUEST_METADATA_KEY]: payload },
  };
}

/**
 * True when the router resolved this ask in-policy rather than routing it to a
 * human — the failure this feature must never wait on silently.
 *
 * **Why this check exists.** Until mt#6154 `authorization.approve` was the sole
 * member of `POLICY_ELIGIBLE_KINDS` (`../ask/policy.ts`), so the one kind that
 * reaches the operator inbox was also the one kind phase-1 policy consultation
 * could short-circuit. That path fired repeatedly (mt#3233), closing
 * operator-bound asks in ~150ms against topically unrelated citations, with
 * `tokenCost: 0` and no operator ever seeing them. The set is empty now and the
 * router closes nothing, so a NEW request cannot be closed this way. The check
 * stays for rows closed before that, and so that re-adding a kind cannot make
 * this feature wait in silence again.
 *
 * For a credential request the consequence is worse than for a decision ask.
 * Resolution here is by credential PRESENCE, so a policy close cannot produce a
 * false "satisfied" — it produces a request that never resolves at all, while
 * the row reads downstream as resolved at zero operator cost. The agent would
 * wait forever on a credential nobody was ever asked for. Callers MUST read the
 * ask back after creating it and fail loudly on `true` rather than entering the
 * wait.
 *
 */
export function isPolicyResolved(ask: Pick<Ask, "routingTarget" | "response">): boolean {
  return ask.routingTarget === "policy" || ask.response?.responder === "policy";
}

/**
 * How a credential request maps onto the shared presence-backed request shape.
 *
 * The pending-state set, the selection logic and the resolver orchestration all
 * live in `../ask/presence-backed-request` as of mt#4693 D4 — this module keeps
 * only what is credential-SPECIFIC: which key the payload carries, and what a
 * missing status line should say. The exported function signatures below are
 * unchanged; they delegate rather than duplicate, so there is one implementation
 * of the pattern and not two.
 */
const CREDENTIAL_REQUEST_SHAPE: PresenceRequestShape<string> = {
  label: "credential-request",
  readKey: (ask) => readCredentialRequest(ask)?.provider ?? null,
  identity: (provider) => provider,
  defaultDetail: "credential configured",
};

/** A pending request paired with the provider it is waiting on. */
export interface PendingCredentialRequest {
  readonly ask: Ask;
  readonly provider: string;
}

/**
 * Select the still-open credential requests from a set of asks.
 *
 * Terminal rows are excluded so a re-run cannot re-close an already-closed
 * request, which is what makes the resolver safe to call on every sweep tick.
 */
export function selectPendingCredentialRequests(asks: readonly Ask[]): PendingCredentialRequest[] {
  return selectPendingPresenceRequests(asks, CREDENTIAL_REQUEST_SHAPE).map(({ ask, key }) => ({
    ask,
    provider: key,
  }));
}

/** One provider's presence signal, as read back from the credential listing. */
export interface ProviderPresence {
  readonly provider: string;
  readonly configured: boolean;
  /** The provider's own validation line — e.g. "3 buckets visible". Never a value. */
  readonly detail?: string;
}

/** A request whose credential is now present, and the detail to close it with. */
export interface SatisfiedCredentialRequest {
  readonly ask: Ask;
  readonly provider: string;
  readonly detail: string;
}

/**
 * Decide which pending requests are now satisfied.
 *
 * **Presence-based, not response-based**, and three properties fall out of that
 * one choice — none of which survives if the principal's click is what closes
 * the ask:
 *
 * 1. The value posts to the credentials route and never enters the ask row, the
 *    response payload, the MCP boundary, or the transcript.
 * 2. The agent's observable is a boolean plus a status string, so there is
 *    nothing to leak downstream.
 * 3. Out-of-band satisfaction is free — an operator who prefers
 *    `config credentials add`, or who had the credential set already, closes the
 *    request with nothing to click and no second place to enter it.
 *
 * `detail` is the provider's own validation line, never the credential.
 */
export function selectSatisfiedCredentialRequests(
  pending: readonly PendingCredentialRequest[],
  presence: readonly ProviderPresence[]
): SatisfiedCredentialRequest[] {
  return selectSatisfiedPresenceRequests(
    pending.map(({ ask, provider }) => ({ ask, key: provider })),
    presence.map(({ provider, configured, detail }) => ({
      key: provider,
      present: configured,
      ...(detail === undefined ? {} : { detail }),
    })),
    CREDENTIAL_REQUEST_SHAPE
  ).map(({ ask, key, detail }) => ({ ask, provider: key, detail }));
}

/**
 * Responder recorded when a request is closed by credential presence.
 *
 * The `system:<event>` convention: the principal satisfied this by ENTERING a
 * credential, not by answering the ask, so surfaces must not render it as an
 * operator response payload — and the agent side uses it to tell "satisfied" from
 * "declined", which are both `closed`.
 *
 * Defined here rather than in `./request-resolver` so the classifier below and
 * the resolver share one definition without the classifier importing the IO
 * shell. The resolver re-exports it.
 */
export const CREDENTIAL_REQUEST_RESPONDER = "system:credential-configured";

/**
 * What the requesting agent observes. A status and a status LINE — never a value.
 *
 * `declined` is deliberately distinct from `unanswered`: the spec requires the
 * agent to tell "the principal said no" (do not retry) from "nobody has answered
 * yet" (keep waiting) and from "this expired" (the request went stale). Collapsing
 * them would make a decline look like a slow answer and produce exactly the
 * retry loop this is meant to prevent.
 */
export type CredentialRequestStatus =
  | { status: "pending"; provider: string }
  | { status: "satisfied"; provider: string; detail: string }
  | { status: "declined"; provider: string; reason?: string }
  | { status: "unanswered"; provider: string; reason: "cancelled" | "expired" }
  /**
   * The router auto-resolved it in-policy and no human ever saw it (mt#3233).
   * Distinct from `declined` on purpose: no credential is coming, but nobody
   * refused. An agent should escalate rather than treat it as an answer.
   */
  | { status: "policy-closed"; provider: string };

/**
 * Classify a credential-request ask for the agent that filed it.
 *
 * Pure, and returns `null` when the ask is not a credential request at all, so a
 * caller handed the wrong id gets a distinguishable answer rather than a
 * plausible-looking "pending".
 */
export function classifyCredentialRequest(
  ask: Pick<Ask, "state" | "metadata" | "response" | "routingTarget"> | null | undefined
): CredentialRequestStatus | null {
  if (!ask) return null;
  const payload = readCredentialRequest(ask);
  if (!payload) return null;
  const { provider } = payload;

  if (isPendingRequestState(ask.state)) return { status: "pending", provider };

  if (ask.state === "cancelled" || ask.state === "expired") {
    return { status: "unanswered", provider, reason: ask.state };
  }

  // `responded` and `closed` both carry an answer.
  const responder = ask.response?.responder;
  if (responder === CREDENTIAL_REQUEST_RESPONDER) {
    const detail = (ask.response?.payload as { detail?: unknown } | undefined)?.detail;
    return {
      status: "satisfied",
      provider,
      detail: typeof detail === "string" ? detail : "credential configured",
    };
  }

  // A phase-1 policy close is NOT a decline, and the difference is the whole
  // point of the distinction. Until mt#6154 emptied POLICY_ELIGIBLE_KINDS, this
  // request's own kind was the one the router could auto-resolve against an
  // unrelated citation in ~150ms with nobody ever seeing it (mt#3233), and such
  // rows are still stored. Reporting that as "the principal declined" would attribute to
  // them a decision they were never shown — worse than the silent stall it
  // replaces, because the agent would act on it confidently and not re-ask.
  //
  // The create path already fails loudly on this, but a request can be closed
  // this way after creation, and this classifier is also reachable for a row it
  // did not create.
  if (isPolicyResolved({ routingTarget: ask.routingTarget, response: ask.response })) {
    return { status: "policy-closed", provider };
  }

  // Everything else at this point is the principal settling it themselves.
  const reason = (ask.response?.payload as { reason?: unknown } | undefined)?.reason;
  return {
    status: "declined",
    provider,
    ...(typeof reason === "string" && reason.length > 0 ? { reason } : {}),
  };
}
