import { useMemo, useState } from "react";
import { ArrowLeft, ArrowRight, Search, X } from "lucide-react";
import { EntityRef } from "../components/EntityRef";
import { MessageMap, conversationColor } from "../components/MessageMap";
import {
  buildMessageNetwork,
  type ConversationTraffic,
  type MessageNetwork as Network,
} from "../lib/message-network";
import type { PeerMessageFeedEntry } from "@minsky/domain/transcripts/peer-message-correlation";

const CONTROL =
  "rounded border border-border bg-background text-xs text-foreground focus-visible:ring-2 focus-visible:ring-ring";
const BATCH_SIZE = 10;
const COLUMNS =
  "grid grid-cols-[minmax(0,1fr)_2.25rem_3.5rem] items-center gap-1 px-3 py-2 text-xs";
const COLUMN_HEAD = "border-b border-border text-muted-foreground";
const CLICKABLE =
  "hover:bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";
const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;

function TrafficHeading({ label }: { label: string }) {
  return (
    <div className={`${COLUMNS} ${COLUMN_HEAD}`}>
      <span>{label}</span>
      <span className="text-right">Sent</span>
      <span className="text-right">Received</span>
    </div>
  );
}

function Directory({
  nodes,
  onSelect,
}: {
  nodes: ConversationTraffic[];
  onSelect: (id: string) => void;
}) {
  const [query, setQuery] = useState("");
  const needle = query.trim().toLowerCase();
  const results = nodes.filter(
    ({ name, id }) => name.toLowerCase().includes(needle) || id.toLowerCase().includes(needle)
  );
  return (
    <>
      <label className="relative block m-3 mb-0">
        <Search aria-hidden className="absolute top-2 left-2 size-4 text-muted-foreground" />
        <input
          className={`${CONTROL} w-full py-2 pl-8 pr-2`}
          type="search"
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
            title={`${node.name} · ${node.id}`}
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

function Inspector({
  network,
  selected,
  contact,
  clear,
  onContact,
}: Inspection & {
  clear: () => void;
  onContact: (id?: string) => void;
}) {
  const sent = new Map<string, number>();
  const received = new Map<string, number>();
  for (const link of network.links) {
    if (link.from === selected.id) sent.set(link.to, link.count);
    if (link.to === selected.id) received.set(link.from, link.count);
  }
  const contacts = network.nodes
    .filter((node) => sent.has(node.id) || received.has(node.id))
    .map(({ id, name }) => ({ id, name, out: sent.get(id) ?? 0, incoming: received.get(id) ?? 0 }))
    .sort((a, b) => b.out + b.incoming - a.out - a.incoming);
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
        <h2 className="font-semibold text-sm mt-2 break-words">{selected.name}</h2>
        <p className="mt-0.5 text-muted-foreground text-xs tabular-nums" aria-live="polite">
          {selected.sent} sent · {selected.received} received ·{" "}
          {plural(selected.contacts, "contact")}
        </p>
        <div className="mt-1 text-xs break-all">
          <EntityRef type="conversation" id={selected.id}>
            Open conversation
          </EntityRef>
        </div>
      </div>
      <TrafficHeading label="Contacts" />
      <div className="min-h-0 overflow-y-auto">
        {contacts.map(({ id, name, out, incoming }) => (
          <button
            key={id}
            type="button"
            aria-label={`Messages with ${name}`}
            className={`${COLUMNS} ${CLICKABLE} w-full text-left aria-pressed:bg-primary/15`}
            aria-pressed={contact?.id === id}
            title={name}
            onClick={() => onContact(contact?.id === id ? undefined : id)}
          >
            <span className="truncate">{name}</span>
            <span className="text-right tabular-nums">{out}</span>
            <span className="text-right tabular-nums">{incoming}</span>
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

function Receipts({
  network,
  selected,
  contact,
  clearContact,
}: Inspection & { clearContact: () => void }) {
  const [limit, setLimit] = useState(BATCH_SIZE);
  const names = new Map(network.nodes.map((node) => [node.id, node.name]));
  const matches = network.receipts.filter((row) => {
    const includes = (id: string) => row.agentSessionId === id || row.counterpartSessionId === id;
    return includes(selected.id) && (!contact || includes(contact.id));
  });

  return (
    <section className="mt-4 scroll-mt-4 rounded-md border border-border p-3" id="network-receipts">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <h2 className="text-sm font-semibold break-words">
          {plural(matches.length, "receipt")} · {selected.name}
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
              <EntityRef type="conversation" id={row.counterpartSessionId}>
                {names.get(row.counterpartSessionId)}
              </EntityRef>
              <ArrowRight aria-label="sent to" className="size-3 text-muted-foreground" />
              <EntityRef type="conversation" id={row.agentSessionId}>
                {names.get(row.agentSessionId)}
              </EntityRef>
            </div>
            <p className="mt-2 whitespace-pre-wrap break-words">
              {row.body ?? "Message text unavailable"}
            </p>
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

export function MessageNetwork({
  entries,
  limited,
}: {
  entries: PeerMessageFeedEntry[];
  limited: boolean;
}) {
  const [day, setDay] = useState("");
  const [selection, setSelection] = useState<string>();
  const [peer, setPeer] = useState<string>();
  const network = useMemo(() => buildMessageNetwork(entries, day), [entries, day]);
  const { nodes, receipts, days, excluded } = network;
  const selected = nodes.find((node) => node.id === selection);
  const contact = nodes.find(
    (node) =>
      node.id === peer &&
      network.links.some(
        (link) =>
          (link.from === selection && link.to === peer) ||
          (link.from === peer && link.to === selection)
      )
  );
  function inspect(id?: string) {
    setSelection(id);
    setPeer(undefined);
  }
  const last = days[0];
  const first = days[days.length - 1];

  return (
    <section aria-label="Network">
      <div className="flex items-center gap-2 justify-between flex-wrap mb-3">
        <p className="text-sm tabular-nums" data-testid="network-totals" aria-live="polite">
          <strong>{plural(receipts.length, "matched message")}</strong>
          <span className="text-muted-foreground">
            {" · "}
            {plural(nodes.length, "conversation")} · {plural(network.pairs, "pair")} ·{" "}
            {network.mutual} two-way
          </span>
        </p>
        <select
          aria-label="Receipt date (UTC)"
          className={`${CONTROL} px-2 py-1.5`}
          value={day}
          onChange={(e) => {
            setDay(e.target.value);
            inspect();
          }}
        >
          <option value="">All receipt dates (UTC)</option>
          {day && !days.includes(day) && <option value={day}>{day} UTC</option>}
          {days.map((d) => (
            <option key={d} value={d}>
              {d} UTC
            </option>
          ))}
        </select>
      </div>
      {receipts.length ? (
        <div className="grid min-w-0 rounded-md border border-border bg-card xl:grid-cols-[minmax(0,1fr)_19rem] lg:grid-cols-[minmax(0,1fr)_16rem]">
          <MessageMap
            network={network}
            selected={selected?.id}
            contact={contact?.id}
            onSelect={(id) => inspect(id === selected?.id ? undefined : id)}
          />
          <aside
            className="flex min-w-0 flex-col max-h-80 border-t border-border lg:border-t-0 lg:border-l lg:h-0 lg:min-h-full lg:max-h-none"
            data-testid="network-detail"
          >
            {selected ? (
              <Inspector
                network={network}
                selected={selected}
                contact={contact}
                onContact={setPeer}
                clear={() => inspect()}
              />
            ) : (
              <Directory nodes={nodes} onSelect={inspect} />
            )}
          </aside>
        </div>
      ) : (
        <div className="rounded-md bg-card border border-border p-4 text-sm">
          <h2 className="font-semibold">No matched conversations</h2>
          <p className="mt-1 text-muted-foreground">
            The feed has records, but no distinct conversations can be paired{" "}
            {day ? "for this date" : "in this sample"}. Check the feed for individual records.
          </p>
        </div>
      )}
      <div
        className="text-xs leading-relaxed text-muted-foreground mt-3 mb-4"
        data-testid="network-coverage"
      >
        <p>
          <strong className="text-foreground">
            Matched receipts
            {first ? ` · ${day || (first === last ? first : first + " to " + last)} UTC` : ""}.
          </strong>{" "}
          Each arrow counts receipts paired by text and time with a SendMessage call. Native Codex
          and Antigravity routes are outside this feed. Names are recorded labels. Two-way traffic
          alone cannot prove a reply.
          {limited && <span className="text-warn-amber"> Older sends are outside this scan.</span>}
        </p>
        <p>
          Outside the map across all dates · {excluded.unmatched} unmatched rows ·{" "}
          {excluded.ambiguous} ambiguous · {excluded.incomplete} incomplete or same-conversation
          rows. Missing records do not establish failure.
        </p>
      </div>
      {selected && (
        <Receipts
          key={JSON.stringify([selected.id, contact?.id, day])}
          network={network}
          selected={selected}
          contact={contact}
          clearContact={() => setPeer(undefined)}
        />
      )}
    </section>
  );
}
