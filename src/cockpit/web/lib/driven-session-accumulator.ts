/**
 * Driven-session streaming-delta accumulation layer (mt#2751, Rung 2B).
 *
 * The genuinely-new work the RFC (`372937f0-3cb4-8142-b3e3-c7238d3b51ba`) calls
 * out for this rung: fold the raw stream-json event sequence the mt#2750 WS
 * channel forwards (`src/cockpit/driven-session-ws.ts` — `event.payload`
 * objects, replayed-then-live) into `SessionContextSnapshotBlock[]` so the
 * EXISTING `ConversationView` / `ConversationThread` renderer
 * (`../widgets/ConversationView.tsx`) can display them via its `extraBlocks`
 * seam — no second display component, no terminal emulator.
 *
 * Pure and dependency-free by design (mirrors
 * `packages/domain/src/transcripts/conversation-elements.ts`'s rationale) so
 * it bundles cleanly into the browser and is unit-testable in isolation. Does
 * NOT import `packages/domain/src/transcripts/session-context-snapshot.ts` —
 * that module pulls in drizzle/DB machinery that has no business in a
 * frontend bundle; the handful of lines this file needs from it
 * (`mapTurnTypeToBlockType`-equivalent, `assistantContentKind`-equivalent) are
 * reimplemented locally instead.
 *
 * ## Event shapes handled (per the mt#2751 spec's confirmed protocol)
 *
 * - `system` (subtype `init`) — records the harness session id.
 * - `stream_event` — token-level deltas. `event.type` is one of the Anthropic
 *   Messages-API streaming sub-events: `message_start`, `content_block_start`,
 *   `content_block_delta`, `content_block_stop`, `message_delta`,
 *   `message_stop`. THIS is the accumulation-layer input per the spec —
 *   folded into a single growing assistant turn block, one
 *   `SessionContextSnapshotBlock` per message_start..message_stop cycle, with
 *   one `ConversationElement` per content-block index (so interleaved text /
 *   thinking / tool_use blocks each render as their own element within the
 *   turn — see `conversation-elements.ts`).
 * - `assistant` — a COMPLETE assistant turn. Authoritative: replaces the
 *   in-progress streaming block for the same turn if one exists (same block
 *   id), or appends a fresh block directly when no `stream_event`s preceded it
 *   (e.g. a fixture/replay run without `--include-partial-messages`).
 * - `user` — a complete message (operator input echo, or a tool-result
 *   round-trip per mt#2750's "nested MCP tool-use" test). Always a fresh,
 *   already-complete top-level block — no accumulation needed.
 * - `minsky_operator_input` — a synthetic frame the host appends when the
 *   operator sends a turn through the composer (mt#3372). The child never
 *   echoes stdin back, so this is the ONLY source of the operator's own turns;
 *   without it the view renders everything except what the operator wrote.
 *   Kept structurally distinct from `user` above, which on this channel only
 *   ever carries HARNESS-origin content (tool results, injected skill bodies).
 * - `result` — terminal per-turn summary (usage/cost/duration). NOT rendered
 *   as a conversation block (no `rawJsonlType` of `user`/`assistant`, so
 *   `snapshotBlockToConversationTurn` would drop it anyway) — surfaced
 *   separately via `resultSummary` for the status UI.
 * - `minsky_exit` / `minsky_error` — synthetic terminal frames from the host
 *   (see `driven-session-host.ts`'s `appendEvent` callers) — update
 *   `runStatus`/`errorMessage`, not rendered as blocks. For an ACP drive they
 *   also carry its conversation as `sessionId`.
 * - `minsky_unrecoverable` — the terminal frame of a drive that cannot be resumed.
 * - `minsky_history` — the saved turns from before this driver's event log.
 * - `minsky_input_refused` — a message that reached the server when the drive had
 *   no process, or that a stopped reply never took in. Shown as not sent, so that its
 *   text is not lost.
 * - `minsky_input_kept` — a message the running reply could not take. It goes out next. The note
 *   goes with `minsky_input_taken`, once Claude has the message, or when it is refused.
 * - `minsky_stop_failed` — the reply could not be stopped and may run on.
 * - `minsky_reply_ended` — a reply that was stopped (`how: "stopped"`) or broke off
 *   (`"cut-off"`, with `error`) in a chat that goes on (mt#7117).
 *
 * Over ACP (Codex), which has none of the Claude Code frames above:
 *
 * - `sessionUpdate: "agent_message_chunk"` — text, joined by `messageId`.
 * - `sessionUpdate: "tool_call"` / `"tool_call_update"` — a tool call, and its
 *   result once the status is `completed` or `failed`. Other updates are ignored.
 * - `minsky_acp_session_new` / `minsky_acp_session_resumed` — the conversation's id.
 * - `minsky_acp_prompt_result` — the end of a reply: `stopReason`, `error` with the
 *   reason when it failed, and `openTurns`, the messages that still wait for one.
 *
 * After a terminal frame no ACP frame changes the status or the composer. A new
 * process starts from a fresh state (see `useDrivenSession`).
 * - Anything else — tolerated defensively (state passes through unchanged),
 *   mirroring the host's own "never throw on an unrecognized event" posture.
 *
 * @see mt#2751 — this module
 * @see mt#2750 — `src/cockpit/driven-session-ws.ts` / `driven-session-host.ts` (server side, wire protocol)
 * @see ../hooks/useDrivenSession.ts — the React hook that drives this reducer off a live WebSocket
 * @see ../widgets/ConversationView.tsx — the shared renderer this feeds
 * @see packages/domain/src/transcripts/conversation-elements.ts — the shared per-turn content-block parser
 */
import type { ContextElement, SessionContextSnapshotBlock } from "@minsky/domain/context/types";
import { isTerminalSessionDriverStatus } from "./conversation-outcome";
import { SYNTHETIC_MODEL_SENTINEL } from "@minsky/domain/ai/dispatch-models";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/** Begins the id of each block that shows a message the person sent. */
const STOP_FAILED = "The reply could not be stopped. It may still be running.";
export const OPERATOR_BLOCK = "driven:message:";
/** Begins the id of a note about a message that waits for the next reply. */
export const KEPT_BLOCK = "driven:kept:";

/**
 * Session-lifecycle status derived purely from the event stream (no
 * WS-transport concerns — see useDrivenSession for the combined status).
 * `"unrecoverable"` (mt#3038 R1 delta #2) is the fourth TERMINAL state: a
 * persisted session that can never be resumed (deleted cwd,
 * spawn-died-before-init, policy-blocked respawn) — distinct from
 * `"crashed"`, which may still be resumable.
 */
export type DrivenSessionRunStatus =
  | "connecting"
  | "running"
  | "exited"
  | "crashed"
  | "unrecoverable";

/**
 * Composer-facing interaction state (mt#2751 success criterion 3): distinct
 * from `runStatus` (process lifecycle) — this tracks whether the assistant is
 * mid-turn (composer disabled) or the channel is ready for the next operator
 * message.
 */
export type DrivenSessionInteractionState = "awaiting-input" | "streaming" | "exited";

/** Terminal per-turn summary from a `result` event — surfaced for the status UI, never rendered as a conversation block. */
export interface DrivenSessionResultSummary {
  subtype?: string;
  isError: boolean;
  totalCostUsd?: number;
  durationMs?: number;
  numTurns?: number;
}

export interface DrivenAccumulatorState {
  /** Ordered, append-and-in-place-update block list — feed directly to `ConversationView`'s `extraBlocks`/`drivenBlocks` seam. */
  blocks: SessionContextSnapshotBlock[];
  /**
   * The conversation's pre-existing on-disk history (mt#3453), sent once as a
   * `minsky_history` frame for a session whose in-process event log is empty.
   *
   * Kept SEPARATE from `blocks` rather than merged on arrival: the frame is
   * produced by an async transcript read and can land after the first live
   * turns, so appending it would splice old history into the middle of the
   * stream. Consumers read `allDrivenBlocks(state)`, which prepends this —
   * making the render order independent of frame arrival order.
   */
  historyBlocks: SessionContextSnapshotBlock[];
  harnessSessionId: string | null;
  /** The model the run itself reports (mt#5990); `null` until it says. */
  reportedModel: string | null;
  runStatus: DrivenSessionRunStatus;
  interactionState: DrivenSessionInteractionState;
  resultSummary: DrivenSessionResultSummary | null;
  errorMessage: string | null;
  /** Internal — the in-flight assistant turn accumulator, or `null` when no `stream_event` turn is currently open. Not meant to be read by callers. */
  activeTurn: ActiveTurnAccumulator | null;
  /**
   * Internal — the block id of the most recently `message_stop`-completed
   * streamed turn that has NOT yet been superseded by its authoritative
   * `assistant` event. `message_stop` clears `activeTurn` (the raw streaming
   * lifecycle is done) but the turn's block id must survive until the
   * `assistant` event arrives so that event can replace-in-place rather than
   * append a duplicate block for the same turn. Cleared once consumed (by the
   * matching `assistant` event) or superseded (by the next `message_start`).
   */
  lastStreamedTurnId: string | null;
  /** Internal — over ACP, no message waits for a reply. An update can still follow the last one. */
  repliesEnded: boolean;
  /** Internal — monotonic counter for synthesizing stable, unique block ids. */
  turnSeq: number;
}

// ---------------------------------------------------------------------------
// Internal accumulation model
// ---------------------------------------------------------------------------

interface AccumulatingTextBlock {
  kind: "text";
  text: string;
  /** ACP names the message a chunk belongs to. Claude Code opens a new block instead. */
  messageId?: string;
}
interface AccumulatingThinkingBlock {
  kind: "thinking";
  thinking: string;
}
interface AccumulatingToolUseBlock {
  kind: "tool_use";
  id?: string;
  name: string;
  /** Raw concatenated `input_json_delta.partial_json` fragments — only valid JSON once the block is complete; parsed defensively on every render. */
  partialJson: string;
}
type AccumulatingContentBlock =
  | AccumulatingTextBlock
  | AccumulatingThinkingBlock
  | AccumulatingToolUseBlock;

interface ActiveTurnAccumulator {
  blockId: string;
  contentBlocks: Map<number, AccumulatingContentBlock>;
  /** Content-block indices in first-seen (== rendered) order. */
  order: number[];
}

// ---------------------------------------------------------------------------
// Construction
// ---------------------------------------------------------------------------

/**
 * The full block list a consumer should render: on-disk history first, then
 * everything observed on this channel (mt#3453).
 *
 * The two are concatenated at READ time rather than merged on arrival so the
 * result does not depend on when the async history frame lands. Ids cannot
 * collide — history blocks carry a `:replay:` id namespace and live blocks a
 * `driven:turn:`, {@link OPERATOR_BLOCK} or {@link KEPT_BLOCK} one — so a turn can never appear in both halves.
 */
export function allDrivenBlocks(
  state: Pick<DrivenAccumulatorState, "historyBlocks" | "blocks">
): SessionContextSnapshotBlock[] {
  if (state.historyBlocks.length === 0) return state.blocks;
  return [...state.historyBlocks, ...state.blocks];
}

export function createInitialDrivenAccumulatorState(): DrivenAccumulatorState {
  return {
    blocks: [],
    historyBlocks: [],
    harnessSessionId: null,
    reportedModel: null,
    runStatus: "connecting",
    interactionState: "awaiting-input",
    resultSummary: null,
    errorMessage: null,
    activeTurn: null,
    lastStreamedTurnId: null,
    repliesEnded: false,
    turnSeq: 0,
  };
}

// ---------------------------------------------------------------------------
// Local mirrors of session-context-snapshot.ts's pure helpers (mt#2751 —
// deliberately NOT imported; that module pulls in drizzle/DB machinery that
// must not enter the frontend bundle. Kept in sync by hand; both are tiny and
// unlikely to drift.)
// ---------------------------------------------------------------------------

function assistantKindFromContent(content: unknown): ContextElement["type"] {
  if (Array.isArray(content)) {
    for (const block of content) {
      if (
        block !== null &&
        typeof block === "object" &&
        (block as Record<string, unknown>)["type"] === "thinking"
      ) {
        return "assistant-thinking";
      }
    }
  }
  return "assistant-text";
}

function assistantKindFromMessage(message: unknown): ContextElement["type"] {
  if (message !== null && typeof message === "object") {
    return assistantKindFromContent((message as Record<string, unknown>)["content"]);
  }
  return "assistant-text";
}

// ---------------------------------------------------------------------------
// Turn → SessionContextSnapshotBlock rendering
// ---------------------------------------------------------------------------

/** Render one accumulating content block to its Anthropic-shaped content-block object. */
function renderContentBlock(block: AccumulatingContentBlock): Record<string, unknown> {
  switch (block.kind) {
    case "text":
      return { type: "text", text: block.text };
    case "thinking":
      return { type: "thinking", thinking: block.thinking };
    case "tool_use": {
      let input: unknown = {};
      const trimmed = block.partialJson.trim();
      if (trimmed.length > 0) {
        try {
          input = JSON.parse(trimmed);
        } catch {
          // Still streaming — partial_json isn't valid JSON until the block
          // completes. Render an empty input rather than throwing; the
          // renderer shows this as a pending tool call until content_block_stop.
          input = {};
        }
      }
      return { type: "tool_use", id: block.id, name: block.name, input };
    }
  }
}

function renderTurnBlock(
  turn: ActiveTurnAccumulator,
  timestamp: string
): SessionContextSnapshotBlock {
  const content = turn.order.map((index) => {
    const b = turn.contentBlocks.get(index);
    return b ? renderContentBlock(b) : { type: "unknown" };
  });
  return {
    id: turn.blockId,
    type: assistantKindFromContent(content),
    source: "observed",
    content: { role: "assistant", content },
    timestamp,
    rawJsonlType: "assistant",
  };
}

/** Without the note about one message, or without all of them. */
export function withoutKeptNote(
  blocks: SessionContextSnapshotBlock[],
  messageId: unknown = ""
): SessionContextSnapshotBlock[] {
  const note = `${KEPT_BLOCK}${String(messageId)}`;
  return blocks.filter(({ id }) => !id.startsWith(note));
}

/** Append-or-replace-in-place a block by id, preserving array position on replace (chronological order comes from first-insertion position). */
function upsertBlock(
  blocks: SessionContextSnapshotBlock[],
  block: SessionContextSnapshotBlock
): SessionContextSnapshotBlock[] {
  const idx = blocks.findIndex((b) => b.id === block.id);
  if (idx === -1) return [...blocks, block];
  return blocks.map((b, i) => (i === idx ? block : b));
}

// ---------------------------------------------------------------------------
// stream_event sub-event handling
// ---------------------------------------------------------------------------

function foldStreamEvent(
  state: DrivenAccumulatorState,
  evt: Record<string, unknown>
): DrivenAccumulatorState {
  const subtype = evt["type"];
  const now = new Date().toISOString();

  if (subtype === "message_start") {
    const turnSeq = state.turnSeq + 1;
    const activeTurn: ActiveTurnAccumulator = {
      blockId: `driven:turn:${turnSeq}`,
      contentBlocks: new Map(),
      order: [],
    };
    // A new streaming turn beginning supersedes any prior unconsumed
    // lastStreamedTurnId — that turn's authoritative `assistant` event (if it
    // was ever coming) should have arrived before the next message_start.
    return { ...state, activeTurn, lastStreamedTurnId: null, turnSeq, runStatus: "running" };
  }

  // Defensive: a content_block_* event with no preceding message_start
  // (shouldn't happen on the real wire, but the upstream schema is thin —
  // mirrors driven-session-host.ts's own defensive parsing posture).
  const turn: ActiveTurnAccumulator = state.activeTurn ?? {
    blockId: `driven:turn:${state.turnSeq + 1}`,
    contentBlocks: new Map(),
    order: [],
  };
  const turnSeqForSynthesized = state.activeTurn ? state.turnSeq : state.turnSeq + 1;

  if (subtype === "content_block_start") {
    const index = typeof evt["index"] === "number" ? evt["index"] : turn.order.length;
    const cb = (evt["content_block"] ?? {}) as Record<string, unknown>;
    const cbType = cb["type"];
    let block: AccumulatingContentBlock;
    if (cbType === "tool_use") {
      block = {
        kind: "tool_use",
        id: typeof cb["id"] === "string" ? cb["id"] : undefined,
        name: typeof cb["name"] === "string" ? cb["name"] : "",
        partialJson: "",
      };
    } else if (cbType === "thinking") {
      block = {
        kind: "thinking",
        thinking: typeof cb["thinking"] === "string" ? cb["thinking"] : "",
      };
    } else {
      block = {
        kind: "text",
        text: typeof cb["text"] === "string" ? cb["text"] : "",
        messageId: typeof cb["messageId"] === "string" ? cb["messageId"] : undefined,
      };
    }
    const contentBlocks = new Map(turn.contentBlocks);
    contentBlocks.set(index, block);
    const order = turn.order.includes(index) ? turn.order : [...turn.order, index];
    const newTurn: ActiveTurnAccumulator = { ...turn, contentBlocks, order };
    return {
      ...state,
      turnSeq: turnSeqForSynthesized,
      blocks: upsertBlock(state.blocks, renderTurnBlock(newTurn, now)),
      activeTurn: newTurn,
      runStatus: "running",
    };
  }

  if (subtype === "content_block_delta") {
    const index = typeof evt["index"] === "number" ? evt["index"] : 0;
    const delta = (evt["delta"] ?? {}) as Record<string, unknown>;
    const existing = turn.contentBlocks.get(index);
    if (!existing) return state; // delta with no matching start — nothing to append to, tolerate.

    let updated: AccumulatingContentBlock;
    if (existing.kind === "text" && typeof delta["text"] === "string") {
      updated = { ...existing, text: existing.text + delta["text"] };
    } else if (existing.kind === "thinking" && typeof delta["thinking"] === "string") {
      updated = { ...existing, thinking: existing.thinking + delta["thinking"] };
    } else if (existing.kind === "tool_use" && typeof delta["partial_json"] === "string") {
      updated = { ...existing, partialJson: existing.partialJson + delta["partial_json"] };
    } else {
      return state; // unrecognized delta shape for this block kind — tolerate, no-op.
    }

    const contentBlocks = new Map(turn.contentBlocks);
    contentBlocks.set(index, updated);
    const newTurn: ActiveTurnAccumulator = { ...turn, contentBlocks };
    return {
      ...state,
      turnSeq: turnSeqForSynthesized,
      blocks: upsertBlock(state.blocks, renderTurnBlock(newTurn, now)),
      activeTurn: newTurn,
    };
  }

  if (subtype === "content_block_stop") {
    // Already reflected incrementally by the deltas above — nothing further
    // to render. Keep the active turn open (message_stop closes it).
    return state;
  }

  if (subtype === "message_delta") {
    // NOT the terminator. Per the Anthropic Messages streaming protocol,
    // `message_delta` carries top-level message changes (final `stop_reason`,
    // cumulative `usage`) and arrives BEFORE `message_stop`, while the turn is
    // still open. Finalizing the turn here would clear `activeTurn` one event
    // early and fragment any content that streams between `message_delta` and
    // `message_stop` (mt#2751 R1). Leave the active turn open; `message_stop`
    // below is the sole terminator.
    return state;
  }

  if (subtype === "message_stop") {
    // The turn's raw model-streaming lifecycle is done — THIS is the terminator.
    // Leave the rendered block in place: a subsequent complete `assistant` event
    // (if any) replaces it authoritatively (via lastStreamedTurnId, since
    // activeTurn is cleared here); if none arrives, the streamed content IS the
    // final content.
    return {
      ...state,
      activeTurn: null,
      lastStreamedTurnId: state.activeTurn?.blockId ?? state.lastStreamedTurnId,
    };
  }

  // Unrecognized stream_event sub-type — tolerate defensively.
  return state;
}

// ---------------------------------------------------------------------------
// ACP session/update handling (Codex)
// ---------------------------------------------------------------------------

type JsonObject = Record<string, unknown>;
const isObject = (value: unknown): value is JsonObject =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const isText = (value: unknown): value is JsonObject & { text: string } =>
  isObject(value) && value["type"] === "text" && typeof value["text"] === "string";

/** Codex reports an error that follows a reply as one more text. Nothing would end that "reply". */
const whileReplying = (state: DrivenAccumulatorState): DrivenSessionInteractionState =>
  state.repliesEnded ? state.interactionState : "streaming";

/** Whether a rendered block already holds the content item that `field` identifies. */
function hasContent(state: DrivenAccumulatorState, field: string, id: string): boolean {
  return state.blocks.some((block) => {
    const content = isObject(block.content) ? block.content["content"] : undefined;
    return Array.isArray(content) && content.some((item) => isObject(item) && item[field] === id);
  });
}

/** Codex describes a file edit only by its diffs, without any other input. */
function editedFiles(payload: JsonObject): unknown[] {
  const content = Array.isArray(payload["content"]) ? payload["content"] : [];
  return content.flatMap((item) =>
    isObject(item) && item["type"] === "diff" && typeof item["path"] === "string"
      ? [item["path"]]
      : []
  );
}

function toolOutput(payload: JsonObject): string {
  const raw = payload["rawOutput"];
  if (isObject(raw) && typeof raw["formatted_output"] === "string") return raw["formatted_output"];
  const content = Array.isArray(payload["content"]) ? payload["content"] : [];
  return content
    .map((item) => (isObject(item) ? item["content"] : undefined))
    .filter(isText)
    .map((item) => item.text)
    .join("\n");
}

/**
 * ACP sends text chunks and tool calls without the surrounding model stream events. Fold them
 * through the Claude Code shapes, so a reply, its tool calls and their results render the same way.
 */
function foldAcpUpdate(state: DrivenAccumulatorState, payload: JsonObject): DrivenAccumulatorState {
  const kind = payload["sessionUpdate"];

  if (kind === "agent_message_chunk") {
    const content = payload["content"];
    if (!isText(content)) return state;
    const messageId = typeof payload["messageId"] === "string" ? payload["messageId"] : undefined;
    const index = state.activeTurn?.order.at(-1);
    const last = index === undefined ? undefined : state.activeTurn?.contentBlocks.get(index);
    const frame =
      last?.kind === "text" && last.messageId === messageId
        ? { type: "content_block_delta", index, delta: { text: content.text } }
        : { type: "content_block_start", content_block: { ...content, messageId } };
    return { ...foldStreamEvent(state, frame), interactionState: whileReplying(state) };
  }

  const id = payload["toolCallId"];
  if ((kind !== "tool_call" && kind !== "tool_call_update") || typeof id !== "string") return state;

  let next = state;
  if (kind === "tool_call" && !hasContent(state, "id", id)) {
    const name = typeof payload["title"] === "string" ? payload["title"] : "Tool";
    next = foldStreamEvent(next, {
      type: "content_block_start",
      content_block: { type: "tool_use", id, name },
    });
    const files = editedFiles(payload);
    const input = isObject(payload["rawInput"])
      ? payload["rawInput"]
      : files.length > 0 && { files };
    if (input)
      next = foldStreamEvent(next, {
        type: "content_block_delta",
        index: next.activeTurn?.order.at(-1),
        delta: { partial_json: JSON.stringify(input) },
      });
    next = { ...next, interactionState: whileReplying(state) };
  }

  const status = payload["status"];
  if (status !== "completed" && status !== "failed") return next;
  if (!hasContent(next, "id", id) || hasContent(next, "tool_use_id", id)) return next;
  const turnSeq = next.turnSeq + 1;
  const result = {
    type: "tool_result",
    tool_use_id: id,
    content: toolOutput(payload),
    is_error: status === "failed",
  };
  return {
    ...next,
    blocks: upsertBlock(next.blocks, {
      id: `driven:turn:${turnSeq}`,
      type: "user-prompt",
      source: "observed",
      content: { role: "user", content: [result] },
      timestamp: new Date().toISOString(),
      turnIndex: turnSeq,
      rawJsonlType: "user",
    }),
    turnSeq,
    // What follows the result is a new block below it. An update that arrives after the reply
    // ended leaves the composer as it is.
    activeTurn: null,
  };
}

// ---------------------------------------------------------------------------
// Top-level event folding
// ---------------------------------------------------------------------------

function conversationIdOf(payload: JsonObject, state: DrivenAccumulatorState): string | null {
  const id = payload["sessionId"];
  return typeof id === "string" && id.length > 0 ? id : state.harnessSessionId;
}

function reportedModelOf(value: unknown, previous: string | null): string | null {
  const readable =
    typeof value === "string" && value.length > 0 && value !== SYNTHETIC_MODEL_SENTINEL;
  return readable ? value : previous;
}

/**
 * Fold one raw stream-json `event.payload` object (as forwarded verbatim by
 * the mt#2750 WS channel) into the accumulator state. Pure — returns a new
 * state object; never mutates `state`.
 */
export function foldDrivenSessionEvent(
  state: DrivenAccumulatorState,
  payload: Record<string, unknown>
): DrivenAccumulatorState {
  const type = payload["type"];

  const update = typeof payload["sessionUpdate"] === "string";
  const acp = update || (typeof type === "string" && type.startsWith("minsky_acp_"));
  if (acp && isTerminalSessionDriverStatus(state.runStatus)) {
    // An adapter can still send what it had buffered. Show it, but the drive has ended.
    const { runStatus, interactionState, errorMessage } = state;
    const late = foldDrivenSessionEvent({ ...state, runStatus: "running" }, payload);
    return { ...late, runStatus, interactionState, errorMessage };
  }
  if (update) return foldAcpUpdate(state, payload);

  switch (type) {
    // mt#3453 — the conversation's on-disk history, sent once by the WS channel
    // for a record whose in-process event log is empty (an attached
    // conversation, or one rehydrated after a daemon restart).
    //
    // Seeds a SEPARATE slot rather than pushing into `blocks`, which is what
    // makes the frame order-independent: it arrives asynchronously and may land
    // after the first live turns, and appending it then would interleave old
    // history into the middle of the live stream. Held apart and prepended at
    // read time, history always renders before live turns no matter when it
    // arrives. Also idempotent — a second frame replaces rather than doubles.
    case "minsky_history": {
      const raw = payload["blocks"];
      if (!Array.isArray(raw)) return state;
      return { ...state, historyBlocks: raw as SessionContextSnapshotBlock[] };
    }

    case "system": {
      if (payload["subtype"] !== "init") return state;
      const raw = payload["session_id"] ?? payload["sessionId"];
      return {
        ...state,
        harnessSessionId: typeof raw === "string" && raw.length > 0 ? raw : state.harnessSessionId,
        reportedModel: reportedModelOf(payload["model"], state.reportedModel),
        runStatus: state.runStatus === "connecting" ? "running" : state.runStatus,
      };
    }

    case "stream_event": {
      const evt = payload["event"];
      if (evt === null || typeof evt !== "object") return state;
      return {
        ...foldStreamEvent(state, evt as Record<string, unknown>),
        interactionState: "streaming",
      };
    }

    case "assistant": {
      // Prefer the just-finished streamed turn's id (message_stop already
      // fired, activeTurn cleared, lastStreamedTurnId records it) so this
      // replaces the streamed block in place; fall back to a still-open
      // activeTurn (assistant event arriving before message_stop, unusual but
      // defensive); else this is a fresh turn with no preceding stream_event
      // at all (fixture / non-partial-messages path).
      const reuseId = state.lastStreamedTurnId ?? state.activeTurn?.blockId;
      const turnSeq = reuseId ? state.turnSeq : state.turnSeq + 1;
      const blockId = reuseId ?? `driven:turn:${turnSeq}`;
      const block: SessionContextSnapshotBlock = {
        id: blockId,
        type: assistantKindFromMessage(payload["message"]),
        source: "observed",
        content: payload["message"] ?? payload,
        timestamp: new Date().toISOString(),
        rawJsonlType: "assistant",
      };
      // A subagent's reply carries its parent's tool-use id and may be on
      // another model on purpose, so only the chat's own replies count.
      const message = payload["message"] as { model?: unknown } | null | undefined;
      return {
        ...state,
        reportedModel: payload["parent_tool_use_id"]
          ? state.reportedModel
          : reportedModelOf(message?.model, state.reportedModel),
        blocks: upsertBlock(state.blocks, block),
        activeTurn: null,
        lastStreamedTurnId: null,
        turnSeq,
        runStatus: "running",
        interactionState: "streaming",
      };
    }

    case "user": {
      const turnSeq = state.turnSeq + 1;
      const block: SessionContextSnapshotBlock = {
        id: `driven:turn:${turnSeq}`,
        type: "user-prompt",
        source: "observed",
        content: payload["message"] ?? payload,
        timestamp: new Date().toISOString(),
        turnIndex: turnSeq,
        rawJsonlType: "user",
      };
      return {
        ...state,
        blocks: upsertBlock(state.blocks, block),
        turnSeq,
        interactionState: "streaming",
      };
    }

    case "minsky_operator_input": {
      // The operator's own turn, synthesized by the host on send
      // (`driven-session-host.ts`'s DRIVEN_OPERATOR_INPUT_EVENT_TYPE) because
      // the child never echoes stdin back (mt#3372). Shaped into the same
      // Messages-API content-block form the `user` case above receives, so the
      // shared renderer needs no new branch.
      //
      // The frame carries its own `timestamp` — stamped when the host accepted
      // the send, not when this reducer ran. That distinction matters on the
      // replay path: a reload folds the whole event log at once, so a
      // fold-time clock would collapse every historical turn onto the reload
      // instant.
      const text = typeof payload["text"] === "string" ? payload["text"] : "";
      const turnSeq = state.turnSeq + 1;
      const block: SessionContextSnapshotBlock = {
        id: `${OPERATOR_BLOCK}${turnSeq}`,
        type: "user-prompt",
        source: "observed",
        content: { role: "user", content: [{ type: "text", text }] },
        timestamp:
          typeof payload["timestamp"] === "string"
            ? payload["timestamp"]
            : new Date().toISOString(),
        turnIndex: turnSeq,
        rawJsonlType: "user",
      };
      return {
        ...state,
        blocks: upsertBlock(state.blocks, block),
        turnSeq,
        // The reason a previous turn failed belongs to that turn.
        errorMessage: null,
        // So does a block that a late update opened after it.
        activeTurn: state.repliesEnded ? null : state.activeTurn,
        repliesEnded: false,
        // The operator just handed the turn to the assistant — the composer
        // stays closed until the terminal `result` reopens it, same as any
        // other in-flight turn.
        interactionState: "streaming",
      };
    }

    case "minsky_reply_ended": {
      return {
        ...state,
        activeTurn: null,
        errorMessage: typeof payload["error"] === "string" ? payload["error"] : null,
        interactionState: "awaiting-input",
      };
    }

    case "minsky_stop_failed":
      return { ...state, errorMessage: STOP_FAILED };

    case "minsky_input_taken":
      return { ...state, blocks: withoutKeptNote(state.blocks, payload["id"]) };

    case "minsky_input_kept":
    case "minsky_input_refused": {
      const turnSeq = state.turnSeq + 1;
      const kept = type === "minsky_input_kept";
      const label = kept ? "[Kept, goes out after this reply]" : "[Not sent]";
      const text = `${label} ${String(payload["text"] ?? "")}`;
      const block: SessionContextSnapshotBlock = {
        id: kept ? `${KEPT_BLOCK}${String(payload["id"])}` : `driven:turn:${turnSeq}`,
        type: "user-prompt",
        source: "observed",
        content: { role: "user", content: [{ type: "text", text }] },
        timestamp: new Date().toISOString(),
        turnIndex: turnSeq,
        rawJsonlType: "user",
      };
      const id = payload["id"];
      const before = kept || id === undefined ? state.blocks : withoutKeptNote(state.blocks, id);
      return { ...state, blocks: upsertBlock(before, block), turnSeq };
    }

    // Codex has no `system`/`init` frame. The transport names the conversation instead.
    case "minsky_acp_session_new":
    case "minsky_acp_session_resumed":
      return {
        ...state,
        harnessSessionId: conversationIdOf(payload, state),
        runStatus: state.runStatus === "connecting" ? "running" : state.runStatus,
      };

    case "minsky_acp_prompt_result": {
      const reason = payload["stopReason"];
      if (typeof reason !== "string") return state;
      const error = payload["error"];
      // The host counts the messages that still wait for a reply.
      const open = typeof payload["openTurns"] === "number" && payload["openTurns"] > 0;
      return {
        ...state,
        resultSummary: { subtype: reason, isError: reason === "refusal" || reason === "error" },
        errorMessage:
          typeof error === "string"
            ? error
            : reason === "refusal"
              ? "The agent refused this message."
              : null,
        interactionState: open ? "streaming" : "awaiting-input",
        repliesEnded: !open,
        activeTurn: null,
        lastStreamedTurnId: null,
      };
    }

    case "result": {
      const summary: DrivenSessionResultSummary = {
        subtype: typeof payload["subtype"] === "string" ? payload["subtype"] : undefined,
        isError: payload["is_error"] === true || payload["subtype"] === "error",
        totalCostUsd:
          typeof payload["total_cost_usd"] === "number" ? payload["total_cost_usd"] : undefined,
        durationMs: typeof payload["duration_ms"] === "number" ? payload["duration_ms"] : undefined,
        numTurns: typeof payload["num_turns"] === "number" ? payload["num_turns"] : undefined,
      };
      return {
        ...state,
        resultSummary: summary,
        interactionState: "awaiting-input",
        errorMessage: state.errorMessage === STOP_FAILED ? null : state.errorMessage,
      };
    }

    case "minsky_exit": {
      const status = payload["status"];
      return {
        ...state,
        harnessSessionId: conversationIdOf(payload, state),
        runStatus: status === "crashed" ? "crashed" : "exited",
        errorMessage: typeof payload["error"] === "string" ? payload["error"] : state.errorMessage,
        interactionState: "exited",
      };
    }

    case "minsky_error": {
      return {
        ...state,
        harnessSessionId: conversationIdOf(payload, state),
        runStatus: "crashed",
        errorMessage:
          typeof payload["message"] === "string" ? payload["message"] : "Driven session error",
        interactionState: "exited",
      };
    }

    // mt#3038 R1 delta #2 — the fourth terminal state. Emitted by
    // ../driven-session-ws.ts when the WS route attaches a client to a
    // persisted record that can never be resumed; renders read-only with
    // the reason, distinct from the "crashed" card (a crash MAY be resumable).
    case "minsky_unrecoverable": {
      return {
        ...state,
        runStatus: "unrecoverable",
        errorMessage:
          typeof payload["reason"] === "string" ? payload["reason"] : "Session unrecoverable",
        interactionState: "exited",
      };
    }

    default:
      // Unrecognized/future event type — tolerate defensively, no state change.
      return state;
  }
}
