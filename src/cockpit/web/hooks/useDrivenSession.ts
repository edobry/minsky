/**
 * useDrivenSession — SPA hook for the mt#2750 driven-session WebSocket channel
 * (mt#2751, Rung 2B).
 *
 * Parallel to `useLiveTail`/`useConversationLiveTail`
 * (`./useLiveTail.ts`) — same "id in, accumulated state out" shape — but
 * drives a bidirectional `WebSocket` (browser API, NOT the `ws` npm package —
 * that's server-side only) rather than a one-way `EventSource`, because a
 * driven session needs operator INPUT (`sendText`/`stop`), not just observed
 * output.
 *
 * Opens `GET /api/driven-session/:id/ws` (cookie-authed same-origin — see
 * `src/cockpit/driven-session-ws.ts`'s docblock; a same-origin SPA connection
 * just works, no token plumbing needed here). Frames received are raw
 * stream-json `event.payload` objects, folded through the pure
 * `foldDrivenSessionEvent` reducer (`../lib/driven-session-accumulator.ts`) —
 * this hook owns ONLY the WebSocket lifecycle and state wiring; all the
 * event-shape knowledge lives in that reducer so it stays independently
 * unit-testable.
 *
 * No Tauri API use (ADR-023) — the browser `WebSocket` constructor works
 * identically in the cockpit-tray webview and a plain browser tab.
 *
 * @see mt#2751 — this module
 * @see mt#2750 — `src/cockpit/driven-session-ws.ts` (server-side wire protocol)
 * @see ../lib/driven-session-accumulator.ts — the pure event-folding reducer
 * @see ../widgets/ConversationView.tsx — consumes `blocks` via the `drivenBlocks` seam
 * @see ./useLiveTail.ts — the Rung-1 SSE sibling this hook parallels
 */
import { useCallback, useEffect, useRef, useState, useMemo } from "react";
import type { SessionContextSnapshotBlock } from "@minsky/domain/context/types";
import { beforeRunningReply, joinSavedHistory } from "../lib/driven-saved-history";
import {
  allDrivenBlocks,
  createInitialDrivenAccumulatorState,
  foldDrivenSessionEvent,
  withoutKeptNote,
  type DrivenAccumulatorState,
  type DrivenSessionInteractionState,
  type DrivenSessionResultSummary,
} from "../lib/driven-session-accumulator";
import { isTerminalSessionDriverStatus } from "../lib/conversation-outcome";
import { fetchSessionDriverRegistry } from "./useConversationAddress";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/**
 * Transport-level WebSocket lifecycle — distinct from `status` below, which
 * is the session-run status. `"reconnecting"` (mt#3038) is a DISTINCT state
 * from `"connecting"`: the initial connect attempt is `"connecting"`; a
 * retry after a transient close (a session driver-swap redial signal, or a
 * never-opened channel being retried a bounded number of times) is
 * `"reconnecting"` — so the UI can tell "first contact" from "recovering
 * from an interruption" apart.
 */
export type DrivenSessionConnectionState =
  | "connecting"
  | "reconnecting"
  | "open"
  | "closed"
  | "error";

/**
 * Unified session status (mt#2751 success criterion 4, extended by mt#3038
 * R1 delta #9's four-state model): "connecting / live / reconnecting /
 * exited (with result summary) / crashed / unrecoverable". Derived from BOTH
 * the WS transport state and the accumulator's session-lifecycle
 * `runStatus` — a channel that never opens (auth failure, unknown session
 * id) surfaces as `"crashed"` with a readable `errorMessage` (after the
 * bounded retry budget below is exhausted) rather than hanging on
 * `"connecting"` forever; `"unrecoverable"` overrides everything else once
 * the daemon reports it (R1 delta #2 — never resumable, read-only history).
 */
export type DrivenSessionStatus =
  | "connecting"
  | "live"
  | "reconnecting"
  | "exited"
  | "crashed"
  | "unrecoverable";

export interface UseDrivenSessionResult {
  /** Accumulated blocks — feed to `ConversationView`'s `drivenBlocks` prop. */
  blocks: SessionContextSnapshotBlock[];
  /** Unified session status for the status UI (success criterion 4). */
  status: DrivenSessionStatus;
  /** Raw WS transport state — mainly for diagnosing a channel-auth/unknown-session failure. */
  connectionState: DrivenSessionConnectionState;
  /** Composer-facing state (success criterion 3): disable/label the input per this. */
  interactionState: DrivenSessionInteractionState;
  resultSummary: DrivenSessionResultSummary | null;
  errorMessage: string | null;
  harnessSessionId: string | null;
  /** The `--model` value this chat was started with (mt#5990), from the
   * registry snapshot; `null` when none was passed or it is not known yet. */
  askedModel: string | null;
  /** The model the run reports; `null` until it says. */
  reportedModel: string | null;
  /**
   * Which harness drives this session (mt#4935) — `"claude-code"` today.
   * Read from the registry snapshot (`GET /api/driven-session`), NOT the WS
   * event stream: unlike `harnessSessionId`, it is static for the record's
   * whole life and was never something to fold out of a stream-json frame.
   * `null` until the registry read resolves (or for a falsy `localId`).
   */
  harnessKind: string | null;
  /** Credential/identity posture (mt#4935) — `"subscription"` or `"api-key"`.
   * Same registry-read source and lifecycle as `harnessKind`. */
  authMode: string | null;
  /**
   * Send operator input as `{"text": ...}`. When the channel is not yet open —
   * the window between a spawn POST returning and the child's first frame, or
   * a reconnect in flight — the message is BUFFERED and flushed on open rather
   * than dropped (mt#3375). It previously returned silently while the composer
   * had already cleared the textarea, so the message was gone with no signal.
   */
  sendText: (text: string) => void;
  /** Send `{"type": "stop"}` for a graceful stop — a no-op if the channel isn't open. */
  stop: () => void;
}

// ---------------------------------------------------------------------------
// Implementation
// ---------------------------------------------------------------------------

/**
 * Relative URL — the WebSocket constructor resolves a relative `url` against
 * the document's base URL per the WHATWG URL spec (swapping http→ws /
 * https→wss automatically), same as `EventSource`/`fetch` do for the SSE
 * hooks (`./useLiveTail.ts`'s `/api/agents/${id}/live-tail`). No manual
 * protocol/host string-building needed, and it keeps this identical in the
 * cockpit-tray webview and a plain browser tab (ADR-023).
 */
function buildDrivenSessionWsUrl(localId: string): string {
  return `/api/driven-session/${encodeURIComponent(localId)}/ws`;
}

/**
 * The session driver-swap reconnect-signal close code (mt#3038 R1 delta #3 —
 * ../driven-session-ws.ts's `wireDrivenSessionSocket` `onSwap` handler closes
 * with this exact code/reason). The 4000-4999 range is reserved for
 * application-defined codes per RFC 6455 §7.4.2.
 */
const DRIVER_SWAP_RECONNECT_CLOSE_CODE = 4001;

/** Bounded retry budget for a channel that never opened at all (auth
 * failure, unknown id, or the daemon racing a resume-lock 503 — see
 * ../driven-session-ws.ts's `resolveDrivenSessionForUpgrade`). A swap-signal
 * close (4001) is NOT subject to this budget — see `scheduleReconnect`. */
const MAX_NEVER_LIVE_RECONNECT_ATTEMPTS = 5;
const NEVER_LIVE_RECONNECT_BASE_DELAY_MS = 500;
const DRIVER_SWAP_RECONNECT_DELAY_MS = 300;
const NO_BLOCKS: SessionContextSnapshotBlock[] = [];

const blockKeys = new WeakMap<SessionContextSnapshotBlock, string>();
function blockKey(block: SessionContextSnapshotBlock): string {
  const known = blockKeys.get(block);
  if (known !== undefined) return known;
  const key = `${block.type}${JSON.stringify(block.content)}`;
  blockKeys.set(block, key);
  return key;
}

/**
 * Joins the blocks shown before a reconnect with the server's replay. The replay can start in the
 * middle of the chat, because the server keeps only the latest events, and it arrives frame by
 * frame. So: find where it matches what was shown, keep what came before on either side, and keep
 * what it has not reached yet. The last shown block may have grown since, so it need only begin the same way.
 */
export function joinEarlierBlocks(
  earlier: SessionContextSnapshotBlock[],
  replayed: SessionContextSnapshotBlock[]
): SessionContextSnapshotBlock[] {
  if (earlier.length === 0) return replayed;
  if (replayed.length === 0) return earlier;
  const before = earlier.map(blockKey);
  const after = replayed.map(blockKey);
  const last = before.length - 1;
  const lastStart = (before[last] ?? "").replace(/["\]}]+$/, "");
  const matches = (at: number, start: number): boolean => {
    for (let i = at; i <= last; i += 1) {
      const key = after[start + i - at];
      if (key === undefined) return true;
      if (i === last ? !key.startsWith(lastStart) : key !== before[i]) return false;
    }
    return true;
  };
  for (let start = 0; start < after.length; start += 1) {
    for (let at = 0; at <= last; at += 1) {
      if (!matches(at, start)) continue;
      const reached = at + after.length - start;
      return [...earlier.slice(0, at), ...replayed, ...earlier.slice(reached)];
    }
  }
  return [...earlier, ...replayed];
}

/** What this view showed before its present connection. */
interface EarlierTurns {
  /** From drivers that were since replaced. The saved history covers them, in another shape. */
  replaced: SessionContextSnapshotBlock[];
  /** From the present driver. Its events are sent again after a dropped connection. */
  live: SessionContextSnapshotBlock[];
}
const NOTHING_EARLIER: EarlierTurns = { replaced: NO_BLOCKS, live: NO_BLOCKS };

/** First pause after a live channel drops: recovers promptly from a fast daemon reload. */
const LIVE_RECONNECT_INITIAL_DELAY_MS = 500;
/** Cap on each live-reconnect pause: avoids tight polling while keeping recovery responsive. */
const LIVE_RECONNECT_MAX_DELAY_MS = 5_000;
/**
 * Total retry window for a live channel. A restart after a merge is budgeted at up to 80 s
 * (src/cockpit/CLAUDE.md, "Operator dev loop"); two minutes leave room for a slow start.
 */
const LIVE_RECONNECT_MAX_TOTAL_MS = 2 * 60 * 1_000;

function deriveStatus(
  connectionState: DrivenSessionConnectionState,
  runStatus: DrivenAccumulatorState["runStatus"]
): DrivenSessionStatus {
  // mt#3038 R1 delta #2 — unrecoverable is TERMINAL and overrides everything
  // else once the daemon reports it (a stale "reconnecting" transport state
  // from a still-in-flight retry must never mask it).
  if (runStatus === "unrecoverable") return "unrecoverable";
  if (runStatus === "exited") return "exited";
  if (runStatus === "crashed") return "crashed";
  if (connectionState === "reconnecting") return "reconnecting";
  if (connectionState === "connecting") return "connecting";
  // Channel closed/errored before the session ever reported running, AND the
  // bounded retry budget above is exhausted — a genuine channel-auth failure
  // or unknown-session-id case (mt#2751 success criterion 4: "a channel auth
  // failure or unknown session renders a readable error").
  if (connectionState === "error" || connectionState === "closed") return "crashed";
  return "live";
}

function askedModelFromArgv(argv: readonly string[] | undefined): string | null {
  const flag = argv?.indexOf("--model") ?? -1;
  return flag >= 0 ? (argv?.[flag + 1] ?? null) : null;
}

/** The static record fields before the registry has been read. */
const UNREAD_RECORD: {
  localId: string | null;
  harnessKind: string | null;
  authMode: string | null;
  askedModel: string | null;
} = { localId: null, harnessKind: null, authMode: null, askedModel: null };

/**
 * Subscribe to the driven-session WS channel at `localId` (the
 * `DrivenSessionRecord.localId` returned by `POST /api/driven-session`).
 *
 * @param localId - The driven session's local id. When falsy, the hook stays
 *   idle (no connection) and returns empty/initial state.
 */
export function useDrivenSession(localId: string | null | undefined): UseDrivenSessionResult {
  // mt#4935 — harnessKind/authMode, unlike everything else this hook tracks,
  // are NOT observed over the WS channel: they are static record fields, read
  // from the SAME registry snapshot `GET /api/driven-session` that
  // `useConversationAddress` already reads (reusing its `fetchSessionDriverRegistry`
  // fetch function, not its react-query wrapper — this hook is mounted by
  // components with no `QueryClientProvider` ancestor, e.g. `AgentDrivenPeek`'s
  // and `DrivenSessionPage`'s own test harnesses). A plain effect + local
  // state, matching every other simple-GET hook in this directory
  // (`useTaskBacklogCounts`, `useReadyCount`, …). Fails open to `null` on any
  // read error — this is a one-line informational header, never a reason to
  // block or degrade the thread itself.
  const [recordSummary, setRecordSummary] = useState(UNREAD_RECORD);
  // Read again each time the channel opens (mt#6058): opening it is what
  // resumes a chat after a restart, and until then the record has no argv.
  const [opened, setOpened] = useState(0);

  useEffect(() => {
    if (!localId) {
      setRecordSummary(UNREAD_RECORD);
      return;
    }
    let cancelled = false;
    fetchSessionDriverRegistry()
      .then((sessions) => {
        if (cancelled) return;
        const match = sessions.find((s) => s.sessionId === localId);
        setRecordSummary({
          localId,
          harnessKind: match?.harnessKind ?? null,
          authMode: match?.authMode ?? null,
          askedModel: askedModelFromArgv(match?.argv),
        });
      })
      .catch(() => {
        // Fail open — see the doc comment above. A failed read after an earlier
        // one for the same chat keeps what that one found (mt#6058).
        if (!cancelled) {
          setRecordSummary((known) => (known.localId === localId ? known : UNREAD_RECORD));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [localId, opened]);

  const [connectionState, setConnectionState] =
    useState<DrivenSessionConnectionState>("connecting");
  const [accState, setAccState] = useState<DrivenAccumulatorState>(() =>
    createInitialDrivenAccumulatorState()
  );
  // Synchronous mirror of `accState` so `handleClose` observes terminal frames
  // (`minsky_exit`, `minsky_error`, `minsky_unrecoverable`) folded in the same
  // tick before React flushes state updates.
  const accStateRef = useRef<DrivenAccumulatorState>(accState);
  const wsRef = useRef<WebSocket | null>(null);
  /**
   * Outbound messages accepted before the channel was open, oldest first
   * (mt#3375). Flushed in order by `flushOutbound` on `open`. A ref, not
   * state: queueing must not re-render, and the flush must see the latest
   * contents rather than a render-time snapshot.
   */
  const outboundRef = useRef<string[]>([]);
  // mt#3038 R1 delta #9 — reconnect protocol state, entirely new (this hook
  // previously had none: any closed/error transport mapped straight to
  // "crashed"). `everLiveRef` distinguishes "never connected at all" (bound
  // retries, then give up) from a channel that reached open/live (exponential
  // backoff within `LIVE_RECONNECT_MAX_TOTAL_MS` unless a terminal frame ended
  // the drive). `wsGeneration` is a pure re-render trigger — bumping it re-runs
  // the connect effect, which is how a scheduled retry opens a NEW WebSocket.
  const everLiveRef = useRef(false);
  const neverLiveAttemptsRef = useRef(0);
  const liveReconnectAttemptsRef = useRef(0);
  const liveReconnectStartedAtRef = useRef<number | null>(null);
  // The server sends a chat's history and events again to every new connection.
  // After an ordinary drop the view starts over with the first frame of the new
  // connection, or each message would show twice. Until then the old view stays.
  const startOverOnNextFrameRef = useRef(false);
  const [earlier, setEarlierState] = useState(NOTHING_EARLIER);
  // Read by the socket handlers, which can run again before React has rendered.
  const earlierRef = useRef(earlier);
  const setEarlier = useCallback(({ replaced, live }: EarlierTurns) => {
    // The server repeats a note about a waiting message as long as it is true.
    const next = { replaced: withoutKeptNote(replaced), live: withoutKeptNote(live) };
    earlierRef.current = next;
    setEarlierState(next);
  }, []);
  // Which process of the drive this view last heard from. The first one does not announce itself.
  const driverRef = useRef<number | undefined>(undefined);
  /**
   * Everything shown so far came from a process that is gone, or from a server that is. A reply that
   * ran on without its server is sent again from its beginning, the messages `startsWith`.
   */
  const startNewDriver = useCallback(
    (startsWith: readonly string[] = []) => {
      const old = accStateRef.current;
      const { replaced, live } = earlierRef.current;
      setEarlier({
        // Its first part can already be among the older ones, from a page that met no driver between.
        replaced: beforeRunningReply(
          [
            ...joinSavedHistory(replaced, old.historyBlocks),
            ...joinEarlierBlocks(live, old.blocks),
          ],
          startsWith
        ),
        live: NO_BLOCKS,
      });
      accStateRef.current = {
        ...createInitialDrivenAccumulatorState(),
        harnessSessionId: old.harnessSessionId,
        reportedModel: old.reportedModel,
        // Block ids count on from here, so none is used twice.
        turnSeq: old.turnSeq,
      };
      startOverOnNextFrameRef.current = false;
    },
    [setEarlier]
  );
  const { historyBlocks, blocks: liveBlocks } = accState;
  // Separate, because a reply changes only the live part, once for each piece of text.
  const savedBlocks = useMemo(
    () => joinSavedHistory(earlier.replaced, historyBlocks),
    [earlier.replaced, historyBlocks]
  );
  const blocks = useMemo(
    () =>
      allDrivenBlocks({
        historyBlocks: savedBlocks,
        blocks: joinEarlierBlocks(earlier.live, liveBlocks),
      }),
    [savedBlocks, earlier.live, liveBlocks]
  );
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastLocalIdRef = useRef<string | null | undefined>(undefined);
  const [wsGeneration, setWsGeneration] = useState(0);

  useEffect(() => {
    if (!localId) {
      everLiveRef.current = false;
      neverLiveAttemptsRef.current = 0;
      liveReconnectAttemptsRef.current = 0;
      liveReconnectStartedAtRef.current = null;
      startOverOnNextFrameRef.current = false;
      setEarlier(NOTHING_EARLIER);
      driverRef.current = undefined;
      outboundRef.current = [];
      lastLocalIdRef.current = null;
      const fresh = createInitialDrivenAccumulatorState();
      accStateRef.current = fresh;
      setConnectionState("closed");
      setAccState(fresh);
      return;
    }

    const isNewLocalId = lastLocalIdRef.current !== localId;
    lastLocalIdRef.current = localId;
    if (isNewLocalId) {
      // A genuinely different drive id — reset ALL reconnect bookkeeping
      // and the accumulated conversation state (matches the pre-mt#3038
      // "switching localId resets accumulated state" behavior exactly).
      everLiveRef.current = false;
      neverLiveAttemptsRef.current = 0;
      liveReconnectAttemptsRef.current = 0;
      liveReconnectStartedAtRef.current = null;
      startOverOnNextFrameRef.current = false;
      setEarlier(NOTHING_EARLIER);
      driverRef.current = undefined;
      // ...including anything still queued for the PREVIOUS conversation (PR #2444
      // R1). Undelivered text belongs to the conversation it was typed into;
      // flushing it onto the new channel's socket would put the operator's
      // message in a conversation they were not addressing — worse than the
      // silent drop this queue exists to remove. Dropped here rather than held,
      // because the old socket is gone and will never reopen under this id.
      outboundRef.current = [];
      const fresh = createInitialDrivenAccumulatorState();
      accStateRef.current = fresh;
      setAccState(fresh);
      setConnectionState("connecting");
    } else {
      // Same localId, wsGeneration bumped — this IS a reconnect attempt.
      // Accumulated blocks/history are preserved deliberately (the whole
      // point of resuming is continuity, not a blank slate).
      setConnectionState("reconnecting");
    }

    let cancelled = false;
    const ws = new WebSocket(buildDrivenSessionWsUrl(localId));
    wsRef.current = ws;

    const scheduleReconnect = (delayMs: number) => {
      if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = setTimeout(() => {
        if (!cancelled) setWsGeneration((g) => g + 1);
      }, delayMs);
    };

    let openedAtMs: number | null = null;
    const handleOpen = () => {
      if (cancelled) return;
      openedAtMs = Date.now();
      everLiveRef.current = true;
      neverLiveAttemptsRef.current = 0;
      setOpened((n) => n + 1);
      setConnectionState("open");
      // Anything the operator sent while this socket was connecting goes out
      // now, in the order they sent it.
      const pending = outboundRef.current;
      outboundRef.current = [];
      for (const text of pending) {
        try {
          ws.send(JSON.stringify({ text }));
        } catch {
          // Socket died between `open` and this write — requeue the rest so a
          // reconnect delivers them rather than losing them here.
          outboundRef.current.push(text);
        }
      }
    };
    const handleMessage = (ev: MessageEvent) => {
      if (cancelled) return;
      // The daemon only ever sends text frames (JSON), but a WebSocket can
      // deliver Blob/ArrayBuffer if binaryType changes — guard explicitly so a
      // non-string frame is skipped rather than coerced into a bogus parse
      // (mt#2751 R1 non-blocking note).
      if (typeof ev.data !== "string") return;
      let payload: unknown;
      try {
        payload = JSON.parse(ev.data);
      } catch {
        return; // malformed frame — fail open, skip (mirrors useLiveTail's posture).
      }
      if (payload === null || typeof payload !== "object") return;
      everLiveRef.current = true;
      // A frame proves the channel works. An open alone does not: a server that
      // accepts and drops at once would otherwise be retried for ever.
      liveReconnectAttemptsRef.current = 0;
      liveReconnectStartedAtRef.current = null;
      const frame = payload as Record<string, unknown>;
      if (startOverOnNextFrameRef.current) {
        startOverOnNextFrameRef.current = false;
        // Never drop what is shown: the replay and the saved history can both lack the beginning.
        const { historyBlocks: history, blocks: live, turnSeq } = accStateRef.current;
        const { replaced, live: before } = earlierRef.current;
        setEarlier({ replaced, live: joinEarlierBlocks(before, live) });
        accStateRef.current = {
          ...createInitialDrivenAccumulatorState(),
          historyBlocks: history,
          turnSeq,
        };
      }
      // After a daemon restart the connection just drops, and the next one leads to a new process.
      if (frame["type"] === "minsky_driver" && typeof frame["generation"] === "number") {
        const startsWith = Array.isArray(frame["startsWith"]) ? frame["startsWith"] : [];
        if (driverRef.current !== frame["generation"]) startNewDriver(startsWith as string[]);
        driverRef.current = frame["generation"];
      }
      const next = foldDrivenSessionEvent(accStateRef.current, frame);
      accStateRef.current = next;
      setAccState(next);
    };
    const handleError = () => {
      if (cancelled) return;
      setConnectionState("error");
    };
    const handleClose = (ev: CloseEvent) => {
      if (cancelled) return;
      wsRef.current = null;

      if (ev.code === DRIVER_SWAP_RECONNECT_CLOSE_CODE) {
        // The drive switched to a new live record under the same localId
        // (R1 delta #3). Always redial immediately; this is a designed signal,
        // not a failure, so it is uncounted against either retry budget.
        neverLiveAttemptsRef.current = 0;
        liveReconnectAttemptsRef.current = 0;
        liveReconnectStartedAtRef.current = null;
        // The new driver has a state and a log of its own. That the old one crashed says nothing
        // about it, and must not keep the composer closed.
        startNewDriver();
        setAccState(accStateRef.current);
        setConnectionState("reconnecting");
        scheduleReconnect(DRIVER_SWAP_RECONNECT_DELAY_MS);
        return;
      }

      if (isTerminalSessionDriverStatus(accStateRef.current.runStatus)) {
        setConnectionState("closed");
        return;
      }

      if (everLiveRef.current) {
        const nowMs = Date.now();
        // A quiet chat may send no frame. Staying open this long proves the channel too.
        if (openedAtMs !== null && nowMs - openedAtMs > LIVE_RECONNECT_MAX_DELAY_MS) {
          liveReconnectAttemptsRef.current = 0;
          liveReconnectStartedAtRef.current = null;
        }
        if (liveReconnectStartedAtRef.current === null) {
          liveReconnectStartedAtRef.current = nowMs;
        }
        const elapsedMs = nowMs - liveReconnectStartedAtRef.current;
        const delayMs = Math.min(
          LIVE_RECONNECT_INITIAL_DELAY_MS * 2 ** liveReconnectAttemptsRef.current,
          LIVE_RECONNECT_MAX_DELAY_MS
        );
        if (elapsedMs + delayMs <= LIVE_RECONNECT_MAX_TOTAL_MS) {
          liveReconnectAttemptsRef.current += 1;
          startOverOnNextFrameRef.current = true;
          setConnectionState("reconnecting");
          scheduleReconnect(delayMs);
          return;
        }
        setConnectionState("closed");
        return;
      }

      if (neverLiveAttemptsRef.current < MAX_NEVER_LIVE_RECONNECT_ATTEMPTS) {
        // Never received a single frame yet — could be a transient
        // cross-process resume-lock race (503, R1 delta #1) or the
        // reconciliation read still in flight at daemon boot. Retry with a
        // linear backoff before surfacing a genuine failure.
        neverLiveAttemptsRef.current += 1;
        setConnectionState("reconnecting");
        scheduleReconnect(NEVER_LIVE_RECONNECT_BASE_DELAY_MS * neverLiveAttemptsRef.current);
        return;
      }

      setConnectionState("closed");
    };

    ws.addEventListener("open", handleOpen);
    ws.addEventListener("message", handleMessage);
    ws.addEventListener("error", handleError);
    ws.addEventListener("close", handleClose);

    return () => {
      cancelled = true;
      ws.removeEventListener("open", handleOpen);
      ws.removeEventListener("message", handleMessage);
      ws.removeEventListener("error", handleError);
      ws.removeEventListener("close", handleClose);
      ws.close();
      wsRef.current = null;
      if (reconnectTimerRef.current) {
        clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
    };
  }, [localId, wsGeneration, setEarlier, startNewDriver]);

  const sendText = useCallback((text: string) => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      outboundRef.current.push(text);
      return;
    }
    ws.send(JSON.stringify({ text }));
  }, []);

  const stop = useCallback(() => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify({ type: "stop" }));
  }, []);

  return {
    // mt#3453 — on-disk history first, then this channel's live turns. Read via
    // the accumulator's own reader so the ordering rule lives in one place.
    blocks,
    status: deriveStatus(connectionState, accState.runStatus),
    connectionState,
    interactionState: accState.interactionState,
    resultSummary: accState.resultSummary,
    errorMessage: accState.errorMessage,
    harnessSessionId: accState.harnessSessionId,
    harnessKind: recordSummary.harnessKind,
    authMode: recordSummary.authMode,
    askedModel: recordSummary.askedModel,
    reportedModel: accState.reportedModel,
    sendText,
    stop,
  };
}
