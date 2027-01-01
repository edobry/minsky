/**
 * MessagesPage — the "/messages" route (mt#4874).
 *
 * Cross-session peer messages, both halves against each other: what this
 * project's conversations SENT (a `SendMessage` tool call) and what they
 * RECEIVED (a delivered message carrying a structured `origin` envelope).
 *
 * The interesting thing this can show is the PAIRING, and specifically where it
 * fails. The sender's transcript records attempts; the receiver's records only
 * deliveries — so a send with no matching delivery is signal rather than a gap
 * in the page.
 *
 * ## Three renderings this page deliberately refuses
 *
 * 1. **`sent - received` as an undelivered count.** The gap is real and its
 *    composition is unmeasured: a send to a subagent lands in that subagent's
 *    transcript, and whether that transcript was ingested is a different
 *    question from whether the message arrived. The vendor documentation adds
 *    held, refused, expired, over-size, burst and loop-throttled outcomes. So an
 *    unpaired send says "no delivery record found" and is never totalled.
 * 2. **A guessed pairing.** When a body matches more than one send in the
 *    window the row says so; it does not pick one. Two identical sends stamped
 *    at the same instant are a measured property of the corpus, not a corner
 *    case.
 * 3. **A silent empty state.** Most projects have no cross-session traffic at
 *    all, so "empty" is the expected reading and has to be distinguishable from
 *    "something is broken" and from "this view cannot see it".
 *
 * ## Volume is a design constraint, not a caveat
 *
 * The transcript index covers both regular turns and deliveries queued during
 * other work. Report gaps per source, including when nothing can be read.
 *
 * @see mt#4874 — this page
 * @see ../../widgets/messages.ts — payload shape + the coverage accounting
 * @see @minsky/domain/transcripts/peer-message-correlation — the pairing rules
 */
import { List, Network } from "lucide-react";
import { Link, useSearchParams } from "react-router-dom";
import { MessageNetwork } from "./MessageNetwork";
import { EntityRef } from "../components/EntityRef";
import { useMessages } from "../hooks/useMessages";
import { relativeTime } from "../lib/format";
import { useState } from "react";
import { Button } from "../components/ui/button";
import type { MessagesCoverage } from "../hooks/useMessages";
import type {
  PeerCorrelation,
  PeerMessageFeedEntry,
} from "@minsky/domain/transcripts/peer-message-correlation";

// ---------------------------------------------------------------------------
// Coverage — SC10: the limits are on the PAGE, not only in the spec.
// ---------------------------------------------------------------------------

/**
 * What this view cannot see, stated where it is read.
 *
 * Rendered in every state including the empty one — an operator looking at an
 * empty feed is exactly the person who needs to know whether "no messages"
 * means no traffic or no coverage.
 */
export function CoverageNotice({
  coverage,
  history,
}: {
  coverage: MessagesCoverage;
  history?: boolean;
}) {
  const { queuedRecords, queuedMissing = 0, duplicateReceipts = 0 } = coverage;
  return (
    <section
      className="mb-4 rounded-md border border-border bg-card p-3"
      data-testid="messages-coverage"
    >
      <p className="text-xs text-muted-foreground">
        <span className="font-medium text-foreground">
          {history ? "Claude feed coverage." : "Local transcripts only."}
        </span>{" "}
        Sender labels are unverified.{" "}
        {queuedRecords === undefined ? (
          <span className="text-warn-amber">Queued coverage unavailable.</span>
        ) : (
          <span>
            {queuedRecords} queued {queuedRecords === 1 ? "record" : "records"} found.
          </span>
        )}{" "}
        {duplicateReceipts > 0 && (
          <span>
            {duplicateReceipts} repeat {duplicateReceipts === 1 ? "record" : "records"} counted
            once.
          </span>
        )}
      </p>
      <ul className="text-xs text-muted-foreground space-y-1 list-disc pl-4 empty:hidden mt-1">
        {queuedMissing > 0 && queuedRecords !== undefined && (
          <li className="text-warn-amber">
            {queuedMissing} of {queuedRecords} queued records{" "}
            {queuedMissing === 1 ? "lacks" : "lack"} a readable sender or transcript line.
          </li>
        )}
        {coverage.envelopesMissing > 0 ? (
          <li data-testid="messages-envelope-gap">
            <span className="text-warn-amber">
              {coverage.envelopesMissing} of {coverage.peerTurns} known deliveries
            </span>{" "}
            on regular turns {coverage.envelopesMissing === 1 ? "lacks" : "lack"} a readable sender
            or transcript line. Queued records are counted separately.
          </li>
        ) : null}
        {coverage.senderTurnsWithoutSend > 0 ? (
          <li data-testid="messages-index-drift">
            <span className="text-warn-amber">
              {coverage.senderTurnsWithoutSend} of {coverage.senderTurnsNamed} turns
            </span>{" "}
            listed as sends have no send in the transcript. The index can also omit sends, so the
            real sent count may be higher than shown (mt#4892).
          </li>
        ) : null}
        {coverage.senderScanTruncated ? (
          <li data-testid="messages-scan-truncated">
            <span className="text-warn-amber">Older sends may be missing.</span> This view reads the
            newest {coverage.senderScanLimit} sends before filtering by project.
          </li>
        ) : null}
      </ul>
      <details className="mt-1 text-xs text-muted-foreground">
        <summary className="w-fit cursor-pointer py-1">How messages are counted</summary>
        <p>
          Incoming messages require an indexed peer turn
          {queuedRecords === undefined ? "." : " or queued peer record."} Messages outside these
          transcripts and recent activity awaiting import may be missing.
        </p>
        <p className="mt-1">
          Copies with a shared record or message ID count once per sender and receiving chat unless
          their text conflicts. Without those IDs, repeated text can represent separate deliveries.
          A send can have no matching receipt, including when it was held or refused.
        </p>
      </details>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Feed rows
// ---------------------------------------------------------------------------

// Match Cockpit’s 50-row lists. The feed and pair counts still use all records.
const FEED_BATCH = 50;

function MessageRows({ entries }: { entries: PeerMessageFeedEntry[] }) {
  const [limit, setLimit] = useState<number | null>(FEED_BATCH);
  const shown = Math.min(limit ?? entries.length, entries.length);
  const next = Math.min(FEED_BATCH, entries.length - shown);
  return (
    <>
      {entries.length > FEED_BATCH && (
        <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
          <span aria-live="polite">
            {shown} of {entries.length} rows · newest first
          </span>
          <Button variant="link" size="sm" onClick={() => setLimit(next ? null : FEED_BATCH)}>
            {next ? "Show all" : `Show latest ${FEED_BATCH}`}
          </Button>
        </div>
      )}
      <ul className="rounded-md border border-border px-3" data-testid="messages-feed">
        {entries.slice(0, shown).map((entry) => (
          <MessageRow key={entry.key} entry={entry} />
        ))}
      </ul>
      {next > 0 && (
        <Button variant="ghost" className="mt-1 w-full" onClick={() => setLimit(shown + next)}>
          Show {next} older {next === 1 ? "row" : "rows"}
        </Button>
      )}
    </>
  );
}

function DirectionBadge({ direction }: { direction: PeerMessageFeedEntry["direction"] }) {
  const sent = direction === "sent";
  return (
    <span
      className={`rounded px-1.5 py-px text-[10px] font-medium uppercase tracking-wide ${
        sent ? "bg-muted text-muted-foreground" : "bg-primary/15 text-primary"
      }`}
      data-testid={`messages-direction-${direction}`}
    >
      {sent ? "Sent" : "Received"}
    </span>
  );
}

/** The address format is independent of whether a matching send was found. */
function PeerKindBadge({ fromKind }: { fromKind: NonNullable<PeerMessageFeedEntry["fromKind"]> }) {
  const kind = {
    session: {
      label: "Chat peer",
      title: "Reported Desktop or socket address for another chat",
      tone: "bg-primary/10 text-primary",
    },
    agent: {
      label: "Agent",
      title: "Reported worker name within a conversation",
      tone: "bg-muted text-foreground",
    },
    unknown: {
      label: "Sender type unknown",
      title: "Unrecognized sender address",
      tone: "bg-warn-amber/15 text-warn-amber",
    },
  }[fromKind];
  return (
    <span
      className={`rounded px-1.5 py-px text-[10px] font-medium uppercase tracking-wide ${kind.tone}`}
      data-testid={`messages-peer-kind-${fromKind}`}
      title={kind.title}
    >
      {kind.label}
    </span>
  );
}

/** Paired counts in the wire format include each end of a match. */
function MatchedReceipts({ entries }: { entries: PeerMessageFeedEntry[] }) {
  const count = entries.filter(
    (e) => e.direction === "received" && e.correlation.state === "paired"
  ).length;
  return (
    <span>
      {count} matched {count === 1 ? "receipt" : "receipts"}
    </span>
  );
}

/** How the counterpart resolved — including, deliberately, when it did not. */
function CorrelationBadge({
  correlation,
  direction,
}: {
  correlation: PeerCorrelation;
  direction: PeerMessageFeedEntry["direction"];
}) {
  if (correlation.state === "paired") {
    return (
      <span className="text-[10px] text-muted-foreground" data-testid="messages-correlation-paired">
        {direction === "sent" ? "delivery recorded" : "matched to a send"}
      </span>
    );
  }
  if (correlation.state === "ambiguous") {
    return (
      <span className="text-[10px] text-warn-amber" data-testid="messages-correlation-ambiguous">
        ambiguous — {correlation.candidateCount} identical candidates, not resolved
      </span>
    );
  }
  return (
    <span
      className="text-[10px] text-muted-foreground"
      data-testid="messages-correlation-unmatched"
    >
      {/* Never "undelivered" or "lost" — see the module docblock. */}
      {direction === "sent" ? "no delivery record found" : "no matching send found"}
    </span>
  );
}

export function MessageRow({ entry }: { entry: PeerMessageFeedEntry }) {
  return (
    <li
      className="border-b border-border/50 last:border-0 py-2 [overflow-wrap:anywhere]"
      data-testid={`messages-row-${entry.key}`}
    >
      <div className="flex flex-wrap items-center gap-2 mb-1">
        <DirectionBadge direction={entry.direction} />
        {entry.fromKind ? <PeerKindBadge fromKind={entry.fromKind} /> : null}
        <span className="text-xs text-muted-foreground" title={entry.at ?? undefined}>
          {entry.at === null ? "no timestamp" : relativeTime(entry.at)}
        </span>
        <CorrelationBadge correlation={entry.correlation} direction={entry.direction} />
      </div>

      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs mb-1">
        <span className="text-muted-foreground">{entry.direction === "sent" ? "from" : "in"}</span>
        <EntityRef type="conversation" id={entry.agentSessionId} />
        {entry.direction === "sent" && entry.recipient !== null ? (
          <>
            <span className="text-muted-foreground">to</span>
            <span className="font-mono text-foreground" data-testid="messages-recipient">
              {entry.recipient}
            </span>
          </>
        ) : null}
        {entry.origin?.name ? (
          <>
            <span className="text-muted-foreground">from</span>
            <span className="font-mono text-foreground" data-testid="messages-sender-name">
              {entry.origin.name}
            </span>
          </>
        ) : null}
        {/* SC7 — both ends of a pair are linkable, not just the row's own end.
            Present only on an exclusively-paired entry: an ambiguous one has
            several candidate counterparts, and linking one of them would be
            the guess SC5 forbids, relocated into the UI. */}
        {entry.counterpartSessionId !== null ? (
          <span
            className="flex flex-wrap items-center gap-x-2"
            data-testid="messages-counterpart-conversation"
          >
            <span className="text-muted-foreground">
              {entry.direction === "sent" ? "delivered into" : "sent from"}
            </span>
            <EntityRef type="conversation" id={entry.counterpartSessionId} />
          </span>
        ) : null}
      </div>

      {entry.body === null ? (
        <p className="text-xs italic text-muted-foreground" data-testid="messages-body-unreadable">
          message text not readable on this record
        </p>
      ) : (
        <p className="text-xs text-foreground whitespace-pre-wrap break-words line-clamp-4">
          {entry.body}
        </p>
      )}

      {/* Receiver-side facts, recorded and displayed — but NOT join keys: the
          sender carries neither, which is why correlation is on text. */}
      {entry.origin !== null ? (
        <div
          className="mt-1 flex flex-wrap gap-x-3 text-[10px] font-mono text-muted-foreground"
          data-testid="messages-origin-facts"
        >
          <span>from: {entry.origin.from}</span>
          {entry.origin.peerPid !== null ? <span>pid: {entry.origin.peerPid}</span> : null}
          {entry.origin.msgId !== null ? <span>msg_id: {entry.origin.msgId}</span> : null}
          {entry.origin.senderTaskId !== null ? (
            <span>task: {entry.origin.senderTaskId}</span>
          ) : null}
          {entry.origin.hopChain !== null ? (
            <span>hops: {entry.origin.hopChain.join(" → ")}</span>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

function MessageViews({ network }: { network: boolean }) {
  const [params] = useSearchParams();
  function view(showNetwork: boolean) {
    const next = new URLSearchParams(params);
    if (showNetwork) next.set("view", "network");
    else next.delete("view");
    return { search: next.toString() };
  }
  const item =
    "inline-flex items-center gap-1.5 rounded px-3 py-1.5 text-xs font-medium text-muted-foreground hover:text-foreground aria-[current=page]:bg-muted aria-[current=page]:text-foreground";
  return (
    <nav
      aria-label="Messages views"
      className="inline-flex gap-1 rounded-md border border-border p-0.5"
    >
      <Link to={view(false)} aria-current={!network ? "page" : undefined} className={item}>
        <List aria-hidden className="size-3.5" />
        Feed
      </Link>
      <Link to={view(true)} aria-current={network ? "page" : undefined} className={item}>
        <Network aria-hidden className="size-3.5" />
        Network
      </Link>
    </nav>
  );
}

export function MessagesPage() {
  const [params] = useSearchParams();
  const network = params.get("view") === "network";
  const { data, isLoading, isError, error } = useMessages(network);
  const hasStored =
    network && data?.network && Object.values(data.network.coverage).some((c) => c.messages > 0);

  return (
    <div
      className={`p-4 w-full ${network ? "max-w-7xl" : "max-w-5xl"} mx-auto`}
      data-testid="messages-page"
    >
      <header className="mb-4 flex flex-wrap gap-2 justify-between items-center">
        <div>
          <h1 className="text-h1 font-semibold text-foreground m-0">Messages</h1>
          <p className="text-xs text-muted-foreground mt-1">
            {network
              ? "Choose a conversation to trace its contacts and inspect the receipts."
              : "Sends and receipts in project transcripts. Open Network to see who exchanged messages."}
          </p>
        </div>
        <MessageViews network={network} />
      </header>

      {isLoading ? (
        <p className="text-sm text-muted-foreground" data-testid="messages-loading">
          Loading…
        </p>
      ) : null}

      {/* A live query failure must never look like an empty feed — this corner
          of the cockpit rendered healthy zeros for five weeks while every query
          under it threw (mt#2076 / mt#2757). */}
      {isError ? (
        <div
          className="rounded-md border border-warn-red/40 bg-warn-red/10 p-3 text-sm text-foreground"
          role="alert"
          data-testid="messages-error"
        >
          <div className="font-semibold text-warn-red mb-1">Data unavailable</div>
          <div>{error instanceof Error ? error.message : "Failed to load messages."}</div>
        </div>
      ) : null}

      {network && data && (data.status === "ok" || hasStored) ? (
        <MessageNetwork
          entries={data.status === "ok" ? data.feed.entries : []}
          history={data.network}
          limited={data.coverage.senderScanTruncated}
        />
      ) : null}

      {data !== undefined ? (
        <CoverageNotice coverage={data.coverage} history={!!hasStored} />
      ) : null}

      {data?.status === "no-data" && !hasStored ? (
        <div className="rounded-md border border-border bg-card p-4" data-testid="messages-empty">
          <div className="text-sm font-medium text-foreground mb-1">
            {data.coverage.envelopesMissing ||
            data.coverage.queuedMissing ||
            data.coverage.queuedRecords === undefined
              ? "No readable messages in this project"
              : "No cross-session messages in this project"}
          </div>
          <p className="text-xs text-muted-foreground">
            This feed includes recorded sends and readable receipts from the project’s
            conversations.
          </p>
        </div>
      ) : null}

      {!network && data?.status === "ok" ? (
        <>
          <div
            className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground mb-2"
            data-testid="messages-counts"
          >
            <span>{data.feed.counts.sent} sent</span>
            <span>{data.feed.counts.received} delivered</span>
            <MatchedReceipts entries={data.feed.entries} />
            {data.feed.counts.ambiguous > 0 ? (
              <span className="text-warn-amber">{data.feed.counts.ambiguous} ambiguous</span>
            ) : null}
            {data.feed.counts.sentUnmatched > 0 && (
              <span>
                {data.feed.counts.sentUnmatched}{" "}
                {data.feed.counts.sentUnmatched === 1 ? "send" : "sends"} with no delivery record
              </span>
            )}
          </div>

          <MessageRows entries={data.feed.entries} />
        </>
      ) : null}
    </div>
  );
}
