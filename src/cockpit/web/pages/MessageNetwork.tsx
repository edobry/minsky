import { useCallback, useMemo, useRef, useState } from "react";
import { MessageMap } from "../components/MessageMap";
import {
  Directory,
  Inspector,
  Receipts,
  type PanelFocus,
} from "../components/MessageNetworkDetails";
import { SourcePicker, HistoryCoverage } from "../components/MessageNetworkHistory";
import {
  buildMessageNetwork,
  formatTrafficCount,
  type MessageSourceFilter,
} from "../lib/message-network";
import type { PeerMessageFeedEntry } from "@minsky/domain/transcripts/peer-message-correlation";
import type { PeerNetworkSnapshot } from "@minsky/domain/transcripts/peer-network-projection";

const CONTROL =
  "rounded border border-border bg-background text-xs text-foreground focus-visible:ring-2 focus-visible:ring-ring";

export function MessageNetwork({
  entries,
  limited,
  history,
}: {
  entries: PeerMessageFeedEntry[];
  limited: boolean;
  history?: PeerNetworkSnapshot;
}) {
  const [filter, setFilter] = useState<MessageSourceFilter>("all");
  const [day, setDay] = useState("");
  const [query, setQuery] = useState("");
  const moveFocus = useRef(false);
  // Only explicit panel navigation moves focus. Preserve the map and date picker's focus.
  const focus = useCallback<PanelFocus>((element) => {
    if (element && moveFocus.current) {
      moveFocus.current = false;
      element.focus();
    }
  }, []);
  const [selection, setSelection] = useState<string>();
  const [peer, setPeer] = useState<string>();
  const network = useMemo(
    () => buildMessageNetwork(entries, day, history, filter),
    [entries, day, history, filter]
  );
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
  function inspect(id?: string, focusPanel = false) {
    moveFocus.current = focusPanel;
    setSelection(id);
    setPeer(undefined);
  }
  const hasHistory = history && Object.values(history.coverage).some((c) => c.messages > 0);
  // Receipts are filtered and newest first. The date choices above stay global.
  const dates = receipts.flatMap(({ at }) => (at ? [at.slice(0, 10)] : []));
  const last = dates[0];
  const first = dates[dates.length - 1];

  return (
    <section aria-label="Network">
      <div className="flex items-center gap-2 justify-between flex-wrap mb-3">
        <p className="text-sm tabular-nums" data-testid="network-totals" aria-live="polite">
          <strong>
            {formatTrafficCount(receipts.length, hasHistory ? "receipt" : "matched message")}
          </strong>
          <span className="text-muted-foreground">
            {" · "}
            {formatTrafficCount(nodes.length, "conversation")} ·{" "}
            {formatTrafficCount(network.pairs, "pair")} · {network.mutual} two-way ·{" "}
            {formatTrafficCount(network.links.length, "arrow")}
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
      {history && hasHistory && (
        <div className="mb-3">
          <SourcePicker
            history={history}
            network={network}
            filter={filter}
            onChange={(next) => {
              setFilter(next);
              inspect();
            }}
          />
        </div>
      )}
      {network.uncertainAgents > 0 && (
        <p className="mb-3 text-xs text-warn-amber" role="note">
          The feed marks {formatTrafficCount(network.uncertainAgents, "receipt")} from possible
          Desktop addresses as agent traffic. Those sender labels are uncertain.
        </p>
      )}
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
                focus={focus}
                clear={() => inspect(undefined, true)}
              />
            ) : (
              <Directory
                nodes={nodes}
                query={query}
                setQuery={setQuery}
                focus={focus}
                onSelect={(id) => inspect(id, true)}
              />
            )}
          </aside>
        </div>
      ) : (
        <div className="rounded-md bg-card border border-border p-4 text-sm">
          <h2 className="font-semibold">No matched conversations</h2>
          <p className="mt-1 text-muted-foreground">
            No receipt connects two known conversations in this selection. Try another date or
            source.
          </p>
        </div>
      )}
      <div
        className="text-xs leading-relaxed text-muted-foreground mt-3 mb-4"
        data-testid="network-coverage"
      >
        <p>
          <strong className="text-foreground">
            {hasHistory ? "Observed receipts" : "Matched receipts"}
            {first ? ` · ${first === last ? first : first + " to " + last} UTC` : ""}.
          </strong>{" "}
          {hasHistory
            ? "Claude pairs use matching sends and receipts. Codex and Antigravity show an imported snapshot. Each Codex item records an arrival. Its original request and earlier retries are unknown. An Antigravity arrow requires a matching step in the receiving chat."
            : "This view covers Claude receipts paired with a SendMessage call by text and time."}{" "}
          Names are recorded labels. A receipt does not establish who wrote a message or whether
          anyone read or answered it.
          {limited && <span className="text-warn-amber"> Older sends are outside this scan.</span>}
        </p>
        <p>
          Claude feed rows outside the map across all dates · {excluded.unmatched} unmatched rows ·{" "}
          {excluded.ambiguous} ambiguous · {excluded.incomplete} incomplete or same-conversation
          rows. Missing records do not establish failure.
        </p>
        {history && hasHistory && <HistoryCoverage history={history} />}
      </div>
      {selected && (
        <Receipts
          key={JSON.stringify([selected.id, contact?.id, day, filter])}
          network={network}
          selected={selected}
          contact={contact}
          clearContact={() => setPeer(undefined)}
        />
      )}
    </section>
  );
}
