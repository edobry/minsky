/**
 * AsksPage — the decision inbox (/asks, mt#2882).
 *
 * Console altitude (/product-thinking): an ask with lettered answers (its own
 * options, or the two an approval or review has) is answerable FROM THIS
 * SURFACE, through the same resolve endpoint the detail page drives; row
 * expansion shows the full question + option descriptions so the common
 * decision needs no navigation. Two kinds are finished on /ask/:id, which the
 * row links to: a question answered in words, and a credential or App grant
 * request (only Decline is offered here). The full context lives there too
 * (the "open" affordance per row). Which is which: `answerModeFor`.
 *
 * Unit-of-work bundles (agent-inbox pattern, mt#2882): asks sharing kind +
 * work anchor (parentTaskId — mt#N / gh#N) render as ONE decision group with
 * its members stacked inside, not N look-alike micro-approvals. Grouping is
 * render-side only (lib/ask-groups.ts); producer-side hygiene stays with the
 * ask lifecycle (mt#1034).
 *
 * Queue health (ISA-18.2 standing-alarm discipline): asks open >24h are
 * STANDING — marked per row and counted against a budget of
 * STANDING_ASK_BUDGET; an over-budget queue shows a warning chip. Default
 * order is needs-me (kind priority, then oldest first — accumulated debt on
 * top), matching the home triage band.
 *
 * Resolved view (mt#4092): the page also reaches TERMINAL asks, via a
 * pending/resolved control that defaults to pending. Before it, a resolved ask
 * was reachable only if you already held its deeplink — the per-id route
 * resolves any state (mt#2669) but no list in the product returned one, so an
 * ask closed by accident was gone from the product's navigation entirely. It is
 * a drill-down inside this console rather than a history route: an entity-browse
 * destination on the supervision spine is the IA this page was rebuilt away
 * from, and the operator who lost an ask is already standing here.
 *
 * Self-fetching via TanStack Query against GET /api/asks (shared ["asks"]
 * cache with the home TriageBand; the resolved view uses its own key so the
 * band never sees a terminal ask).
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link, useNavigate } from "react-router-dom";
import { entityToPath } from "../lib/entity-codec";
import { refreshAskViews } from "../lib/ask-queries";
import { useMutation, useQuery, useQueryClient, useMutationState } from "@tanstack/react-query";
import { ChevronDown, ChevronRight, ExternalLink } from "lucide-react";
import { Button } from "../components/ui/button";
import { AnswerChoice, useAnswerChoices } from "../components/AnswerChoice";
import { clearAskAnswerNote } from "../components/AskAnswerNote";
import { TerminalAskNotice } from "../components/TerminalAskNotice";
import { LoadingState } from "../components/LoadingState";
import { ErrorState } from "../components/ErrorState";
import { EntityRef } from "../components/EntityRef";
import { Prose } from "../components/Prose";
import { LinkifiedText } from "../components/LinkifiedText";
import { AskReasons } from "../components/AskReasons";
import { AskReadLinks } from "../components/AskReadLinks";
import { useEntityIndex } from "../lib/use-entity-index";
import { useListControls, type SortDir } from "../lib/useListControls";
import { formatRequestor, formatRequestorOption } from "../lib/entity-labels";
import {
  answerModeFor,
  groupAsks,
  inlineActionsFor,
  consequenceSnippet,
  isStanding,
  STANDING_ASK_BUDGET,
  type AskGroup,
  type InlineAction,
} from "../lib/ask-groups";
import { cn } from "../lib/utils";
import { formatDeadlineRemaining, formatRelative } from "../lib/format";
import { stripOptionLetterPrefix } from "@minsky/shared/ask-option-label";
import {
  fetchAsksScoped,
  fetchTerminalAsks,
  resolveAsk,
  AskActionFailure,
  SAVING_ANSWER_WORDS,
  mayHaveBeenRecorded,
  composeResolvePayload,
  kindStyle,
  KIND_PRIORITY,
  type AskItem,
  type AsksListResponse,
} from "../widgets/AskDetail";
import {
  useProject,
  useOptionalProject,
  projectLabelById,
  shouldShowProjectIndicator,
} from "../lib/project-context";
import { ProjectBadge } from "../components/ProjectBadge";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select";

// ---------------------------------------------------------------------------
// Filter / sort types — filters apply to ASKS, sort + pagination to GROUPS.
// ---------------------------------------------------------------------------

type SortKey = "priority" | "age" | "kind";

/**
 * Which slice of the queue the page is showing (mt#4092).
 *
 * `resolved` is a drill-down INSIDE this console, not a separate destination: a
 * top-level history route would put an entity-browse page on the supervision
 * spine, and the operator who wants a resolved ask is already standing on the
 * page where it disappeared from.
 */
type AskView = "pending" | "resolved";

type Filters = {
  kind: string;
  requestor: string;
  cohort: string;
};

// ---------------------------------------------------------------------------
// Inline action mutations
// ---------------------------------------------------------------------------

const INLINE_ACTION_KEY = "asks-inline-action";

type ResolveVariables = { ask: AskItem; optionLetter: string; note?: string };
type ActionVariables = ResolveVariables & { scope: string | null };

function useInlineAskActions() {
  // Which project's list a request was sent from: only that list can lose the
  // row it was sent on.
  const { selectedSlug } = useProject();
  const queryClient = useQueryClient();
  const choices = useAnswerChoices();
  // Asks with a request on the wire. A ref, because TanStack publishes
  // `isPending` a tick late and a second tap can arrive before it does.
  const inFlight = useRef(new Set<string>());

  /**
   * Refresh the lists so the answered row leaves the inbox.
   *
   * `onSuccess`, not `onSettled` (mt#4503): `onSettled` runs on both outcomes,
   * so a FAILED inline action cleared the pending marker and re-rendered the row
   * exactly as an idle one — the operator's click produced a brief gray-out and
   * then nothing at all, while the ask stayed open server-side.
   */
  const settle = () => {
    refreshAskViews(queryClient);
  };
  /** When the server may have acted all the same, read the list again (mt#6051). */
  const onFailure = (error: Error) => {
    if (mayHaveBeenRecorded(error)) settle();
  };

  const resolveMutation = useMutation({
    mutationKey: [INLINE_ACTION_KEY, "resolve"],
    mutationFn: ({ ask, optionLetter, note }: ActionVariables) =>
      resolveAsk(ask.id, composeResolvePayload(ask, optionLetter, "inbox", note)),
    onSuccess: (_data, { ask }) => {
      // Only a sent answer is forgotten; a failed one keeps its choice (mt#5804).
      choices.clear(ask.id);
      clearAskAnswerNote(ask.id);
      settle();
    },
    onError: onFailure,
    onSettled: (_data, _error, { ask }) => inFlight.current.delete(ask.id),
  });

  /**
   * Every inline answer's state, read from the mutation cache (mt#4503,
   * mt#5804). Per ask, because a choice can be sent on one row while another
   * row's request is still out, and `useMutation` only reports the newest.
   */
  const sends = useMutationState({
    filters: { mutationKey: [INLINE_ACTION_KEY] },
    select: (mutation) => {
      const variables = mutation.state.variables as ActionVariables | undefined;
      return {
        ask: variables?.ask,
        scope: variables?.scope,
        optionLetter: variables?.optionLetter,
        status: mutation.state.status,
        error: mutation.state.error,
      };
    },
  });
  // Oldest first, so the last entry per ask is its newest action.
  const latest = new Map(sends.map((send) => [send.ask?.id, send]));

  return {
    choices,
    /** The answer in flight on this ask, and which option it carries. */
    actingOn(askId: string): { optionLetter?: string } | null {
      const send = latest.get(askId);
      return send?.status === "pending" ? send : null;
    },
    /** This ask's last action's failure, so only its own row shows it. */
    failureOf(askId: string): Error | null {
      return latest.get(askId)?.error ?? null;
    },
    resolve(variables: ResolveVariables) {
      if (inFlight.current.has(variables.ask.id)) return;
      inFlight.current.add(variables.ask.id);
      resolveMutation.mutate({ ...variables, scope: selectedSlug });
    },
    /** Asks this list no longer holds, whose last action may have been recorded. */
    leftPending(pending: AskItem[]): AskItem[] {
      return [...latest.values()].flatMap(({ ask, scope, error }) =>
        ask &&
        scope === selectedSlug &&
        mayHaveBeenRecorded(error) &&
        !pending.some((a) => a.id === ask.id)
          ? [ask]
          : []
      );
    },
  };
}

type InlineAskActions = ReturnType<typeof useInlineAskActions>;

// ---------------------------------------------------------------------------
// Requestor display cell (mt#2883)
// ---------------------------------------------------------------------------

function RequestorCell({
  requestor,
  parentTaskId,
}: {
  requestor: string;
  parentTaskId: string | null;
}) {
  const display = formatRequestor(requestor, parentTaskId);
  return (
    <span
      className={cn(
        "text-xs text-muted-foreground flex-shrink-0 max-w-[140px] truncate hidden sm:block",
        display.isAscribed ? "italic" : "font-mono"
      )}
      title={display.raw}
    >
      {display.label}
    </span>
  );
}

// ---------------------------------------------------------------------------
// Inline action bar — the ask's own typed actions (mt#2882).
//
// Option labels are producer-supplied and routinely 40-60 chars ("[a] GitHub
// Actions migrate-on-merge (recommended)"), so this bar CANNOT share the
// title line: three of them need ~860px against a row width of ~970px, which
// is what pushed the open-detail affordance off-screen and squeezed
// the title button to zero width (mt#3246). It wraps within its own band
// instead, and each label is width-capped with the full text on hover so one
// pathological label can't reintroduce the overflow.
// ---------------------------------------------------------------------------

// Narrow lists wrap the whole label: an option cut off with no hover to
// recover it is not one a phone user can choose between (mt#5659).
const ACTION_LABEL_CLASSES =
  "whitespace-normal text-left [@container_(min-width:56rem)]:min-h-6 [@container_(min-width:56rem)]:max-w-[22rem] [@container_(min-width:56rem)]:whitespace-nowrap [@container_(min-width:56rem)]:py-0";

/**
 * Choosing an option sends nothing; the send control under the band does
 * (mt#5804). That control takes its own full line, so appearing does not move
 * the options.
 */
function InlineActionBar({
  ask,
  actions,
  inline,
  pending,
}: {
  ask: AskItem;
  actions: InlineAskActions;
  inline: InlineAction[];
  pending: boolean;
}) {
  // Which control in THIS row is mid-request. `pending` says the row is busy;
  // this says which action the operator actually took (mt#4503).
  const acting = actions.actingOn(ask.id);
  const failure = actions.failureOf(ask.id);
  const chosen = actions.choices.chosen(ask);

  const options = inline.map((a) => ({
    letter: a.optionLetter,
    name: stripOptionLetterPrefix(a.label),
    title: optionTitle(ask, a),
    content: (
      <span className="min-w-0 [overflow-wrap:anywhere] [@container_(min-width:56rem)]:truncate">
        {stripOptionLetterPrefix(a.label)}
      </span>
    ),
  }));

  const layout = (group: ReactNode) => (
    <div data-testid="inline-ask-bar" className="flex min-w-0 flex-wrap items-center gap-1">
      {group}
      {pageLink}
    </div>
  );

  const status =
    acting !== null ? (
      <p role="status" className="text-xs text-muted-foreground" data-testid="inline-ask-status">
        {SAVING_ANSWER_WORDS}
      </p>
    ) : failure !== null ? (
      <div data-testid="inline-ask-error">
        <AskActionFailure error={failure} className="text-xs" />
      </div>
    ) : null;

  // A question answered in words, or through a panel, is finished on its page.
  const mode = answerModeFor(ask);
  const pageLink =
    mode === "words" || mode === "panel" ? (
      <Link
        to={entityToPath("ask", ask.id)}
        className="inline-flex min-h-11 items-center rounded-md px-1 text-xs font-medium text-foreground underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@container_(min-width:56rem)]:min-h-6"
      >
        {mode === "words" ? "Answer in words" : "Answer on its page"}
      </Link>
    ) : null;

  if (mode === "words") {
    return (
      <div data-testid="inline-ask-bar" className="flex min-w-0 flex-wrap items-center gap-1">
        {pageLink}
      </div>
    );
  }

  return (
    <AnswerChoice
      options={options}
      question={ask.title}
      chosen={chosen}
      onChoose={(letter) => actions.choices.choose(ask, letter)}
      onCancel={() => actions.choices.clear(ask.id)}
      noteTarget={ask}
      onSend={(optionLetter, note) => actions.resolve({ ask, optionLetter, note })}
      busy={pending}
      sending={acting?.optionLetter !== undefined && acting.optionLetter === chosen}
      layout={layout}
      optionClassName={ACTION_LABEL_CLASSES}
    >
      {status}
    </AnswerChoice>
  );
}

/** Hover text for an option button: the label (which may be truncated on
 *  screen) plus its description when the producer supplied one. Carries the
 *  normalized label, matching what the button shows — the tooltip's job is to
 *  un-truncate the visible text, not to reintroduce a stripped prefix. */
function optionTitle(ask: AskItem, a: InlineAction): string {
  const description = ask.options?.[a.optionLetter.charCodeAt(0) - 65]?.description;
  const label = stripOptionLetterPrefix(a.label);
  return description ? `${label} — ${description}` : label;
}

// ---------------------------------------------------------------------------
// Expanded row body — the full question + option descriptions.
// ---------------------------------------------------------------------------

/**
 * The question renders through the shared `<Prose>` Markdown renderer, not as
 * `whitespace-pre-wrap` text (mt#3639). Ask questions are agent-authored
 * Markdown — GFM comparison tables, emphasis, entity refs — and this surface
 * showed all of it as literal syntax while `/ask/:id` rendered the same field
 * correctly through `<Prose>`. Option labels and descriptions get the same
 * entity-linkification the detail page gives them — and, since mt#4630, the
 * same AFFORDANCES too. That sentence used to be true only of the linking:
 * `<LinkifiedText>` emitted a bare anchor, so a ref in an option had no hover
 * card and no peek while the identical ref in the question above it had both.
 *
 * `Prose` keeps the band's muted tone via `className`: the expansion is
 * secondary to the row header, and the fix is about Markdown structure, not
 * about restyling the row. This is an override, not a conflict — `Prose`
 * composes its own `text-foreground/90` with the incoming class through
 * `cn()` (clsx + tailwind-merge), which resolves the pair to the caller's:
 * `cn("break-words text-sm text-foreground/90", "text-muted-foreground")`
 * returns `"break-words text-sm text-muted-foreground"`, so the outcome does
 * not depend on stylesheet order.
 *
 * Split out of `AskRow` so `useEntityIndex()` mounts only with an EXPANDED
 * row. The hook's TanStack queries dedupe across mounts, but its `useMemo`
 * id-set build does not — a queue of collapsed rows would each pay for one.
 */
function AskExpandedBody({ ask }: { ask: AskItem }) {
  const entityIndex = useEntityIndex();
  return (
    <div className="border-t border-border/60 px-9 py-2 text-sm text-muted-foreground">
      <AskReadLinks metadata={ask.metadata} />
      <Prose entityIndex={entityIndex} className="text-muted-foreground">
        {ask.question}
      </Prose>
      <AskReasons metadata={ask.metadata} index={entityIndex} />
      {ask.options && ask.options.length > 0 && (
        <ul className="mt-2 space-y-1">
          {ask.options.map((opt, i) => (
            <li key={`${opt.label}-${i}`} className="text-xs">
              <span className="font-medium text-foreground">
                {/* This surface renders the letter, so a producer's own
                    "B — " / "[b] " prefix would double it (mt#3253). */}
                {String.fromCharCode(65 + i)}.{" "}
                <LinkifiedText text={stripOptionLetterPrefix(opt.label)} index={entityIndex} />
              </span>
              {opt.description && (
                <span className="ml-1">
                  — <LinkifiedText text={opt.description} index={entityIndex} />
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
      {ask.response?.note && (
        <div
          role="group"
          aria-label="Recorded answer"
          className="mt-3 min-w-0 [overflow-wrap:anywhere]"
        >
          <TerminalAskNotice ask={ask} />
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// One ask row — badge, title, inline actions, expandable question.
// ---------------------------------------------------------------------------

function AskRow({
  ask,
  actions,
  inGroup,
  resolved = false,
}: {
  ask: AskItem;
  actions: InlineAskActions;
  inGroup: boolean;
  /**
   * Render as a RECORD rather than a decision (mt#4092). A terminal ask has
   * nothing to act on, so the inline action bar is gone; the deadline and the
   * standing marker are gone too — both are statements about attention still
   * owed, and this ask no longer owes any. What replaces them is what the
   * operator came for: which terminal state it landed in, when it concluded,
   * and who concluded it.
   */
  resolved?: boolean;
}) {
  const navigate = useNavigate();
  const [expanded, setExpanded] = useState(false);
  const ks = kindStyle(ask.kind);
  // Project identity in the all-projects view (mt#4773) — same affordance and
  // when-to-show rule as task/changeset/agent rows. Optional context: a row
  // rendered outside the provider has no selection to indicate.
  const projectCtx = useOptionalProject();
  const projectLabel =
    projectCtx && shouldShowProjectIndicator(projectCtx.projects, projectCtx.selectedSlug)
      ? projectLabelById(projectCtx.projects, ask.projectId ?? null)
      : null;
  const deadlineStr = resolved ? null : formatDeadlineRemaining(ask.deadline);
  const isOverdue = deadlineStr === "overdue";
  const standing = !resolved && isStanding(ask);
  const pending = actions.actingOn(ask.id) !== null;
  const inline = resolved ? [] : inlineActionsFor(ask);
  const concludedAt = ask.closedAt ?? ask.respondedAt ?? ask.createdAt;

  return (
    <div
      className={cn(
        "rounded-md border border-border bg-card transition-colors",
        inGroup && "border-border/60",
        pending && "opacity-50 pointer-events-none"
      )}
    >
      {/* Narrow lists (mt#5659): the title takes its own wrapping line and
          everything else sits below it. Wide lists keep one line. The switch
          is on the LIST's width, not the viewport's, because the side rail
          takes its room from the list. */}
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 px-3 py-2 [@container_(min-width:56rem)]:flex-nowrap">
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          aria-expanded={expanded}
          aria-label={`${expanded ? "Collapse" : "Expand"} question: ${ask.title}`}
          className="grid min-w-0 basis-full grid-cols-[auto_minmax(0,1fr)] items-start gap-x-2 gap-y-1 overflow-hidden rounded-sm text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@container_(min-width:56rem)]:flex [@container_(min-width:56rem)]:flex-1 [@container_(min-width:56rem)]:basis-0 [@container_(min-width:56rem)]:items-center"
        >
          {expanded ? (
            <ChevronDown
              aria-hidden
              className="col-start-1 row-start-1 mt-0.5 h-3.5 w-3.5 flex-shrink-0 text-muted-foreground [@container_(min-width:56rem)]:mt-0"
            />
          ) : (
            <ChevronRight
              aria-hidden
              className="col-start-1 row-start-1 mt-0.5 h-3.5 w-3.5 flex-shrink-0 text-muted-foreground [@container_(min-width:56rem)]:mt-0"
            />
          )}
          <span className="col-start-2 row-start-2 flex items-center gap-2 empty:hidden [@container_(min-width:56rem)]:contents">
            {!inGroup && (
              <span
                className={`text-xs px-1.5 py-0.5 rounded-full font-medium flex-shrink-0 ${ks.badge}`}
              >
                {ks.priority}
              </span>
            )}
            {/* ask#N short id (mt#2965) — absent for legacy pre-backfill asks. */}
            {ask.shortId && (
              <span className="font-mono text-xs text-muted-foreground flex-shrink-0">
                {ask.shortId}
              </span>
            )}
          </span>
          <span className="col-start-2 row-start-1 min-w-0 text-sm font-medium text-foreground [overflow-wrap:anywhere] [@container_(min-width:56rem)]:flex-1 [@container_(min-width:56rem)]:truncate">
            {ask.title}
          </span>
        </button>

        {/* Line two on a narrow list; part of the single line on a wide one. */}
        <div className="flex min-w-0 basis-full flex-wrap items-center gap-2 pl-[1.375rem] [@container_(min-width:56rem)]:contents">
          {/* Project identity (mt#4773) — all-projects view only. */}
          {projectLabel && <ProjectBadge label={projectLabel} className="flex-shrink-0" />}

          <RequestorCell requestor={ask.requestor} parentTaskId={ask.parentTaskId ?? null} />

          {/* Per-row standing marker (mt#2917): de-emphasized to a plain dot +
            label rather than a filled pill — a queue can carry a dozen
            standing rows at once, and a repeated loud chip on every one of
            them drowns the exceptional signal. The queue-level "N standing"
            chip (header, GroupCard) stays a filled pill — that's the ONE
            aggregate worth calling out loudly. */}
          {standing && (
            <span
              className="flex flex-shrink-0 items-center gap-1 text-xs text-warn-amber tabular-nums"
              title={`Open since ${ask.createdAt} — standing (>24h)`}
            >
              <span className="h-1.5 w-1.5 rounded-full bg-warn-amber" aria-hidden />
              standing
            </span>
          )}
          {deadlineStr && (
            <span
              className={`text-xs flex-shrink-0 tabular-nums ${
                isOverdue ? "text-destructive font-medium" : "text-muted-foreground"
              }`}
            >
              {deadlineStr}
            </span>
          )}
          {/* Which terminal state, named (mt#4092). `closed` is the ordinary
            answered case and reads as noise on every row, so it stays implicit;
            `cancelled` and `expired` mean the ask went away WITHOUT the
            operator answering it, which is exactly what someone hunting for a
            lost decision needs to see. */}
          {resolved && ask.state !== "closed" && (
            <span className="flex-shrink-0 rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
              {ask.state}
            </span>
          )}
          {resolved && ask.response?.responder && (
            <span
              className="hidden flex-shrink-0 max-w-[140px] truncate text-xs italic text-muted-foreground sm:block"
              title={`Concluded by ${ask.response.responder}`}
            >
              {ask.response.responder}
            </span>
          )}
          {/* Age and the open button travel together, so the button cannot
            wrap onto a line by itself. */}
          <div className="ml-auto flex items-center gap-2 [@container_(min-width:56rem)]:contents">
            <span
              className="w-14 flex-shrink-0 text-right text-xs tabular-nums text-muted-foreground"
              title={resolved ? `Concluded ${concludedAt}` : `Opened ${ask.createdAt}`}
            >
              {formatRelative(resolved ? concludedAt : ask.createdAt)}
            </span>

            {/* Navigation, not a decision — anchored at the row's right edge so
            full detail is reachable from a fixed position on every row. */}
            <button
              type="button"
              aria-label={`Open ask ${ask.shortId ?? ask.id}`}
              title="Full detail (context, discussion)"
              onClick={() => navigate(`/ask/${encodeURIComponent(ask.id)}`)}
              className="flex-shrink-0 rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <ExternalLink aria-hidden className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      </div>

      {/* Consequence + actions share one band, consequence FIRST: what the
          decision does is read before it is taken. Short action sets (Approve
          / Deny) sit on the consequence's line, so a row that already
          fit keeps its two-line height; a long option set wraps beneath it
          rather than overflowing the card (mt#3246). */}
      {!expanded && (
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-3 pb-2 pl-9">
          {/* Collapsed consequence line (PR #2027 R2): the question's lead
              sentence — what this decision DOES — readable without expansion.
              `basis-64` is what makes the band wrap correctly: flex line
              breaking uses the flex BASE size, so a zero-basis consequence
              would let a 900px action bar share its line and collapse it to an
              ellipsis. Declaring 16rem of wanted width means the actions wrap
              below whenever they'd starve it, while still shrinking (min-w-0)
              on a narrow window. */}
          <p className="min-w-0 flex-1 basis-64 truncate text-xs text-muted-foreground">
            {consequenceSnippet(ask.question)}
          </p>
          {!resolved && (
            <InlineActionBar ask={ask} actions={actions} inline={inline} pending={pending} />
          )}
        </div>
      )}

      {/* Expanded: the full question + option descriptions — the decision is
          readable here, without opening the detail page. Actions follow the
          question so the expanded read order is question → options → act. */}
      {expanded && (
        <>
          <AskExpandedBody ask={ask} />
          {!resolved && (
            <div className="px-3 pb-2 pl-9">
              <InlineActionBar ask={ask} actions={actions} inline={inline} pending={pending} />
            </div>
          )}
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Group subject badge — the shared work anchor for a decision group.
// Mixed id-space (ask-groups.ts `askSubject`): `group.subject` may be an
// `mt#N` Minsky task ref, a `gh#N` GitHub issue ref, or another
// producer-supplied string. <EntityRef> assumes a known RoutableEntityType,
// so only the `mt#N` case is safe to route through it — sniffed with an
// explicit, narrow regex rather than a generic "looks like an id" heuristic.
// Anything else (including `gh#N`) stays plain text: a mis-sniffed `gh#`
// rendered as a broken Minsky link would be worse than not linking at all
// (mt#3187).
// ---------------------------------------------------------------------------
const MT_TASK_SUBJECT_RE = /^mt#\d+$/;

export function GroupSubjectBadge({ subject }: { subject: string }) {
  if (MT_TASK_SUBJECT_RE.test(subject)) {
    return (
      <EntityRef type="task" id={subject} className="text-xs">
        {subject}
      </EntityRef>
    );
  }
  return <span className="font-mono text-xs text-muted-foreground">{subject}</span>;
}

// ---------------------------------------------------------------------------
// A decision group — one bundle per unit of work.
// ---------------------------------------------------------------------------

function GroupCard({ group, actions }: { group: AskGroup; actions: InlineAskActions }) {
  const single = group.asks.length === 1;
  const first = group.asks[0];
  if (single && first) {
    return <AskRow ask={first} actions={actions} inGroup={false} />;
  }
  const ks = kindStyle(group.kind);
  return (
    <div className="rounded-md border border-border bg-card/60">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 px-3 py-2">
        <span
          className={`text-xs px-1.5 py-0.5 rounded-full font-medium flex-shrink-0 ${ks.badge}`}
        >
          {ks.priority}
        </span>
        <span className="truncate text-sm font-medium text-foreground">
          {group.asks.length} × {group.kind}
        </span>
        {group.subject && <GroupSubjectBadge subject={group.subject} />}
        {group.standingCount > 0 && (
          <span className="rounded bg-warn-amber/30 px-1.5 py-0.5 text-xs text-foreground tabular-nums">
            {group.standingCount} standing
          </span>
        )}
        <span className="ml-auto text-xs tabular-nums text-muted-foreground">
          oldest {formatRelative(group.oldestCreatedAt)}
        </span>
      </div>
      <div className="space-y-1 border-t border-border/60 p-2">
        {group.asks.map((ask) => (
          <AskRow key={ask.id} ask={ask} actions={actions} inGroup />
        ))}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Main page component
// ---------------------------------------------------------------------------

export function AsksPage() {
  const actions = useInlineAskActions();

  /**
   * Pending is the DEFAULT and is not persisted (mt#4092). The page's job is to
   * show what still needs the principal; landing on a history view because of
   * something you did last week would defeat it. The resolved view is a
   * drill-down you ask for, every time.
   */
  const [view, setView] = useState<AskView>("pending");
  const resolvedView = view === "resolved";
  const { selectedSlug, queryParam } = useProject();

  const query = useQuery<AsksListResponse, Error>({
    // The pending-view key is ["asks", selectedSlug] — the SAME key
    // TriageBand.tsx's home band uses, so the console and the radiator
    // always agree (mt#4092's original invariant, now project-scoped in
    // lockstep per mt#4731). The resolved/terminal view gets its OWN key so
    // the home band can never be poisoned with closed asks.
    queryKey: resolvedView ? ["asks", "terminal", selectedSlug] : ["asks", selectedSlug],
    queryFn: () =>
      resolvedView ? fetchTerminalAsks(undefined, queryParam) : fetchAsksScoped(queryParam),
    staleTime: resolvedView ? 60_000 : 10_000,
    // A record does not change under you; polling it every 10s buys nothing.
    refetchInterval: resolvedView ? false : 10_000,
  });

  // A choice not yet sent outlives a refresh, but not its question (mt#5804).
  // The resolved view's list says nothing about what is still pending.
  const pruneChoices = actions.choices.prune;
  const pendingAsks = resolvedView ? undefined : query.data?.asks;
  useEffect(() => {
    if (pendingAsks) pruneChoices(pendingAsks);
  }, [pendingAsks, pruneChoices]);

  const asks = query.data?.asks ?? [];
  const leftPending = !resolvedView && query.data ? actions.leftPending(query.data.asks) : [];
  const truncated = query.data?.truncated === true;
  const matchedTotal = query.data?.total ?? asks.length;

  const uniqueKinds = [...new Set(asks.map((a) => a.kind))].sort();
  const uniqueRequestors = [...new Set(asks.map((a) => a.requestor))].sort();
  const uniqueCohorts = [...new Set(asks.map((a) => a.windowKey ?? "(none)"))].sort();
  // Standing is "open past 24h" — a statement about attention still owed, so it
  // is meaningless once every row in the list is terminal (mt#4092). Left
  // uncomputed rather than merely unrendered: every resolved ask older than a
  // day satisfies isStanding(), so a resolved view would otherwise carry a
  // permanently over-budget alarm chip about nothing.
  const standingTotal = resolvedView ? 0 : asks.filter((a) => isStanding(a)).length;
  const overBudget = standingTotal > STANDING_ASK_BUDGET;

  // useListControls supplies filter state + Clear only. Pagination is
  // deliberately unused (PR #2027 R1): grouping must consume the FULL
  // filtered set — paginating asks before bundling drops items and can split
  // a unit-of-work across pages. The queue is small by design (the standing
  // budget keeps it so); if it ever needs paging, page over GROUPS.
  const controls = useListControls<AskItem, "age", Filters>({
    items: asks,
    defaultPageSize: 25, // unused — see filteredAsks below
    defaultSortKey: "age",
    defaultSortDir: "asc",
    defaultFilters: { kind: "all", requestor: "all", cohort: "all" },
    prefix: "asks",
    filterFn: () => true, // unused — see filteredAsks below
    sortFn: () => 0,
  });

  const { filters } = controls;
  const filteredAsks = asks.filter((item) => {
    if (filters.kind !== "all" && item.kind !== filters.kind) return false;
    if (filters.requestor !== "all" && item.requestor !== filters.requestor) return false;
    if (filters.cohort !== "all" && (item.windowKey ?? "(none)") !== filters.cohort) return false;
    return true;
  });

  const [groupSort, setGroupSort] = useState<`${SortKey}_${SortDir}`>("priority_asc");
  const groups = groupAsks(filteredAsks);
  const [sortKey, sortDir] = groupSort.split("_") as [SortKey, SortDir];
  const mult = sortDir === "asc" ? 1 : -1;
  groups.sort((a, b) => {
    switch (sortKey) {
      case "priority": {
        const diff = KIND_PRIORITY[a.kind] - KIND_PRIORITY[b.kind];
        if (diff !== 0) return diff * mult;
        // Needs-me tiebreak: oldest accumulated debt first.
        return new Date(a.oldestCreatedAt).getTime() - new Date(b.oldestCreatedAt).getTime();
      }
      case "age":
        return (
          (new Date(a.oldestCreatedAt).getTime() - new Date(b.oldestCreatedAt).getTime()) * mult
        );
      case "kind":
        return a.kind.localeCompare(b.kind) * mult;
      default:
        return 0;
    }
  });

  // A read that fails keeps the rows already on screen (mt#6051).
  const loadError = query.isError ? (
    <ErrorState
      prefix="Failed to load asks"
      error={query.error}
      className="[overflow-wrap:anywhere]"
    />
  ) : null;

  if (query.isError && !query.data) {
    return <div className="p-4 max-w-5xl mx-auto w-full">{loadError}</div>;
  }

  return (
    <div className="p-4 max-w-5xl mx-auto w-full space-y-3">
      {/* Header + controls */}
      <div className="flex items-center justify-between gap-4 flex-wrap">
        <h1 className="text-h1 font-semibold text-foreground">
          Asks
          {filteredAsks.length > 0 && resolvedView && (
            <span className="ml-2 text-sm font-normal text-muted-foreground">
              {filteredAsks.length} resolved
              {/* Honest about the cap: the list is bounded, and saying so beats
                  a page that silently looks like the whole record. */}
              {truncated && ` of ${matchedTotal}`}
            </span>
          )}
          {filteredAsks.length > 0 && !resolvedView && (
            <span className="ml-2 text-sm font-normal text-muted-foreground">
              {filteredAsks.length} pending
            </span>
          )}
          {standingTotal > 0 && (
            <span
              className={cn(
                "ml-2 inline-block whitespace-nowrap rounded px-1.5 py-0.5 text-xs tabular-nums",
                overBudget ? "bg-warn-amber/40 text-foreground" : "bg-muted text-muted-foreground"
              )}
              title={`Asks open >24h. Standing budget: ${STANDING_ASK_BUDGET} (ISA-18.2 standing-alarm ceiling) — above it the QUEUE is unhealthy, independent of any single ask.`}
            >
              {standingTotal} standing{overBudget ? ` / budget ${STANDING_ASK_BUDGET}` : ""}
            </span>
          )}
        </h1>

        <div className="flex flex-wrap items-center gap-2">
          <Select value={view} onValueChange={(v) => setView(v as AskView)}>
            <SelectTrigger aria-label="View">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="pending">Pending</SelectItem>
              <SelectItem value="resolved">Resolved</SelectItem>
            </SelectContent>
          </Select>

          <Select
            value={controls.filters.kind}
            onValueChange={(v) => controls.setFilter("kind", v)}
          >
            <SelectTrigger aria-label="Filter by kind">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All kinds</SelectItem>
              {uniqueKinds.map((k) => (
                <SelectItem key={k} value={k}>
                  {k}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          <Select
            value={controls.filters.requestor}
            onValueChange={(v) => controls.setFilter("requestor", v)}
          >
            <SelectTrigger aria-label="Filter by requestor">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All requestors</SelectItem>
              {uniqueRequestors.map((r) => {
                const label = formatRequestorOption(r);
                return (
                  <SelectItem key={r} value={r}>
                    {label.length > 30 ? label.slice(0, 30) + "..." : label}
                  </SelectItem>
                );
              })}
            </SelectContent>
          </Select>

          <Select
            value={controls.filters.cohort}
            onValueChange={(v) => controls.setFilter("cohort", v)}
          >
            <SelectTrigger aria-label="Filter by cohort">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All cohorts</SelectItem>
              {uniqueCohorts.map((c) => (
                <SelectItem key={c} value={c}>
                  {c}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          {/* Sorts GROUPS, and the resolved view has none — its order is fixed
              at most-recently-concluded, which is the only order the "where did
              my ask go" question has an answer in. */}
          {!resolvedView && (
            <Select
              value={groupSort}
              onValueChange={(v) => setGroupSort(v as `${SortKey}_${SortDir}`)}
            >
              <SelectTrigger aria-label="Sort order">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="priority_asc">Needs me first</SelectItem>
                <SelectItem value="age_asc">Oldest first</SelectItem>
                <SelectItem value="age_desc">Newest first</SelectItem>
                <SelectItem value="kind_asc">Kind (A-Z)</SelectItem>
              </SelectContent>
            </Select>
          )}

          {controls.hasActiveFilters && (
            <Button variant="ghost" size="sm" onClick={controls.clearFilters} className="text-xs">
              Clear
            </Button>
          )}
        </div>
      </div>

      {loadError}

      {leftPending.map((ask) => (
        <p
          key={ask.id}
          role="status"
          data-testid="ask-left-pending"
          className="text-xs text-muted-foreground [overflow-wrap:anywhere]"
        >
          “{ask.title}” has left the pending list.{" "}
          <Link to={entityToPath("ask", ask.id)} className="underline underline-offset-2">
            Open it to see what was recorded
          </Link>
          .
        </p>
      ))}

      {query.isLoading ? (
        <LoadingState message="Loading..." variant="page" />
      ) : resolvedView ? (
        filteredAsks.length === 0 ? (
          <div className="py-12 text-center">
            <p className="text-sm font-medium text-foreground">No resolved asks</p>
            <p className="mt-1 text-xs text-muted-foreground">
              {controls.hasActiveFilters
                ? "No asks match your current filters."
                : "Nothing has been closed, cancelled, or expired yet."}
            </p>
          </div>
        ) : (
          /* Flat and newest-concluded-first — NOT grouped. Unit-of-work bundles
             exist so N look-alike approvals become one decision; there is no
             decision left to make here, and grouping a record only hides rows
             behind a header. */
          <div className="space-y-1.5 [container-type:inline-size]">
            {filteredAsks.map((ask) => (
              <AskRow key={ask.id} ask={ask} actions={actions} inGroup={false} resolved />
            ))}
          </div>
        )
      ) : groups.length === 0 ? (
        <div className="py-12 text-center">
          <p className="text-sm font-medium text-foreground">No pending asks</p>
          <p className="mt-1 text-xs text-muted-foreground">
            {controls.hasActiveFilters
              ? "No asks match your current filters."
              : "All clear — nothing needs your attention."}
          </p>
        </div>
      ) : (
        <div className="space-y-1.5 [container-type:inline-size]">
          {groups.map((group) => (
            <GroupCard key={group.key} group={group} actions={actions} />
          ))}
        </div>
      )}
    </div>
  );
}
