/**
 * AskPage — detail view route for /ask/:id (mt#2410, mt#2398 PR2).
 *
 * URL-addressable ask detail in the entity-tab pattern (sibling of
 * /tasks/:id, /session/:id, /agents/:id). Retires AsksPage's local-state
 * full-page swap: the ask is addressed by URL and opens as a tab.
 *
 * Settle convention (PR #1668 R1): asks are CONSUMABLE — an answer removes
 * the ask from the pending set, so the
 * entity this tab addresses ceases to exist. On settle the page therefore
 * closes its own tab and returns to /asks (via closeTab's navigateTo), in
 * the same single navigation. This intentionally diverges from durable
 * entities (task / memory / session), whose tabs persist across actions.
 * The Back affordance is plain navigation — the ask was not consumed, so
 * its tab stays in the working set like any other entity tab.
 *
 * Data (mt#2669): a dedicated per-id query (GET /api/asks/:id), seeded from
 * the shared pending-list cache per TanStack's initialData-from-list pattern
 * (initialDataUpdatedAt carries the seed's real age, so a stale seed still
 * refetches). The per-id endpoint returns terminal asks too, so this page
 * distinguishes three end states instead of one generic message: a terminal
 * ask says what happened (with the recorded response), an unknown id says
 * "not found" — and neither verdict renders before a fresh fetch settles.
 * Previously the page resolved the id by find-in-list over the pending
 * snapshot, which declared live asks "no longer pending" whenever the
 * snapshot was empty or stale (deeplink into a fresh cockpit boot).
 */
import { useCallback, useRef, useState } from "react";
import { useParams, useNavigate, useLocation } from "react-router-dom";
import { Breadcrumb } from "../components/Breadcrumb";
import { onlineManager, useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import {
  AskDetail,
  fetchAskById,
  resolveAsk,
  AskNotFoundError,
  AskActionFailure,
  AskActionStatus,
  isReplyLost,
  mayHaveBeenRecorded,
  type AskItem,
  type AskActionInFlight,
  type AsksListResponse,
  composeResolvePayload,
  composeWordsPayload,
  clearAskWordsDraft,
  WORDS_ANSWER,
} from "../widgets/AskDetail";
import { isTerminal } from "@minsky/domain/ask/state-machine";
import { TerminalAskNotice } from "../components/TerminalAskNotice";
import { clearAskAnswerNote } from "../components/AskAnswerNote";
import { LoadingState } from "../components/LoadingState";
import { ErrorState } from "../components/ErrorState";
import { CopyId } from "../components/CopyId";
import { useTabs } from "../lib/tabs";
import { refreshAskViews } from "../lib/ask-queries";
import { EntityThreadPanel } from "../widgets/EntityThreadPanel";
import {
  ResolveProposalCard,
  RESOLVE_PROPOSAL_SURFACE,
  resolveProposalOption,
} from "../components/ResolveProposalCard";

/** How often an ask is read again while an answer to it may have been recorded. */
const LOST_REPLY_REREAD_MS = 5_000;

interface AskPageProps {
  /** Tests shorten the repeat read. */
  rereadMs?: number;
}

/**
 * One page per ask: moving to another ask starts afresh, so what failed on one
 * is never shown, or read again, on the next (mt#6051).
 */
export function AskPage({ rereadMs = LOST_REPLY_REREAD_MS }: AskPageProps) {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const { closeTab } = useTabs();
  return (
    <AskResponse
      key={id}
      askId={id ?? ""}
      rereadMs={rereadMs}
      onClose={() => navigate("/asks")}
      onAnswered={() => closeTab(pathname, { navigateTo: "/asks" })}
    />
  );
}

function awaitingOperator(ask: AskItem) {
  return (
    ask.routingTarget === "operator" &&
    (ask.state === "suspended" || ask.state === "routed") &&
    !ask.response &&
    !ask.respondedAt
  );
}

/** One response surface. A conversation supplies its own navigation and discussion. */
export function AskResponse({
  askId,
  rereadMs = LOST_REPLY_REREAD_MS,
  onClose,
  onAnswered,
  embedded = false,
  lastKnown,
}: AskPageProps & {
  askId: string;
  onClose?: () => void;
  onAnswered: () => void;
  embedded?: boolean;
  lastKnown?: Pick<AskItem, "title" | "question">;
}) {
  const queryClient = useQueryClient();

  // Set when an answer fails and the server may have recorded it all the same,
  // until the next one is sent.
  const [unsettled, setUnsettled] = useState<Error | null>(null);
  const replyLost = isReplyLost(unsettled);
  const awaitingAnswer = unsettled !== null;

  const query = useQuery<AskItem, Error>({
    queryKey: ["asks", askId],
    queryFn: () => fetchAskById(askId),
    enabled: askId !== "",
    refetchOnMount: embedded ? "always" : true,
    initialData: () =>
      queryClient.getQueryData<AsksListResponse>(["asks"])?.asks.find((a) => a.id === askId),
    initialDataUpdatedAt: () => queryClient.getQueryState(["asks"])?.dataUpdatedAt,
    refetchInterval: ({ state }) =>
      awaitingAnswer && !(state.data && isTerminal(state.data.state)) ? rereadMs : false,
  });

  const ask = query.data ?? null;
  const notFound = query.isError && query.error instanceof AskNotFoundError;
  const terminal = ask !== null && isTerminal(ask.state);

  /**
   * Consumable-entity settle: close this ask's tab, landing on /asks.
   *
   * Registered on `onSuccess`, NOT `onSettled` (mt#4503). `onSettled` is
   * documented by TanStack Query as running on both outcomes — "Error or
   * success... doesn't matter!" — so registering the settle there closed the tab
   * and navigated away on a FAILED resolve exactly as it did on a successful
   * one. The ask stayed `suspended` server-side and reappeared in the inbox with
   * no explanation, which reads to an operator as their answer silently not
   * taking. Every non-2xx `/api/asks/:id/resolve` documents — 403, 404, 409, 500,
   * 503 — reached that path.
   */
  function settle() {
    refreshAskViews(queryClient);
    onAnswered();
  }

  const suggestionOptionLabel = useCallback(
    (letter: string) => (ask ? (resolveProposalOption(ask, letter)?.label ?? null) : null),
    [ask]
  );

  // True while an answer is on the wire. A ref, because
  // TanStack publishes `isPending` a tick late and a second tap can arrive
  // before it does.
  const sendingRef = useRef(false);
  const release = () => {
    sendingRef.current = false;
  };

  /** When the server may have acted all the same, read the ask again (mt#6051). */
  function onFailure(error: Error): void {
    if (!mayHaveBeenRecorded(error)) return;
    setUnsettled(error);
    refreshAskViews(queryClient);
  }

  /** The one way an answer leaves this page: Send and Confirm both come through
   * here, so a tap on either blocks the other (mt#6017). */
  function sendOnce(send: () => void): void {
    if (sendingRef.current || lastKnown || (embedded && !onlineManager.isOnline())) return;
    sendingRef.current = true;
    setUnsettled(null);
    send();
  }

  const resolveMutation = useMutation({
    // Never queue a disconnected send for automatic replay on reconnect.
    ...(embedded ? { networkMode: "always" as const, retry: false } : {}),
    mutationFn: async ({
      target,
      optionLetter,
      resolvedIn = "inbox",
      words,
      note,
    }: {
      target: AskItem;
      optionLetter: string;
      /** Set for an answer in words; `optionLetter` is then {@link WORDS_ANSWER}. */
      words?: string;
      note?: string;
      /** Which surface the operator acted from. Defaults to the detail page's
       * own option buttons; the mt#3368 thread confirm passes its own value, so
       * the payload the proposal card SHOWS is the payload actually sent. The
       * page tells the two apart by it while a request is out. The server does
       * not: it records every answer from the Cockpit as "inbox" on purpose. */
      resolvedIn?: string;
    }) => {
      if (embedded) {
        // The decision may have changed since selection. Check it again before
        // sending. The server remains authoritative over concurrent responses.
        const latest = await fetchAskById(target.id);
        if (
          latest.id !== target.id ||
          !awaitingOperator(latest) ||
          latest.title !== target.title ||
          latest.question !== target.question ||
          JSON.stringify(latest.options) !== JSON.stringify(target.options)
        ) {
          void queryClient.invalidateQueries({ queryKey: ["asks"] });
          throw new Error("This Ask changed. Check it again before answering.");
        }
        if (!onlineManager.isOnline()) throw new Error("Offline. Your answer was not sent.");
      }
      // Shared payload composition (mt#2882 R3) — one contract definition in
      // AskDetail serves both the inline inbox actions and this detail page.
      await resolveAsk(
        target.id,
        words === undefined
          ? composeResolvePayload(target, optionLetter, resolvedIn, note)
          : composeWordsPayload(words, resolvedIn, note)
      );
    },
    // A mutation-level callback still runs if the operator leaves while sending.
    onSuccess: (_result, { target, words }) => {
      if (words !== undefined) clearAskWordsDraft(target.id);
      clearAskAnswerNote(target.id);
      settle();
    },
    onError: onFailure,
    onSettled: release,
  });

  function sendAnswer(
    target: AskItem,
    optionLetter: string,
    note?: string,
    resolvedIn?: string
  ): void {
    sendOnce(() => resolveMutation.mutate({ target, optionLetter, resolvedIn, note }));
  }

  function sendWords(target: AskItem, words: string, note?: string): void {
    sendOnce(() => resolveMutation.mutate({ target, optionLetter: WORDS_ANSWER, words, note }));
  }

  /**
   * Which answer is mid-request, derived from the mutation itself
   * (mt#4503).
   *
   * The page used to carry `const [resolving, setResolving] = useState(false)`
   * driven by each mutation's `onMutate`. That hand-rolled flag is what TanStack
   * Query's `isPending` already is — its guide's first example gates on
   * `mutation.isPending` for exactly this — and rebuilding it cost more than the
   * duplication: a boolean cannot name WHICH option is saving, and a page that
   * never reads `isPending` is a page that never reads `isError` either, which
   * is how the failure branch went unrendered for as long as it did. Reading
   * both off the mutation makes the two states arrive together.
   */
  /**
   * The resolve's variables, read ONCE and guarded (PR #3285 R1).
   *
   * `MutationObserverBaseResult.variables` is `TVariables | undefined`; the
   * pending and error VARIANTS narrow it to `TVariables`, which is why the
   * unguarded reads typechecked. The guard does not fix a reachable crash — it
   * removes the dependency on that narrowing holding, since a discriminated
   * union is a library-version detail and nothing here would fail loudly if a
   * future version widened it. One read, one guard, used by both derivations
   * below.
   */
  const resolveVars = resolveMutation.variables;

  const acting: AskActionInFlight | null =
    resolveMutation.isPending && resolveVars ? { optionLetter: resolveVars.optionLetter } : null;

  const actionError = resolveMutation.error;

  // Keep observing a submitted answer even when the conversation list goes stale.
  // Only the last confirmed question and delivery status are safe to show then.
  if (lastKnown) {
    return (
      <div className="space-y-3">
        <h3 className="font-medium">{lastKnown.title}</h3>
        <p className="whitespace-pre-wrap">{lastKnown.question}</p>
        <AskActionStatus acting={acting} error={actionError} />
      </div>
    );
  }

  return (
    <div className={embedded ? "min-w-0" : "p-4 max-w-3xl mx-auto w-full"}>
      {!embedded && (
        <Breadcrumb to="/asks" label="Asks">
          {/* displayId=ask.shortId (mt#2965): the breadcrumb renders before the
        per-id fetch settles, so this falls back to the raw uuid from the
        URL param (askId) while loading or for a legacy pre-backfill ask. */}
          <CopyId type="ask" id={askId} displayId={ask?.shortId} />
        </Breadcrumb>
      )}

      {query.isPending || (embedded && !query.isFetchedAfterMount && !query.isError) ? (
        <LoadingState message="Loading ask…" />
      ) : notFound ? (
        <div className="flex flex-col gap-1 py-8 text-center">
          <p className="text-sm text-muted-foreground">No ask with this id was found.</p>
          <p className="text-xs text-muted-foreground/70">
            The link may be malformed, or the ask belongs to a different workspace.
          </p>
        </div>
      ) : query.isError && !ask ? (
        <ErrorState
          prefix="Failed to load ask"
          error={query.error}
          className="[overflow-wrap:anywhere]"
        />
      ) : ask && terminal ? (
        // mt#4091 — a terminal ask renders the closure notice AND the full ask
        // body. This branch used to render the notice INSTEAD of <AskDetail>,
        // so resolving an ask destroyed the operator's view of what it had
        // asked: the question, the options with their descriptions, and the
        // contextRefs were all dropped, and the recorded answer showed as a raw
        // JSON payload. The per-id endpoint has always returned this data for a
        // terminal ask (mt#2669) — only the render discarded it.
        //
        // Read-only is a MODE on the same component rather than a second
        // renderer, which is what keeps the closed view from drifting from the
        // pending one — and it satisfies mt#3368's constraint structurally
        // rather than by convention: an already-resolved ask has no action
        // controls to offer, so there is nothing that could write to a closed
        // record. The mt#3215 auto-closed-vs-answered distinction lives in
        // TerminalAskNotice, which owns the closure phrasing.
        <div className="space-y-4">
          <TerminalAskNotice ask={ask} />
          <AskDetail ask={ask} readOnly onClose={onClose} />
        </div>
      ) : embedded && ask && (query.isError || ask.id !== askId || !awaitingOperator(ask)) ? (
        <p role="status">
          {query.isError ? "Ask status unavailable" : "This Ask no longer needs your answer."}
        </p>
      ) : ask ? (
        <AskDetail
          ask={ask}
          onResolve={sendAnswer}
          onAnswerInWords={sendWords}
          acting={acting}
          actionError={actionError}
          onClose={onClose}
        />
      ) : (
        <LoadingState message="Loading ask…" />
      )}

      {/* A read that fails keeps what is already on screen (mt#6051). */}
      {ask && query.isError && !notFound ? (
        <ErrorState
          prefix="Could not read the ask again"
          error={query.error}
          className="mt-2 text-xs [overflow-wrap:anywhere]"
        />
      ) : null}

      {/* mt#3365 — the discussion thread renders for BOTH open and terminal
          asks: "what was this asking me?" is a question the principal is at
          least as likely to have about one already closed. */}
      {!embedded && ask ? (
        <EntityThreadPanel
          entityType="ask"
          entityId={ask.id}
          className="mt-6"
          // mt#6017 — open or closed, a proposal reads as words.
          suggestionOptionLabel={suggestionOptionLabel}
          // mt#3368 — the confirm step. Supplied ONLY for a non-terminal ask:
          // an already-resolved ask has nothing left to confirm, and offering
          // the control there would invite a second write to a closed record.
          // Confirm routes into `resolveMutation`, the SAME path AskDetail's
          // own option buttons use, so there is exactly one resolve path and
          // `composeResolvePayload` remains its only payload source.
          {...(terminal
            ? {}
            : {
                proposalSlot: (proposal) => (
                  <>
                    <ResolveProposalCard
                      ask={ask}
                      proposal={proposal}
                      disabled={acting !== null}
                      // The card is the acting control only when the in-flight
                      // resolve is the one IT started — `resolvedIn` is what tells
                      // the two apart, and it is already on the mutation's own
                      // variables, so nothing extra has to be tracked.
                      confirming={
                        resolveMutation.isPending &&
                        resolveVars?.resolvedIn === RESOLVE_PROPOSAL_SURFACE
                      }
                      // The card words every failure as "not saved", which a lost
                      // reply does not show, so that one is said below it.
                      error={replyLost ? null : resolveMutation.error}
                      // `resolvedIn` must match what ResolveProposalCard rendered —
                      // the card offers it as exactly what is sent.
                      onConfirm={(optionLetter, note) =>
                        sendAnswer(ask, optionLetter, note, RESOLVE_PROPOSAL_SURFACE)
                      }
                    />
                    {replyLost && resolveVars?.resolvedIn === RESOLVE_PROPOSAL_SURFACE ? (
                      <AskActionFailure error={resolveMutation.error} className="mt-2 text-xs" />
                    ) : null}
                  </>
                ),
              })}
        />
      ) : null}
    </div>
  );
}
