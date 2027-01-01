/**
 * AskDetail widget + Ask API surface (mt#2410).
 *
 * Extracted verbatim from AsksPage.tsx so the detail body can render in the
 * URL-addressable entity-tab frame (/ask/:id, AskPage) per the mt#2398 PR2
 * unification — sibling of TaskDetail / SessionDetail / MemoryDetail in the
 * widgets/ convention. AsksPage keeps the list; this module owns the shared
 * Ask types, the /api/asks fetch/mutate helpers, the kind styling, and the
 * detail panel component.
 */
import { useEffect, useRef, useState } from "react";
import { Card, CardContent } from "../components/ui/card";
import { Button } from "../components/ui/button";
import { Textarea } from "../components/ui/textarea";
import { AnswerChoice, useAnswerChoices } from "../components/AnswerChoice";
import {
  AskAnswerNote,
  clearAskAnswerNote,
  discardAnswerNote,
  useAnswerNote,
} from "../components/AskAnswerNote";
import { ErrorState } from "../components/ErrorState";
import { cn } from "../lib/utils";
import { Prose } from "../components/Prose";
import { CopyId } from "../components/CopyId";
import { EntityRef } from "../components/EntityRef";
import { useEntityIndex } from "../lib/use-entity-index";
import { LinkifiedText } from "../components/LinkifiedText";
import { AskReasons } from "../components/AskReasons";
import { formatRequestor } from "../lib/entity-labels";
import { Link } from "react-router-dom";
import { entityToPath, type RoutableEntityType } from "../lib/entity-codec";
import { stripOptionLetterPrefix } from "@minsky/shared/ask-option-label";
import { resolveChosenOption } from "../lib/ask-response";
import type { InChatAnswer } from "@minsky/domain/ask/types";
import { isTerminal } from "@minsky/domain/ask/state-machine";
import { AskInChatAnswer } from "./AskInChatAnswer";
import { answerModeFor, inlineActionsFor } from "../lib/ask-groups";
import { readCredentialRequest } from "@minsky/shared/credential-request";
import { ASK_DOWNSIDE_LABEL, readAskDownside } from "@minsky/shared/ask-downside";
import { readOperatorPresentation } from "@minsky/shared/operator-presentation";
import { CredentialRequestForm } from "./CredentialRequestForm";
import { readAppGrantRequest } from "@minsky/shared/app-grant-request";
import { AppGrantRequestPanel } from "./AppGrantRequestPanel";
import { formatDeadlineRemaining, formatRelative } from "../lib/format";

// ---------------------------------------------------------------------------
// Types — mirrors of server Ask shape (no server imports on frontend)
// ---------------------------------------------------------------------------

export type AskKind =
  | "capability.escalate"
  | "information.retrieve"
  | "authorization.approve"
  | "direction.decide"
  | "coordination.notify"
  | "quality.review"
  | "stuck.unblock";

export type AskState =
  | "detected"
  | "classified"
  | "routed"
  | "suspended"
  | "responded"
  | "closed"
  | "cancelled"
  | "expired";

export interface AskOption {
  label: string;
  /**
   * Machine-readable value recorded in the response payload when an operator
   * picks this option.
   *
   * REQUIRED deliberately, and this is a constraint on CONSTRUCTION rather than
   * a description of every stored row — see `packages/domain/src/ask/types.ts`
   * for the full reasoning. `askOptionSchema` (mt#3181) defaults an omitted
   * `value` to `label` at the CLI/MCP boundary, so every ask created through a
   * command has one; a TypeScript caller building an `AskOption` directly does
   * not go through that boundary and must supply it.
   *
   * Exactly ONE stored ask predates the normalization and has options without a
   * `value` — ask#5769, closed, the ask mt#3181 was filed about (measured
   * 2026-08-13: 1 of 183 asks carrying options). Do NOT widen this field to
   * accommodate it; the two `value === undefined` branches below already render
   * it correctly, and widening would reverse a documented decision.
   */
  value: unknown;
  description?: string;
}

export interface ContextRef {
  kind: string;
  ref: string;
  description?: string;
}

/** Ask contextRef kinds that resolve to an in-SPA entity detail route (mt#2942). */
const ROUTABLE_CONTEXT_KINDS = new Set<RoutableEntityType>([
  "task",
  "ask",
  "session",
  "memory",
  "changeset",
  "conversation",
]);

/**
 * Resolve an Ask contextRef to a clickable destination (mt#2942). Entity refs
 * route to their in-SPA detail page; a `notion` ref opens the Notion doc in the
 * operator's browser (the tray's external-link handler routes it there).
 * Everything else (e.g. `file`) has no reliable target and stays plain text.
 */
function contextRefHref(kind: string, ref: string): { href: string; external: boolean } | null {
  if (kind === "notion") {
    // Accept a pasted full Notion URL as-is; otherwise treat the ref as a page
    // id (32-hex, optionally dashed) and build the canonical www.notion.so URL.
    if (/^https?:\/\//i.test(ref)) return { href: ref, external: true };
    const id = ref.replace(/-/g, "");
    if (!/^[0-9a-fA-F]{32}$/.test(id)) return null;
    return { href: `https://www.notion.so/${id}`, external: true };
  }
  if (ROUTABLE_CONTEXT_KINDS.has(kind as RoutableEntityType)) {
    return { href: entityToPath(kind as RoutableEntityType, ref), external: false };
  }
  return null;
}

/** Recorded response on a terminal ask (mt#2669). */
export interface AskResponse {
  responder: string;
  note?: string;
  payload: unknown;
  /** Set when he typed the answer in a chat and Minsky found his words there. */
  inChat?: InChatAnswer;
}

export interface AskItem {
  id: string;
  /** ask#N short id (mt#2965) — absent for legacy asks pre-backfill. */
  shortId?: string;
  kind: AskKind;
  state: AskState;
  /**
   * Owning project's uuid (mt#4773) — resolved to a label client-side via
   * `projectLabelById` for the all-projects badge; absent for unscoped asks.
   */
  projectId?: string | null;
  title: string;
  question: string;
  requestor: string;
  routingTarget?: string;
  parentTaskId?: string;
  parentSessionId?: string;
  options?: AskOption[];
  contextRefs?: ContextRef[];
  deadline?: string;
  createdAt: string;
  suspendedAt?: string;
  windowKey?: string;
  windowMissedCount: number;
  serviceStrategy?: "asap" | "scheduled" | "deadline-bound";
  metadata: Record<string, unknown>;
  /**
   * Present for terminal asks — on the per-id endpoint (mt#2669) and, since
   * mt#4092, on a state-filtered list too.
   */
  response?: AskResponse | null;
  respondedAt?: string;
  closedAt?: string;
}

export interface AsksListResponse {
  asks: AskItem[];
  /**
   * On the default (pending) list this is the number of rows returned. On a
   * state-filtered list it is the TRUE match count before the cap — read
   * `returned` for the array length and `truncated` for whether rows were cut
   * (mt#4092; same convention as the `asks_list` MCP command).
   */
  total: number;
  returned?: number;
  truncated?: boolean;
}

/** Thrown by fetchAskById on a 404 — the id does not exist at all (mt#2669). */
export class AskNotFoundError extends Error {
  constructor(id: string) {
    super(`Ask ${id} not found`);
    this.name = "AskNotFoundError";
  }
}

// ---------------------------------------------------------------------------
// API helpers
// ---------------------------------------------------------------------------

/** The pending operator decision queue — `GET /api/asks` with no filter. */
export async function fetchAsks(): Promise<AsksListResponse> {
  return getAsksList("/api/asks");
}

/**
 * Project-scoped variant of {@link fetchAsks} (mt#4731). Deliberately NOT a
 * parameter added to `fetchAsks` itself — see the decision recorded just
 * below on `fetchTerminalAsks`, which applies equally here: `fetchAsks` is
 * passed directly as a `queryFn` reference in three widgets (TriageBand,
 * Agents, Workstreams), so an optional-params signature there would receive
 * TanStack's `QueryFunctionContext` positionally instead. AsksPage owns its
 * query and wraps this in an arrow function, so it can take a real parameter.
 */
export async function fetchAsksScoped(queryParam?: { project: string }): Promise<AsksListResponse> {
  const qs = queryParam ? `?project=${encodeURIComponent(queryParam.project)}` : "";
  return getAsksList(`/api/asks${qs}`);
}

/**
 * Terminal asks — closed, cancelled, or expired (mt#4092).
 *
 * A SEPARATE function rather than an optional parameter on `fetchAsks`, because
 * `fetchAsks` is passed directly as a TanStack `queryFn` in three widgets
 * (TriageBand, Agents, Workstreams) and a query function is invoked with a
 * `QueryFunctionContext`. An optional params object would put that context in
 * the parameter position at every one of those call sites — harmless today only
 * because the context happens to carry no matching keys. Two named functions
 * make the misuse unrepresentable instead of merely unlikely.
 *
 * The endpoint expands `terminal` to every terminal state: an operator looking
 * for an ask they resolved does not know which of the three it landed in.
 *
 * `queryParam` (mt#4731) is safe to add here despite the warning above:
 * `fetchTerminalAsks` is never passed as a bare `queryFn` reference anywhere
 * (only AsksPage calls it, via its own arrow-function wrapper), so there is no
 * `QueryFunctionContext` call site to collide with.
 */
export async function fetchTerminalAsks(
  limit?: number,
  queryParam?: { project: string }
): Promise<AsksListResponse> {
  const query = new URLSearchParams({ state: "terminal" });
  if (limit !== undefined) query.set("limit", String(limit));
  if (queryParam) query.set("project", queryParam.project);
  return getAsksList(`/api/asks?${query.toString()}`);
}

async function getAsksList(url: string): Promise<AsksListResponse> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Failed to fetch asks (${res.status})`);
  return res.json() as Promise<AsksListResponse>;
}

/**
 * Fetch one ask by id regardless of state (mt#2669). The deeplink resolution
 * path: unlike the pending list, this returns terminal asks (with their
 * recorded response) and distinguishes "not found" from "not pending".
 */
export async function fetchAskById(id: string): Promise<AskItem> {
  const res = await fetch(`/api/asks/${encodeURIComponent(id)}`);
  if (res.status === 404) throw new AskNotFoundError(id);
  if (!res.ok) throw new Error(`Failed to fetch ask (${res.status})`);
  const body = (await res.json()) as { ask: AskItem };
  return body.ask;
}

/**
 * Compose the operator resolve payload for an option letter (mt#2882 R3 —
 * ONE definition shared by AskPage and the AsksPage inline actions so the
 * two surfaces cannot drift): explicit options map letter → option value;
 * optionless asks map A → approved. `resolvedIn` names the invoking surface in
 * the request body only: the server records "inbox" whatever the page sends.
 */
export function composeResolvePayload(
  ask: Pick<AskItem, "options">,
  optionLetter: string,
  resolvedIn: string,
  note?: string
): unknown {
  const letterIndex = optionLetter.charCodeAt(0) - "A".charCodeAt(0);
  let payloadValue: unknown;
  if (ask.options && ask.options.length > 0) {
    const option = ask.options[letterIndex];
    // mt#3181: fall back to `label` when `value` is absent. This surface wrote
    // the empty selection observed on ask#5769 — `option?.value ?? ""` yields
    // "" for an option stored without a value, so the Ask closed as answered
    // with no record of WHICH option the operator picked. `askOptionSchema`
    // now normalizes this at create time; the fallback covers Asks created
    // before that fix, which are still in the store.
    // NOT dead code, though the required `value` type makes it look that way:
    // measured 2026-08-13, exactly one stored ask still has the shape —
    // ask#5769, the one this incident was about. See the `AskOption.value`
    // comment above before deleting this branch.
    // Strict `=== undefined` check (not `??`): `??` also treats an explicitly
    // provided `null` as nullish, which would silently discard a legitimate
    // falsy-but-present machine value (PR #2266 R1 BLOCKING #2). `option`
    // itself can be `undefined` when `optionLetter` is out of range — that
    // case still falls back to `""`.
    const optionValue =
      option === undefined ? "" : option.value === undefined ? option.label : option.value;
    payloadValue = { option: String(optionValue), chosen: String(optionValue) };
  } else {
    payloadValue = { approved: optionLetter === "A" };
  }
  return {
    responder: "operator",
    ...(note?.trim() ? { note: note.trim() } : {}),
    payload: payloadValue,
    attentionCost: { transport: "inbox", resolvedIn },
  };
}

/** The resolve payload for an answer in words: the shape `asks respond --message` stores. */
export function composeWordsPayload(words: string, resolvedIn: string, note?: string): unknown {
  return {
    responder: "operator",
    ...(note?.trim() ? { note: note.trim() } : {}),
    payload: { message: words },
    attentionCost: { transport: "inbox", resolvedIn },
  };
}

/** Stands where an option letter does while an answer in words is in flight. */
export const WORDS_ANSWER = "words";

/**
 * An answer to an ask that did not go through (mt#6051). It carries the HTTP
 * status the server answered with. No status means no reply came back, so the
 * server may or may not have recorded the answer.
 */
export class AskActionError extends Error {
  constructor(
    message: string,
    readonly status?: number
  ) {
    super(message);
    this.name = "AskActionError";
  }
}

/** True when the request got no reply, so its outcome is not known. */
export function isReplyLost(error: unknown): boolean {
  return error instanceof AskActionError && error.status === undefined;
}

/**
 * True when the ask should be read again: no reply came back, or the server
 * says it is no longer open (409), which is also what a repeat of an answer
 * that was recorded gets.
 */
export function mayHaveBeenRecorded(error: unknown): boolean {
  return isReplyLost(error) || (error instanceof AskActionError && error.status === 409);
}

/** What the status line says while an answer is on the wire. */
export const SAVING_ANSWER_WORDS = "Saving your response…";

/**
 * The terminal command that answers an ask in words, with the ask's own id in
 * it. The id is quoted so that the `#` of a short id is never read by a shell
 * as the start of a comment.
 */
function RespondCommand({ ask }: { ask: Pick<AskItem, "id" | "shortId"> }) {
  return (
    <code className="mt-1 block font-mono not-italic [overflow-wrap:anywhere]">
      minsky tools asks respond &apos;{ask.shortId ?? ask.id}&apos;{" "}
      {/* Kept in one piece: a line could otherwise break right after the two hyphens. */}
      <span className="whitespace-nowrap">--message</span> &quot;your answer&quot;
    </code>
  );
}

/** A failed answer in words, one wording for the detail page and the list. */
export function AskActionFailure({ error, className }: { error: unknown; className?: string }) {
  return (
    <ErrorState
      prefix={
        isReplyLost(error)
          ? "It is not known whether your response was saved"
          : "Your response was not saved"
      }
      error={error}
      className={cn("[overflow-wrap:anywhere]", className)}
    />
  );
}

export async function resolveAsk(id: string, payload: unknown): Promise<void> {
  let res: Response;
  try {
    res = await fetch(`/api/asks/${id}/resolve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new AskActionError(`no reply from the server (${detail})`);
  }
  if (!res.ok) {
    // The connection can drop after the status arrives. The status still counts.
    const detail = await readErrorBody(res).catch(() => "the error text did not arrive");
    throw new AskActionError(`resolve failed (${res.status}): ${detail}`, res.status);
  }
}

/**
 * The operator-readable half of an error response (mt#4503).
 *
 * The throw above used to interpolate `res.text()` directly, which was
 * invisible while nothing rendered it. Now that a failure is shown in the ask
 * panel, the raw body IS the message the principal reads — and the
 * endpoint answers `{"error": "..."}`, so the un-parsed form put
 * `{"error":"respondAndCloseAsk: Ask is in \"closed\" state"}`, escaped quotes
 * and all, in front of them. Verified in a real browser against the running
 * daemon before this was added.
 *
 * Falls back to the raw text on anything unexpected — a proxy's HTML 502 page, an
 * empty body — because a mangled message is still better than an empty one.
 */
async function readErrorBody(res: Response): Promise<string> {
  const text = await res.text();
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === "object" && parsed !== null && "error" in parsed) {
      const message = (parsed as { error?: unknown }).error;
      if (typeof message === "string" && message !== "") return message;
    }
  } catch {
    // intentional-swallow: a non-JSON body is expected on a proxy error page;
    // the raw text below is the correct fallback, not an error to report.
  }
  return text;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export interface KindStyle {
  badge: string;
  label: string;
  priority: string;
}

/**
 * Per-kind badge colors (mt#2917 register pass). Per docs/design-system.md
 * §5.1's red-scarcity rule, a priority badge is classification, not an
 * active alarm — never red, regardless of priority tier. This was the exact
 * mt#2914 audit finding: authorization.approve (P2) rendering bg-destructive
 * at volume across the ask console. P1/P2 now differentiate by amber
 * weight; red stays reserved for genuine escalation (an overdue deadline,
 * a missed-window count — see the isOverdue / windowMissedCount treatments
 * elsewhere in this file, both unchanged).
 */
export function kindStyle(kind: AskKind): KindStyle {
  switch (kind) {
    case "stuck.unblock":
      return {
        badge: "bg-warn-amber text-background font-semibold",
        label: "stuck.unblock",
        priority: "P1",
      };
    case "authorization.approve":
      return {
        badge: "bg-warn-amber/40 text-foreground",
        label: "authorization.approve",
        priority: "P2",
      };
    case "direction.decide":
      return {
        badge: "bg-accent text-accent-foreground",
        label: "direction.decide",
        priority: "P3",
      };
    case "quality.review":
      return {
        badge: "bg-secondary text-secondary-foreground",
        label: "quality.review",
        priority: "P4",
      };
    case "coordination.notify":
      return {
        badge: "bg-muted text-muted-foreground",
        label: "coordination.notify",
        priority: "P5",
      };
    case "capability.escalate":
      return {
        badge: "bg-muted text-muted-foreground",
        label: "capability.escalate",
        priority: "P6",
      };
    case "information.retrieve":
      return {
        badge: "bg-muted text-muted-foreground",
        label: "information.retrieve",
        priority: "P7",
      };
  }
}

export const KIND_PRIORITY: Record<AskKind, number> = {
  "stuck.unblock": 1,
  "authorization.approve": 2,
  "direction.decide": 3,
  "quality.review": 4,
  "coordination.notify": 5,
  "capability.escalate": 6,
  "information.retrieve": 7,
};

// ---------------------------------------------------------------------------
// Ask detail panel
// ---------------------------------------------------------------------------

interface AskDetailBaseProps {
  ask: AskItem;
  /**
   * Renders the "Back" affordance when supplied; omitted entirely when not
   * (mt#4069).
   *
   * Optional because a peek pane brings its own close control — Esc, the pane's
   * button, browser Back. A "Back" inside it would either do nothing (the inert
   * control mt#4069's criteria forbid) or duplicate a control the operator
   * already has. The page supplies it; the peek does not.
   */
  onClose?: () => void;
}

/**
 * Which answer the operator sent, for as long as its request is in flight
 * (mt#4503).
 *
 * This replaced a bare `resolving: boolean`, and the reason is the whole point
 * of the change: a boolean can say THAT something is saving but never WHICH
 * answer, so every option button rendered identically and the only signal was
 * `disabled`. An ask routinely offers three or four options whose labels the
 * operator is choosing between — "did my click land on the one I meant?" is
 * precisely the question the old shape could not answer.
 */
export type AskActionInFlight = { optionLetter: string };

/** True when `acting` is this specific option's resolve. */
export function isResolvingOption(
  acting: AskActionInFlight | null | undefined,
  optionLetter: string
): boolean {
  return acting?.optionLetter === optionLetter;
}

/** Actionable presentation — the ask is still open and the operator can settle it. */
interface AskDetailActionableProps extends AskDetailBaseProps {
  readOnly?: false;
  onResolve: (ask: AskItem, optionLetter: string, note?: string) => void;
  /** Send an answer in words, for a question that has no lettered answers. */
  onAnswerInWords: (ask: AskItem, words: string, note?: string) => void;
  /** The answer whose request is in flight, or null when idle. */
  acting: AskActionInFlight | null;
  /**
   * The last action's failure, when it failed.
   *
   * Optional so a caller that genuinely cannot fail need not pass it, but every
   * caller wired to `/api/asks/:id/resolve` can: that endpoint answers 403 on a
   * non-operator-routed ask, 404, 409 on a concurrent transition, 500, and 503
   * when persistence is down. Before mt#4503 all five landed in a rejected
   * mutation nobody read, and the operator saw the success rendering.
   */
  actionError?: unknown;
}

/**
 * Read-only presentation (mt#4091) — the same body, with the action row absent
 * rather than disabled, and the answered option marked when there is one.
 *
 * This mode exists because `AskPage`'s terminal branch used to REPLACE the body
 * with a closure notice, so resolving an ask destroyed the operator's ability to
 * see what it had asked (the question, the options and the `contextRefs` were
 * all dropped). Suppressing the actions as a MODE rather than forking the
 * renderer is what keeps that from recurring: there is one component to change
 * when the ask body changes.
 *
 * Discriminated rather than "handlers are optional" so the actionable call site
 * still cannot forget one — omitting `onResolve` without `readOnly: true` is a
 * type error, exactly as it was before this mode existed.
 */
interface AskDetailReadOnlyProps extends AskDetailBaseProps {
  readOnly: true;
}

export type AskDetailProps = AskDetailActionableProps | AskDetailReadOnlyProps;

/**
 * The words beneath an action row: what is happening, or what went wrong
 * (mt#4503).
 *
 * Renders nothing at rest, so an idle ask looks exactly as it did before. The
 * two states are mutually exclusive by construction rather than by convention —
 * a surface clears its error when it starts a new action, so `acting` winning
 * the branch cannot leave a stale failure on screen underneath a live spinner.
 */
function AskActionStatus({ acting, error }: { acting: AskActionInFlight | null; error?: unknown }) {
  if (acting !== null) {
    // The spinner carries WHICH answer; this line carries WHAT is happening, and
    // it is what a screen reader announces: `PendingButton`'s spinner is
    // `aria-hidden` so that this is the single announcement.
    return (
      <p
        role="status"
        className="pt-1.5 text-xs text-muted-foreground"
        data-testid="ask-action-status"
      >
        {SAVING_ANSWER_WORDS}
      </p>
    );
  }
  if (error != null) {
    // Wrapped rather than given a testid directly: `ErrorState` takes a fixed
    // prop set and does not spread the rest, so a `data-testid` on it would not
    // compile. The wrapper is also what keeps the shared primitive's own markup
    // (its `role="alert"`, its `text-destructive` token) untouched.
    return (
      <div data-testid="ask-action-error">
        <AskActionFailure error={error} className="pt-1.5 text-xs" />
      </div>
    );
  }
  return null;
}

function wordsDraftKey(askId: string): string {
  return `minsky:ask-words-draft:${askId}`;
}

function readWordsDraft(askId: string): string {
  try {
    return window.sessionStorage.getItem(wordsDraftKey(askId)) ?? "";
  } catch {
    // intentional-swallow: a blocked browser store leaves the form usable in memory.
    return "";
  }
}

function saveWordsDraft(askId: string, words: string): void {
  try {
    const key = wordsDraftKey(askId);
    if (words.trim()) {
      window.sessionStorage.setItem(key, words);
    } else {
      window.sessionStorage.removeItem(key);
    }
  } catch {
    // intentional-swallow: the draft can still be edited and sent without storage.
  }
}

export function clearAskWordsDraft(askId: string): void {
  saveWordsDraft(askId, "");
}

/**
 * The answer in words. Writing is the first step; the same confirm step every
 * other answer uses is the second.
 */
function AskWordsAnswer({
  ask,
  keepDraft,
  onSend,
  acting,
  actionError,
}: {
  ask: AskItem;
  keepDraft: boolean;
  onSend: (words: string, note?: string) => void;
  acting: AskActionInFlight | null;
  actionError?: unknown;
}) {
  const [words, setWords] = useState(() => (keepDraft ? readWordsDraft(ask.id) : ""));
  // Cancel puts the send step away and keeps what was written.
  const [setAside, setSetAside] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);
  const busy = acting !== null;
  const ready = words.trim().length > 0 && !setAside;

  return (
    <div className="space-y-2 pt-2" data-testid="ask-words-answer">
      <label className="block text-sm font-medium text-foreground">
        Your answer
        <Textarea
          ref={field}
          value={words}
          disabled={busy}
          rows={3}
          // 16px on a narrow screen, so a phone does not zoom in on focus.
          className="mt-1 min-h-24 text-base font-normal sm:text-sm"
          onClick={() => setSetAside(false)}
          // The keyboard's way back after Cancel: Tab onward shows the send
          // step before focus moves, so focus lands on it.
          onKeyDown={(event) => {
            if (event.key === "Tab" && !event.shiftKey) setSetAside(false);
          }}
          onChange={(event) => {
            const value = event.target.value;
            if (!value.trim()) discardAnswerNote(ask, WORDS_ANSWER);
            setWords(value);
            if (keepDraft) saveWordsDraft(ask.id, value);
            setSetAside(false);
          }}
        />
      </label>
      <AnswerChoice
        options={[{ letter: WORDS_ANSWER, name: "your answer", content: null }]}
        question={ask.title}
        chosen={ready ? WORDS_ANSWER : null}
        onChoose={() => setSetAside(false)}
        onCancel={() => {
          setSetAside(true);
          field.current?.focus();
        }}
        noteTarget={ask}
        onSend={(_, note) => onSend(words.trim(), note)}
        busy={busy}
        sending={acting?.optionLetter === WORDS_ANSWER}
        // The text field is the choice, so no row of options is drawn.
        layout={() => null}
        sendClassName="[&_button]:min-h-11"
      >
        {(busy || actionError != null) && <AskActionStatus acting={acting} error={actionError} />}
      </AnswerChoice>
    </div>
  );
}

export function AskDetail(props: AskDetailProps) {
  const { ask, onClose } = props;
  /** Non-null exactly when the action row should render; carries its handlers. */
  const actions = props.readOnly === true ? null : props;
  // The option chosen but not yet sent (mt#5804). Dropped if the panel moves to
  // another ask or this one's options change.
  const choices = useAnswerChoices();
  const pruneChoices = choices.prune;
  useEffect(() => pruneChoices([ask]), [ask, pruneChoices]);
  const pendingChoice = choices.chosen(ask);
  const ks = kindStyle(ask.kind);
  const deadlineStr = formatDeadlineRemaining(ask.deadline);
  const isOverdue = deadlineStr === "overdue";
  const entityIndex = useEntityIndex();
  const downside = readAskDownside(ask.metadata);
  /** Which option the recorded response names, so the list can mark it. */
  const chosen = actions === null ? resolveChosenOption(ask) : null;

  /**
   * The credential-request payload when this ask is one (mt#4030).
   *
   * This is the render-mode dispatch the mt#4030 ↔ mt#4447 seam decision names:
   * a `metadata` key selects which control replaces the option buttons. A second
   * payload kind adds a branch here and shares nothing else.
   */
  const credentialRequest = readCredentialRequest(ask);

  /**
   * The second payload kind (mt#4693). Its own key, its own branch, sharing
   * nothing with the credential form above — which is the point: that one is a
   * masked INPUT because a credential has a value, and this one is a status
   * card and a link because an App grant has none.
   */
  const appGrantRequest = readAppGrantRequest(ask);

  const mode = answerModeFor(ask);
  const declineNote = useAnswerNote(ask, mode === "panel" && actions ? "B" : null);
  const answerRecorded = ask.response != null || ask.state === "responded" || isTerminal(ask.state);
  useEffect(() => {
    if (answerRecorded) {
      clearAskWordsDraft(ask.id);
      clearAskAnswerNote(ask.id);
    }
  }, [ask.id, answerRecorded]);

  // An empty list of options is the same as none.
  const hasOwnOptions = ask.options !== undefined && ask.options.length > 0;
  const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  // A panel request draws no lettered row: its own panel holds the controls,
  // Decline among them.
  const lettered =
    mode === "options" || mode === "default" ? inlineActionsFor(ask).slice(0, letters.length) : [];

  return (
    <Card className="border-border">
      <CardContent className="p-4 space-y-4">
        {/* Header */}
        <div className="flex items-start justify-between gap-2">
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-2 mb-1">
              <span className={`text-xs px-1.5 py-0.5 rounded-full font-medium ${ks.badge}`}>
                {ks.priority} {ask.kind}
              </span>
              {deadlineStr && (
                <span
                  className={`text-xs tabular-nums ${isOverdue ? "text-destructive font-medium" : "text-muted-foreground"}`}
                >
                  {deadlineStr}
                </span>
              )}
            </div>
            <h3 className="text-sm font-semibold text-foreground">{ask.title}</h3>
          </div>
          {onClose && (
            <Button variant="ghost" size="sm" onClick={onClose} className="flex-shrink-0">
              Back
            </Button>
          )}
        </div>

        {/* Question */}
        <div className="rounded-md bg-muted/40 p-3">
          {readOperatorPresentation(ask.metadata)?.readLinks.map((link) => (
            <p key={link.href} className="mb-2">
              <a
                href={link.href}
                target="_blank"
                rel="noreferrer"
                className="text-sm font-medium text-primary underline underline-offset-2"
              >
                {link.label}
              </a>
            </p>
          ))}
          <Prose entityIndex={entityIndex}>{ask.question}</Prose>
          <AskReasons metadata={ask.metadata} index={entityIndex} />
        </div>

        {/* What the asker said goes wrong if the yes is a mistake (mt#6154) */}
        {downside !== undefined && (
          <div
            data-testid="ask-downside"
            className="rounded-md border border-border bg-muted/20 p-3 text-sm"
          >
            <span className="font-medium text-foreground">{ASK_DOWNSIDE_LABEL}:</span>{" "}
            <LinkifiedText text={downside} index={entityIndex} />
          </div>
        )}

        {/* Metadata */}
        <div className="grid grid-cols-2 gap-2 text-xs text-muted-foreground">
          <div>
            <span className="font-medium">Id:</span>{" "}
            <CopyId type="ask" id={ask.id} displayId={ask.shortId} />
          </div>
          <div>
            <span className="font-medium">From:</span>{" "}
            {(() => {
              // Derived requestor label (mt#2883): ascribed unknown:hash
              // actors render as "unattributed agent" (raw id on hover);
              // declared identities keep the monospace treatment.
              const display = formatRequestor(ask.requestor, ask.parentTaskId ?? null);
              return (
                <span className={display.isAscribed ? "italic" : "font-mono"} title={display.raw}>
                  {display.label}
                </span>
              );
            })()}
          </div>
          <div>
            <span className="font-medium">Age:</span> <span>{formatRelative(ask.createdAt)}</span>
          </div>
          {ask.parentTaskId && (
            <div>
              <span className="font-medium">Task:</span>{" "}
              <EntityRef type="task" id={ask.parentTaskId} />
            </div>
          )}
          {ask.windowKey && (
            <div>
              <span className="font-medium">Window:</span>{" "}
              <span className="font-mono">{ask.windowKey}</span>
            </div>
          )}
          {ask.windowMissedCount > 0 && (
            <div className="text-destructive/80">Missed {ask.windowMissedCount}x</div>
          )}
        </div>

        {/* Context refs */}
        {ask.contextRefs && ask.contextRefs.length > 0 && (
          <div className="space-y-1">
            <p className="text-xs font-medium text-muted-foreground">Context:</p>
            {ask.contextRefs.map((ref, i) => {
              const link = contextRefHref(ref.kind, ref.ref);
              return (
                <div
                  key={i}
                  className="text-xs text-muted-foreground pl-2 border-l-2 border-border"
                >
                  <span className="font-medium">{ref.kind}:</span>{" "}
                  {link ? (
                    link.external ? (
                      <a
                        href={link.href}
                        target="_blank"
                        rel="noreferrer noopener"
                        className="font-mono text-primary underline-offset-2 hover:underline"
                      >
                        {ref.ref}
                      </a>
                    ) : (
                      <Link
                        to={link.href}
                        className="font-mono text-primary underline-offset-2 hover:underline"
                      >
                        {ref.ref}
                      </Link>
                    )
                  ) : (
                    <span className="font-mono">{ref.ref}</span>
                  )}
                  {ref.description && (
                    <span className="ml-1 text-muted-foreground/70"> — {ref.description}</span>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {ask.response?.inChat && <AskInChatAnswer answer={ask.response.inChat} />}

        {/* Options / response affordances */}
        {mode !== "words" && (
          <div className="space-y-2">
            {ask.options && ask.options.length > 0 && (
              <div className="space-y-1">
                {ask.options.map((opt, i) => {
                  const letter = letters[i] ?? "?";
                  const isChosen = chosen?.index === i;
                  return (
                    <div key={String(opt.value ?? i)} className="flex items-start gap-2 text-sm">
                      <span
                        className={`font-mono w-5 flex-shrink-0 ${isChosen ? "text-foreground font-semibold" : "text-muted-foreground"}`}
                      >
                        {letter})
                      </span>
                      <div className="min-w-0 [overflow-wrap:anywhere]">
                        <span className="text-foreground font-medium">
                          {/* The letter is rendered above by this surface, so a
                              producer-supplied "B — " / "[b] " prefix would
                              double it (mt#3253). */}
                          <LinkifiedText
                            text={stripOptionLetterPrefix(opt.label)}
                            index={entityIndex}
                          />
                        </span>
                        {isChosen && (
                          // Carries a testid so a test can assert THIS badge on
                          // THIS option, rather than the bare word "chosen"
                          // appearing somewhere on the page (PR #2961 R1).
                          <span
                            data-testid="ask-option-chosen"
                            className="ml-2 text-xs px-1.5 py-0.5 rounded-full bg-accent text-accent-foreground align-middle"
                          >
                            chosen
                          </span>
                        )}
                        {opt.description && (
                          <span className="ml-1 text-muted-foreground text-xs">
                            {" "}
                            — <LinkifiedText text={opt.description} index={entityIndex} />
                          </span>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {mode === "default" && (
              <div className="text-sm text-muted-foreground">
                <p>
                  A) {lettered[0]?.label} &nbsp; B) {lettered[1]?.label}
                </p>
              </div>
            )}

            {/* A credential request renders a masked input instead of the
                approve/deny pair: there is nothing to approve, only a value to
                supply, and the value must not travel the response path. The
                Decline affordance is still the ask's own B) resolution, so a
                declined request stays distinguishable from an unanswered one. */}
            {mode === "panel" && actions && (
              <AskAnswerNote
                key={declineNote.signature}
                draft={declineNote}
                disabled={actions.acting !== null}
                forDecline
              />
            )}
            {credentialRequest && actions && (
              <CredentialRequestForm
                key={JSON.stringify([ask.id, credentialRequest.provider])}
                providerId={credentialRequest.provider}
                declining={isResolvingOption(actions.acting, "B")}
                blocked={actions.acting !== null}
                onDecline={() => actions.onResolve(ask, "B", declineNote.text)}
              />
            )}

            {/* An App-grant request renders a status card and a link rather than
                a form: the grant happens on github.com and there is no value to
                supply here. Decline remains the ask's own B) resolution, so a
                refusal stays distinguishable from an unanswered request. */}
            {appGrantRequest && actions && (
              <AppGrantRequestPanel
                repo={appGrantRequest.repo}
                slug={appGrantRequest.slug}
                {...(appGrantRequest.settingsUrl
                  ? { settingsUrl: appGrantRequest.settingsUrl }
                  : {})}
                declining={isResolvingOption(actions.acting, "B")}
                blocked={actions.acting !== null}
                onDecline={() => actions.onResolve(ask, "B", declineNote.text)}
              />
            )}
            {actions && (
              <AnswerChoice
                options={lettered.map((action) => {
                  const name = `${action.optionLetter}) ${stripOptionLetterPrefix(action.label)}`;
                  return {
                    letter: action.optionLetter,
                    name,
                    content: <span className="min-w-0 [overflow-wrap:anywhere]">{name}</span>,
                  };
                })}
                question={ask.title}
                chosen={pendingChoice}
                onChoose={(letter) => choices.choose(ask, letter)}
                onCancel={() => choices.clear(ask.id)}
                noteTarget={ask}
                onSend={(letter, note) => actions.onResolve(ask, letter, note)}
                busy={actions.acting !== null}
                sending={pendingChoice !== null && isResolvingOption(actions.acting, pendingChoice)}
                sendClassName="pt-1"
                // A credential or App-grant request has no lettered answers:
                // its own panel above is the control, so no row is rendered.
                layout={(group) =>
                  lettered.length > 0 ? (
                    <div
                      data-testid="ask-answer-row"
                      className="flex flex-wrap items-center gap-2 pt-2"
                    >
                      {group}
                    </div>
                  ) : null
                }
              >
                {(actions.acting !== null || actions.actionError != null) && (
                  <AskActionStatus acting={actions.acting} error={actions.actionError} />
                )}
              </AnswerChoice>
            )}
          </div>
        )}

        {mode === "words" && actions && (
          <>
            <AskWordsAnswer
              key={`${ask.id}:${answerRecorded}`}
              ask={ask}
              keepDraft={!answerRecorded}
              onSend={(words, note) => actions.onAnswerInWords(ask, words, note)}
              acting={actions.acting}
              actionError={actions.actionError}
            />
            <p data-testid="ask-no-options" className="text-xs text-muted-foreground">
              Or answer from a terminal:
              <RespondCommand ask={ask} />
            </p>
          </>
        )}
      </CardContent>
    </Card>
  );
}
