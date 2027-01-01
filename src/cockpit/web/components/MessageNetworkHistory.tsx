import { useState } from "react";
import type {
  PeerNetworkSnapshot,
  PeerNetworkReceipt,
} from "@minsky/domain/transcripts/peer-network-projection";
import {
  formatTrafficCount,
  type MessageNetwork,
  type MessageSourceFilter,
} from "../lib/message-network";

const STORED = ["codex-receipt", "antigravity-mailbox", "minsky"] as const;
const LABELS = {
  all: "All sources",
  claude: "Claude pairs",
  "codex-receipt": "Codex",
  "antigravity-mailbox": "Antigravity",
  minsky: "Minsky",
};

interface FilterProps {
  history: PeerNetworkSnapshot;
  network: MessageNetwork;
  filter: MessageSourceFilter;
  onChange: (value: MessageSourceFilter) => void;
}

export function SourcePicker({ history, network, filter, onChange }: FilterProps) {
  const options = ["all", "claude", ...STORED] as const;
  const all = Object.values(network.sources).reduce((a, b) => a + b, 0);
  return (
    <div className="flex flex-wrap gap-1" role="group" aria-label="Message source">
      {options.map((source) => {
        if (
          source !== "all" &&
          source !== "claude" &&
          history.coverage[source].messages === 0 &&
          source !== filter
        )
          return null;
        const count = source === "all" ? all : network.sources[source];
        return (
          <button
            key={source}
            type="button"
            aria-pressed={filter === source}
            className="rounded border border-transparent px-2 py-1.5 text-xs text-muted-foreground hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring aria-pressed:border-border aria-pressed:bg-muted aria-pressed:text-foreground"
            onClick={() => onChange(source)}
          >
            {LABELS[source]}{" "}
            <span className="ml-1 tabular-nums">{count.toLocaleString("en-US")}</span>
          </button>
        );
      })}
    </div>
  );
}

// Scan the unfiltered receipts. The feed can extend beyond a historical source,
// and a selected day must not be mistaken for the extent of that import.
function receiptSpan(history: PeerNetworkSnapshot, source: PeerNetworkReceipt["source"]) {
  let first = "";
  let last = "";
  const days = new Set<string>();
  for (const row of history.receipts) {
    if (row.source !== source || !row.at) continue;
    const day = row.at.slice(0, 10);
    days.add(day);
    if (!first || day < first) first = day;
    if (day > last) last = day;
  }
  if (!first) return null;
  if (first === last) return ` · ${first} UTC`;
  // A range alone would suggest receipts on every day between its ends.
  return ` · ${first} to ${last} UTC · ${formatTrafficCount(days.size, "day")} with receipts`;
}

const REQUEST_PAGE = 20;
const OUTCOMES = {
  accepted: "Accepted only",
  started: "Started",
  "timed-out": "Timed out",
  received: "Received",
  failed: "Failed",
  unknown: "Unknown outcome",
};

function RequestAttempts({ requests }: Pick<PeerNetworkSnapshot, "requests">) {
  const [visible, setVisible] = useState(REQUEST_PAGE);
  const [query, setQuery] = useState("");
  if (!requests?.length) return null;
  const term = query.trim().toLowerCase();
  const matches = term
    ? requests.filter(
        (r) =>
          r.requestId.toLowerCase().includes(term) ||
          r.attempts.some((a) => a.id.toLowerCase().includes(term))
      )
    : requests;
  return (
    <details className="mt-2">
      <summary className="w-fit cursor-pointer text-foreground">
        Delivery attempts by request
      </summary>
      <section aria-label="Recorded requests" className="mt-2 space-y-2">
        <p>All dates and sources. Only confirmed arrivals can draw arrows.</p>
        <input
          type="search"
          aria-label="Find a request or attempt ID"
          placeholder="Find a request or attempt ID"
          className="w-full max-w-sm rounded-md border bg-background px-2 py-1 text-foreground"
          value={query}
          onChange={(event) => {
            setQuery(event.currentTarget.value);
            setVisible(REQUEST_PAGE);
          }}
        />
        {!matches.length && <p>No matching requests.</p>}
        {matches.slice(0, visible).map((r) => (
          <article
            key={JSON.stringify([r.projectId, r.requestId])}
            className="break-all border-t pt-2"
          >
            <p className="text-foreground">
              {LABELS[r.source]} · Request ID · {r.requestId}
            </p>
            <p>Project · {r.projectId}</p>
            <p>
              Intended recipient · {r.intended.app} · {r.intended.id}
            </p>
            {!r.attempts.length && <p>No recorded attempts.</p>}
            <ul className="mt-1 space-y-2 border-l pl-3">
              {r.attempts.map((a) => (
                <li key={a.id}>
                  <p className="text-foreground">
                    {OUTCOMES[a.outcome]} · {a.id}
                  </p>
                  <p>
                    Target · {a.targetApp} · {a.targetId}
                  </p>
                  {a.attemptedAt && <p>Started · {a.attemptedAt}</p>}
                  {a.acceptedAt && <p>Accepted · {a.acceptedAt}</p>}
                  {a.receivedAt && <p>Received · {a.receivedAt}</p>}
                  {a.receiptId && <p>Receipt ID · {a.receiptId}</p>}
                </li>
              ))}
            </ul>
          </article>
        ))}
        {visible < matches.length && (
          <button
            type="button"
            className="text-foreground underline"
            onClick={() => setVisible((n) => n + REQUEST_PAGE)}
          >
            Show more requests
          </button>
        )}
      </section>
    </details>
  );
}

export function HistoryCoverage({ history }: { history: PeerNetworkSnapshot }) {
  const { endpoints } = history;
  const linked = endpoints.filter((endpoint) => endpoint.available).length;
  return (
    <div className="mt-2 space-y-1">
      {history.truncated && (
        <p role="note" className="text-warn-amber">
          Partial history. Older records are outside this view.
        </p>
      )}
      <p>Stored observations across all dates</p>
      {endpoints.length > 0 && (
        <p className="tabular-nums">
          {`Linked transcripts · ${linked.toLocaleString("en-US")} of ${formatTrafficCount(endpoints.length, "conversation")}`}
        </p>
      )}
      {STORED.map((source) => {
        const { messages, attempts, outcomes, withoutAttempt, missingEndpoint, self, undated } =
          history.coverage[source];
        if (!messages) return null;
        const notes = [
          [withoutAttempt, "without an attempt"],
          [outcomes.accepted, "accepted only"],
          [outcomes.started, "started"],
          [outcomes["timed-out"], "timed out"],
          [outcomes.failed, "failed"],
          [outcomes.unknown, "unknown outcome"],
          [missingEndpoint, "missing an endpoint"],
          [self, "same conversation"],
          [undated, undated === 1 ? "undated receipt" : "undated receipts"],
        ] as const;
        return (
          <p key={source} className="tabular-nums">
            <span className="text-foreground">{LABELS[source]}</span>
            {" · "}
            {formatTrafficCount(
              messages,
              source === "codex-receipt" ? "receiver record" : "message"
            )}
            {source !== "codex-receipt" && (
              <>
                {" · "}
                {formatTrafficCount(attempts, "recorded attempt")}
                {" · "}
                {outcomes.received.toLocaleString("en-US")} received
              </>
            )}
            {notes.map(([n, label]) =>
              n > 0 ? (
                <span key={label}>
                  {" "}
                  · {n} {label}
                </span>
              ) : null
            )}
            {receiptSpan(history, source)}
          </p>
        );
      })}
      <RequestAttempts requests={history.requests} />
    </div>
  );
}

export function ReceiptEvidence({ row }: { row: PeerNetworkReceipt }) {
  return (
    <details className="mt-2 text-muted-foreground">
      <summary className="w-fit cursor-pointer hover:text-foreground">
        {LABELS[row.source]} · Delivery evidence
      </summary>
      <div className="mt-1 space-y-1 break-all font-mono text-[11px]">
        {row.requestId ? <p>Request · {row.requestId}</p> : <p>Original request ID unknown</p>}
        {row.intended && (
          <p>
            Addressed to · {row.intended.app} · {row.intended.id}
          </p>
        )}
        {row.attemptId !== row.receiptId && <p>Attempt · {row.attemptId}</p>}
        {row.receiptId && <p>Receipt · {row.receiptId}</p>}
      </div>
    </details>
  );
}
