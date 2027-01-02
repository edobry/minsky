import { useState } from "react";
import { ArrowLeft, ArrowRight, Search, X } from "lucide-react";
import { EntityRef } from "./EntityRef";
import { conversationColor } from "./MessageMap";
import { ReceiptEvidence } from "./MessageNetworkHistory";
import {
  contactsFor,
  formatTrafficCount,
  reportedSender,
  type ConversationTraffic,
  type MessageNetwork as Network,
} from "../lib/message-network";

const CONTROL =
  "rounded border border-border bg-background text-xs text-foreground focus-visible:ring-2 focus-visible:ring-ring";
const BATCH_SIZE = 10;
const SENDER_LABELS = {
  session: "Session peer",
  agent: "In-session agent",
  uncertainAgent: "Agent (uncertain)",
  unknown: "Unknown kind",
  "native-envelope": "Codex envelope",
  "sender-call": "Mailbox sender",
  recorded: "Recorded sender",
};
export type PanelFocus = (element: HTMLInputElement | HTMLHeadingElement | null) => void;
const COLUMNS =
  "grid grid-cols-[minmax(0,1fr)_2.25rem_3.5rem] items-center gap-1 px-3 py-2 text-xs";
const COLUMN_HEAD = "border-b border-border text-muted-foreground";
const CLICKABLE =
  "hover:bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";

function TrafficHeading({ label }: { label: string }) {
  return (
    <div className={`${COLUMNS} ${COLUMN_HEAD}`}>
      <span>{label}</span>
      <span className="text-right">Sent</span>
      <span className="text-right">Received</span>
    </div>
  );
}

interface DirectoryProps {
  nodes: ConversationTraffic[];
  query: string;
  setQuery: (value: string) => void;
  focus: PanelFocus;
  onSelect: (id: string) => void;
}

export function Directory({ nodes, query, setQuery, onSelect, focus }: DirectoryProps) {
  const needle = query.trim().toLowerCase();
  const results = nodes.filter(
    ({ name, id, endpoint }) =>
      name.toLowerCase().includes(needle) ||
      (endpoint?.id ?? id).toLowerCase().includes(needle) ||
      endpoint?.app.includes(needle)
  );
  return (
    <>
      <label className="relative block m-3 mb-0">
        <Search aria-hidden className="absolute top-2 left-2 size-4 text-muted-foreground" />
        <input
          className={`${CONTROL} w-full py-2 pl-8 pr-2`}
          type="search"
          ref={focus}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          aria-label="Find a conversation"
          placeholder="Find a conversation"
        />
      </label>
      <TrafficHeading label="Conversations" />
      <div className="min-h-0 overflow-y-auto">
        {results.length === 0 && (
          <p className="p-3 text-xs text-muted-foreground" role="status">
            No matching name or ID.
          </p>
        )}
        {results.map((node) => (
          <button
            type="button"
            key={node.id}
            onClick={() => onSelect(node.id)}
            className={`${COLUMNS} ${CLICKABLE} w-full text-left`}
            aria-label={`Inspect ${node.name}`}
            title={`${node.name} · ${node.endpoint?.id ?? node.id}`}
          >
            <span className="flex items-center gap-2">
              <span
                className="size-2 shrink-0 rounded-full"
                style={{ backgroundColor: conversationColor(node) }}
              />
              <span className="truncate">{node.name}</span>
            </span>
            <span className="text-right tabular-nums">{node.sent}</span>
            <span className="text-right tabular-nums">{node.received}</span>
          </button>
        ))}
      </div>
    </>
  );
}

interface Inspection {
  network: Network;
  selected: ConversationTraffic;
  contact?: ConversationTraffic;
}

interface InspectorProps extends Inspection {
  focus: PanelFocus;
  clear: () => void;
  onContact: (id?: string) => void;
}

export function Inspector({ network, selected, contact, clear, onContact, focus }: InspectorProps) {
  const contacts = contactsFor(network, selected.id);
  return (
    <>
      <div className="px-3 pt-3">
        <button
          type="button"
          onClick={clear}
          className="inline-flex items-center gap-1 text-xs text-primary hover:underline"
        >
          <ArrowLeft aria-hidden className="size-3" />
          All conversations
        </button>
        <h2
          ref={focus}
          tabIndex={-1}
          className="font-semibold text-sm mt-2 break-words focus-visible:ring-2 focus-visible:ring-ring"
        >
          {selected.name}
        </h2>
        <p className="mt-0.5 text-muted-foreground text-xs tabular-nums" aria-live="polite">
          {selected.sent} sent · {selected.received} received ·{" "}
          {formatTrafficCount(selected.contacts, "contact")}
        </p>
        <div className="mt-1 text-xs break-all">
          {selected.endpoint && (
            <div className="font-mono text-muted-foreground mb-1 select-all">
              {selected.endpoint.app} · {selected.endpoint.id}
            </div>
          )}
          {!selected.endpoint || selected.endpoint.available ? (
            <EntityRef type="conversation" id={selected.endpoint?.id ?? selected.id}>
              Open conversation
            </EntityRef>
          ) : (
            <span className="text-muted-foreground">No linked transcript</span>
          )}
        </div>
      </div>
      <TrafficHeading label="Contacts" />
      <div className="min-h-0 overflow-y-auto">
        {contacts.map(({ id, name, out, incoming, byKind }) => (
          <button
            key={id}
            type="button"
            aria-label={`Messages with ${name}`}
            aria-description={byKind
              .map(
                ({ kind, sent, received }) =>
                  `${SENDER_LABELS[kind]} ${sent} sent, ${received} received.`
              )
              .join(" ")}
            className={`${COLUMNS} ${CLICKABLE} w-full text-left aria-pressed:bg-primary/15`}
            aria-pressed={contact?.id === id}
            title={name}
            onClick={() => onContact(contact?.id === id ? undefined : id)}
          >
            <span className="truncate">{name}</span>
            <span className="text-right tabular-nums">{out}</span>
            <span className="text-right tabular-nums">{incoming}</span>
            {byKind.map(({ kind, sent, received }) => (
              <span
                key={kind}
                className="col-span-full grid grid-cols-subgrid text-muted-foreground text-[11px]"
              >
                <span>{SENDER_LABELS[kind]}</span>
                <span className="text-right tabular-nums">{sent}</span>
                <span className="text-right tabular-nums">{received}</span>
              </span>
            ))}
          </button>
        ))}
      </div>
      <a
        href="#network-receipts"
        className="border-t border-border mt-auto px-3 py-2 text-xs text-primary hover:underline"
      >
        See matching receipts ↓
      </a>
    </>
  );
}

export function Receipts({
  network,
  selected,
  contact,
  clearContact,
}: Inspection & { clearContact: () => void }) {
  const [limit, setLimit] = useState(BATCH_SIZE);
  const byId = new Map(network.nodes.map((node) => [node.id, node]));
  function address(id: string) {
    const node = byId.get(id);
    if (!node) return null;
    if (node.endpoint && !node.endpoint.available) {
      return <span title={node.endpoint.id}>{node.name}</span>;
    }
    return (
      <EntityRef type="conversation" id={node.endpoint?.id ?? id}>
        {node.name}
      </EntityRef>
    );
  }
  const matches = network.receipts.filter((row) => {
    const includes = (id: string) => row.agentSessionId === id || row.counterpartSessionId === id;
    return includes(selected.id) && (!contact || includes(contact.id));
  });

  return (
    <section className="mt-4 scroll-mt-4 rounded-md border border-border p-3" id="network-receipts">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <h2 className="text-sm font-semibold break-words">
          {formatTrafficCount(matches.length, "receipt")} · {selected.name}
        </h2>
        {contact && (
          <button
            type="button"
            onClick={clearContact}
            className={`${CONTROL} inline-flex gap-2 items-center py-1 px-2`}
          >
            {contact.name}
            <X aria-label="Clear contact" className="size-3" />
          </button>
        )}
      </div>
      <ol aria-label="Matching receipts" className="divide-y divide-border text-xs">
        {matches.slice(0, limit).map((row) => (
          <li key={row.key} className="py-3">
            <div className="flex flex-wrap items-center gap-2 break-all">
              <span className="text-muted-foreground">
                {row.at ? row.at.slice(0, 19).replace("T", " ") + " UTC" : "Undated"}
              </span>
              {address(row.counterpartSessionId)}
              <span className="rounded border border-border px-1.5 py-0.5 text-muted-foreground">
                {SENDER_LABELS[reportedSender(row)]}
              </span>
              <ArrowRight aria-label="sent to" className="size-3 text-muted-foreground" />
              {address(row.agentSessionId)}
            </div>
            {"history" in row ? (
              <ReceiptEvidence row={row.history} />
            ) : (
              <p className="mt-2 whitespace-pre-wrap break-words">
                {row.body ?? "Message text unavailable"}
              </p>
            )}
          </li>
        ))}
      </ol>
      {matches.length > limit && (
        <button
          type="button"
          className={`${CONTROL} ${CLICKABLE} p-2`}
          onClick={() => setLimit(limit + BATCH_SIZE)}
        >
          Show more receipts
        </button>
      )}
    </section>
  );
}
