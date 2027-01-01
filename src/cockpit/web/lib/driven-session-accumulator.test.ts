/**
 * Unit tests for the driven-session streaming-delta accumulation layer
 * (mt#2751, Rung 2B) — the pure reducer `foldDrivenSessionEvent`.
 *
 * Fixture event shapes mirror the real stream-json protocol as confirmed by
 * the mt#2751 spec and mt#2750's own `driven-session-host.test.ts` /
 * `driven-session-ws.test.ts` FakeClaudeProcess frames: `system`/`init`,
 * `stream_event` (Anthropic Messages-API streaming sub-events), complete
 * `assistant`/`user` messages, `result`, and the host's synthetic
 * `minsky_exit`/`minsky_error` terminal frames.
 *
 * Run via:
 *   bun run test:components
 */
import { describe, test, expect } from "bun:test";
import {
  allDrivenBlocks,
  createInitialDrivenAccumulatorState,
  foldDrivenSessionEvent,
  type DrivenAccumulatorState,
} from "./driven-session-accumulator";

/** The host's fourth terminal frame (mt#3038 R1 delta #2). */
const UNRECOVERABLE_EVENT_TYPE = "minsky_unrecoverable";
const SESSION_NEW = "minsky_acp_session_new";
const SESSION_RESUMED = "minsky_acp_session_resumed";

function fold(
  state: DrivenAccumulatorState,
  ...events: Record<string, unknown>[]
): DrivenAccumulatorState {
  return events.reduce((s, e) => foldDrivenSessionEvent(s, e), state);
}

/** Extract the plain-text content of the assistant turn block at `blockIndex`. */
function turnText(state: DrivenAccumulatorState, blockIndex: number): string {
  const block = state.blocks[blockIndex];
  const content =
    (block?.content as { content?: Array<{ type: string; text?: string }> })?.content ?? [];
  return content.find((c) => c.type === "text")?.text ?? "";
}

function messageStart() {
  return { type: "stream_event", event: { type: "message_start" } };
}
function contentBlockStart(
  index: number,
  blockType: "text" | "thinking" | "tool_use",
  extra: Record<string, unknown> = {}
) {
  return {
    type: "stream_event",
    event: { type: "content_block_start", index, content_block: { type: blockType, ...extra } },
  };
}
/**
 * Shared `content_block_delta` wrapper (mt#2751) — the specific per-block-kind
 * delta helpers below all route through this ONE literal occurrence to avoid
 * `custom/no-magic-string-duplication` (test-file-only rule) flagging repeated
 * `"content_block_delta"` string literals across the module.
 */
function contentBlockDelta(index: number, delta: Record<string, unknown>) {
  return { type: "stream_event", event: { type: "content_block_delta", index, delta } };
}
function textDelta(index: number, text: string) {
  return contentBlockDelta(index, { type: "text_delta", text });
}
function inputJsonDelta(index: number, partialJson: string) {
  return contentBlockDelta(index, { type: "input_json_delta", partial_json: partialJson });
}
function thinkingDelta(index: number, thinking: string) {
  return contentBlockDelta(index, { type: "thinking_delta", thinking });
}
function contentBlockStop(index: number) {
  return { type: "stream_event", event: { type: "content_block_stop", index } };
}
function messageStop() {
  return { type: "stream_event", event: { type: "message_stop" } };
}
function messageDelta() {
  // Carries top-level message changes (final stop_reason + cumulative usage);
  // arrives BEFORE message_stop while the turn is still open.
  return {
    type: "stream_event",
    event: {
      type: "message_delta",
      delta: { stop_reason: "end_turn" },
      usage: { output_tokens: 12 },
    },
  };
}

describe("foldDrivenSessionEvent — delta accumulation", () => {
  test("a delta sequence produces a growing block (text accumulates incrementally)", () => {
    let state = createInitialDrivenAccumulatorState();
    state = fold(state, messageStart(), contentBlockStart(0, "text"));
    expect(state.blocks).toHaveLength(1);
    expect(turnText(state, 0)).toBe("");

    state = foldDrivenSessionEvent(state, textDelta(0, "Hello"));
    expect(turnText(state, 0)).toBe("Hello");
    expect(state.blocks).toHaveLength(1); // same block, updated in place — not a second block.

    state = foldDrivenSessionEvent(state, textDelta(0, ", world"));
    expect(turnText(state, 0)).toBe("Hello, world");

    state = fold(state, contentBlockStop(0), messageStop());
    expect(turnText(state, 0)).toBe("Hello, world");
    expect(state.blocks).toHaveLength(1);
  });

  test("token-granular growth: feeding deltas one at a time grows the visible text incrementally, not only on turn end", () => {
    let state = createInitialDrivenAccumulatorState();
    state = fold(state, messageStart(), contentBlockStart(0, "text"));

    const tokens = ["The", " quick", " brown", " fox"];
    const seen: string[] = [];
    for (const tok of tokens) {
      state = foldDrivenSessionEvent(state, textDelta(0, tok));
      seen.push(turnText(state, 0));
    }

    // Each successive fold grew the SAME block's text — visible before the turn completes.
    expect(seen).toEqual(["The", "The quick", "The quick brown", "The quick brown fox"]);
    // Not yet finalized — activeTurn is still open (no message_stop yet).
    expect(state.activeTurn).not.toBeNull();
  });

  test("message_delta does NOT terminate the turn — only message_stop does (mt#2751 R1)", () => {
    // Per the Anthropic Messages streaming protocol, message_delta (final
    // stop_reason + usage) arrives BEFORE message_stop while the turn is open.
    // Treating it as terminating cleared activeTurn one event early and could
    // fragment content streamed between message_delta and message_stop.
    let state = createInitialDrivenAccumulatorState();
    state = fold(state, messageStart(), contentBlockStart(0, "text"), textDelta(0, "before delta"));
    expect(state.activeTurn).not.toBeNull();

    // message_delta must leave the turn OPEN.
    state = foldDrivenSessionEvent(state, messageDelta());
    expect(state.activeTurn).not.toBeNull();

    // Content still streaming after message_delta lands in the SAME block, not a
    // fragment / new block.
    state = foldDrivenSessionEvent(state, textDelta(0, " — after delta"));
    expect(turnText(state, 0)).toBe("before delta — after delta");
    expect(state.blocks).toHaveLength(1);

    // message_stop is the sole terminator — now the turn closes.
    state = fold(state, contentBlockStop(0), messageStop());
    expect(state.activeTurn).toBeNull();
    expect(turnText(state, 0)).toBe("before delta — after delta");
    expect(state.blocks).toHaveLength(1);
  });

  test("interleaved tool-use renders as its own content element, distinct from the text element", () => {
    let state = createInitialDrivenAccumulatorState();
    state = fold(
      state,
      messageStart(),
      contentBlockStart(0, "text"),
      textDelta(0, "Let me check that."),
      contentBlockStop(0),
      contentBlockStart(1, "tool_use", { id: "toolu_1", name: "mcp__minsky__tasks_get" }),
      inputJsonDelta(1, '{"taskId":'),
      inputJsonDelta(1, '"mt#2751"}'),
      contentBlockStop(1),
      messageStop()
    );

    expect(state.blocks).toHaveLength(1); // one turn, two interleaved content elements.
    const content = (state.blocks[0]?.content as { content: Array<Record<string, unknown>> })
      .content;
    expect(content).toHaveLength(2);
    expect(content[0]).toMatchObject({ type: "text", text: "Let me check that." });
    expect(content[1]).toMatchObject({
      type: "tool_use",
      id: "toolu_1",
      name: "mcp__minsky__tasks_get",
      input: { taskId: "mt#2751" },
    });
  });

  test("a completed turn finalizes — subsequent complete `assistant` event replaces the streamed block (same id), not a duplicate", () => {
    let state = createInitialDrivenAccumulatorState();
    state = fold(
      state,
      messageStart(),
      contentBlockStart(0, "text"),
      textDelta(0, "partial"),
      messageStop()
    );
    expect(state.blocks).toHaveLength(1);
    const streamedId = state.blocks[0]?.id;
    if (!streamedId) throw new Error("expected a streamed block with an id");

    state = foldDrivenSessionEvent(state, {
      type: "assistant",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "final, authoritative text" }],
      },
    });

    expect(state.blocks).toHaveLength(1); // replaced in place, not appended.
    expect(state.blocks[0]?.id).toBe(streamedId);
    expect(turnText(state, 0)).toBe("final, authoritative text");
  });

  test("a complete `assistant` event with no preceding stream_event appends a fresh block (fixture/no-partial-messages path)", () => {
    let state = createInitialDrivenAccumulatorState();
    state = foldDrivenSessionEvent(state, {
      type: "assistant",
      message: { role: "assistant", content: [{ type: "text", text: "hi" }] },
    });
    expect(state.blocks).toHaveLength(1);
    expect(state.blocks[0]?.rawJsonlType).toBe("assistant");
    expect(turnText(state, 0)).toBe("hi");
  });

  test("thinking content marks the turn assistant-thinking", () => {
    let state = createInitialDrivenAccumulatorState();
    state = fold(
      state,
      messageStart(),
      contentBlockStart(0, "thinking"),
      thinkingDelta(0, "pondering"),
      contentBlockStop(0),
      messageStop()
    );
    expect(state.blocks[0]?.type).toBe("assistant-thinking");
  });

  test("unknown/future event types are tolerated (defensive parse) — state passes through unchanged", () => {
    let state = createInitialDrivenAccumulatorState();
    const before = state;
    state = foldDrivenSessionEvent(state, {
      type: "some_future_event_type_not_yet_documented",
      weird: true,
    });
    expect(state).toBe(before); // literally unchanged (same reference) — a true no-op.
    expect(state.blocks).toHaveLength(0);
  });

  test("unknown stream_event sub-type is tolerated without throwing", () => {
    let state = createInitialDrivenAccumulatorState();
    expect(() => {
      state = foldDrivenSessionEvent(state, {
        type: "stream_event",
        event: { type: "some_future_stream_subevent" },
      });
    }).not.toThrow();
    expect(state.blocks).toHaveLength(0);
  });

  test("a delta with no matching content_block_start is dropped, not thrown", () => {
    let state = createInitialDrivenAccumulatorState();
    state = fold(state, messageStart());
    expect(() => {
      state = foldDrivenSessionEvent(state, textDelta(0, "orphaned"));
    }).not.toThrow();
    expect(state.blocks).toHaveLength(0);
  });
});

describe("foldDrivenSessionEvent — session lifecycle", () => {
  test("system/init records the harness session id and moves runStatus to running", () => {
    let state = createInitialDrivenAccumulatorState();
    expect(state.runStatus).toBe("connecting");
    state = foldDrivenSessionEvent(state, {
      type: "system",
      subtype: "init",
      session_id: "harness-abc-123",
    });
    expect(state.harnessSessionId).toBe("harness-abc-123");
    expect(state.runStatus).toBe("running");
  });

  test("a `user` tool-result message is its own top-level block, appended (not merged into the assistant turn)", () => {
    let state = createInitialDrivenAccumulatorState();
    state = foldDrivenSessionEvent(state, {
      type: "assistant",
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id: "toolu_1", name: "X", input: {} }],
      },
    });
    state = foldDrivenSessionEvent(state, {
      type: "user",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "ok" }],
      },
    });
    expect(state.blocks).toHaveLength(2);
    expect(state.blocks[1]?.rawJsonlType).toBe("user");
  });

  test("`result` sets resultSummary and interactionState back to awaiting-input, without adding a block", () => {
    let state = createInitialDrivenAccumulatorState();
    state = foldDrivenSessionEvent(state, {
      type: "assistant",
      message: { role: "assistant", content: [{ type: "text", text: "hi" }] },
    });
    expect(state.interactionState).toBe("streaming");

    state = foldDrivenSessionEvent(state, {
      type: "result",
      subtype: "success",
      total_cost_usd: 0.0123,
      duration_ms: 4200,
      num_turns: 1,
    });
    expect(state.blocks).toHaveLength(1); // result is not a conversation block.
    expect(state.interactionState).toBe("awaiting-input");
    expect(state.resultSummary).toEqual({
      subtype: "success",
      isError: false,
      totalCostUsd: 0.0123,
      durationMs: 4200,
      numTurns: 1,
    });
  });

  test("minsky_exit with status 'exited' sets runStatus exited and interactionState exited", () => {
    let state = createInitialDrivenAccumulatorState();
    state = foldDrivenSessionEvent(state, {
      type: "minsky_exit",
      code: 0,
      signal: null,
      status: "exited",
    });
    expect(state.runStatus).toBe("exited");
    expect(state.interactionState).toBe("exited");
  });

  test("minsky_exit with status 'crashed' (kill mid-stream) surfaces as crashed with the error message — this is the 'view surfaces the exit rather than freezing' acceptance test", () => {
    let state = createInitialDrivenAccumulatorState();
    state = fold(
      state,
      { type: "system", subtype: "init", session_id: "h-1" },
      {
        type: "assistant",
        message: { role: "assistant", content: [{ type: "text", text: "working..." }] },
      }
    );
    expect(state.runStatus).toBe("running");

    state = foldDrivenSessionEvent(state, {
      type: "minsky_exit",
      code: null,
      signal: "SIGTERM",
      status: "crashed",
      error: "claude exited with code=null signal=SIGTERM",
    });
    expect(state.runStatus).toBe("crashed");
    expect(state.errorMessage).toContain("SIGTERM");
    expect(state.interactionState).toBe("exited");
  });

  test("minsky_error sets runStatus crashed with a readable message", () => {
    let state = createInitialDrivenAccumulatorState();
    state = foldDrivenSessionEvent(state, {
      type: "minsky_error",
      message: "Failed to start claude: ENOENT",
    });
    expect(state.runStatus).toBe("crashed");
    expect(state.errorMessage).toBe("Failed to start claude: ENOENT");
  });

  // mt#3038 R1 delta #2 — the fourth terminal state.
  test("minsky_unrecoverable sets runStatus unrecoverable with the reason as errorMessage", () => {
    let state = createInitialDrivenAccumulatorState();
    state = foldDrivenSessionEvent(state, {
      type: UNRECOVERABLE_EVENT_TYPE,
      reason: "deleted cwd",
    });
    expect(state.runStatus).toBe("unrecoverable");
    expect(state.errorMessage).toBe("deleted cwd");
    expect(state.interactionState).toBe("exited");
  });

  // mt#3397 acceptance test 5 — the originating incident rendered the crash
  // card reading "Failed to start claude: ENOENT", which sent the operator to
  // look at their PATH for what was actually a deleted workspace. The same
  // situation must now arrive as the read-only unrecoverable state, carrying a
  // message that names the DIRECTORY.
  test("a deleted-workspace session renders unrecoverable naming the path — never the crash card", () => {
    let state = createInitialDrivenAccumulatorState();
    state = foldDrivenSessionEvent(state, {
      type: UNRECOVERABLE_EVENT_TYPE,
      reason:
        "deleted cwd — the workspace directory /home/u/.local/state/minsky/sessions/a56fb32f " +
        "no longer exists, so this conversation cannot be resumed in place (its transcript is unaffected)",
    });
    expect(state.runStatus).toBe("unrecoverable");
    expect(state.runStatus).not.toBe("crashed");
    expect(state.errorMessage).toContain("sessions/a56fb32f");
    expect(state.errorMessage).not.toContain("Failed to start claude");
  });

  test("minsky_unrecoverable falls back to a default message when reason is missing", () => {
    let state = createInitialDrivenAccumulatorState();
    state = foldDrivenSessionEvent(state, { type: UNRECOVERABLE_EVENT_TYPE });
    expect(state.runStatus).toBe("unrecoverable");
    expect(state.errorMessage).toBe("Session unrecoverable");
  });
});

describe("foldDrivenSessionEvent — operator input (mt#3372)", () => {
  const OPERATOR_INPUT = "minsky_operator_input";
  const SENT_AT = "2026-07-30T18:34:29.961Z";

  function operatorInput(text: string, timestamp?: string) {
    return timestamp === undefined
      ? { type: OPERATOR_INPUT, text }
      : { type: OPERATOR_INPUT, text, timestamp };
  }

  test("renders the operator's message as a user turn", () => {
    const state = fold(createInitialDrivenAccumulatorState(), operatorInput("plan mt#3372"));

    expect(state.blocks).toHaveLength(1);
    const block = state.blocks[0];
    expect(block?.rawJsonlType).toBe("user");
    expect(block?.type).toBe("user-prompt");
    expect(turnText(state, 0)).toBe("plan mt#3372");
  });

  test("keeps the operator turn ahead of the assistant reply it prompted", () => {
    let state = fold(createInitialDrivenAccumulatorState(), operatorInput("first question"));
    state = fold(state, messageStart(), contentBlockStart(0, "text"), textDelta(0, "an answer"));

    expect(state.blocks.map((b) => b.rawJsonlType)).toEqual(["user", "assistant"]);
    expect(turnText(state, 0)).toBe("first question");
    expect(turnText(state, 1)).toBe("an answer");
  });

  test("a follow-up operator turn is ordered after the assistant block preceding it", () => {
    let state = fold(
      createInitialDrivenAccumulatorState(),
      messageStart(),
      contentBlockStart(0, "text"),
      textDelta(0, "an answer"),
      messageStop()
    );
    state = fold(state, operatorInput("a follow-up"));

    expect(state.blocks.map((b) => b.rawJsonlType)).toEqual(["assistant", "user"]);
    expect(turnText(state, 1)).toBe("a follow-up");
  });

  test("two operator turns in one session are distinct blocks, not one overwritten block", () => {
    let state = fold(createInitialDrivenAccumulatorState(), operatorInput("first"));
    state = fold(state, operatorInput("second"));

    expect(state.blocks).toHaveLength(2);
    expect(state.blocks[0]?.id).not.toBe(state.blocks[1]?.id);
    expect([turnText(state, 0), turnText(state, 1)]).toEqual(["first", "second"]);
  });

  test("uses the frame's own send-time timestamp, not the fold-time clock", () => {
    // The replay path folds the whole event log at once on reload; a fold-time
    // clock would stamp every historical turn with the reload instant.
    const state = fold(
      createInitialDrivenAccumulatorState(),
      operatorInput("sent earlier", SENT_AT)
    );

    expect(state.blocks[0]?.timestamp).toBe(SENT_AT);
  });

  test("falls back to a synthesized timestamp when the frame carries none", () => {
    const state = fold(createInitialDrivenAccumulatorState(), operatorInput("no timestamp"));

    expect(typeof state.blocks[0]?.timestamp).toBe("string");
    expect(state.blocks[0]?.timestamp.length ?? 0).toBeGreaterThan(0);
  });

  test("closes the composer until the turn's terminal result reopens it", () => {
    let state = fold(createInitialDrivenAccumulatorState(), operatorInput("go"));
    expect(state.interactionState).toBe("streaming");

    state = fold(state, { type: "result", subtype: "success" });
    expect(state.interactionState).toBe("awaiting-input");
  });
});

/**
 * History replay (mt#3453) — the `minsky_history` frame and the ordering
 * guarantee that makes it safe to deliver asynchronously.
 */
describe("minsky_history replay (mt#3453)", () => {
  const historyBlock = (n: number) => ({
    id: `conv:replay:${n}`,
    type: "user-message",
    source: "observed",
    content: { role: "user", content: `old-${n}` },
    timestamp: "2026-07-30T00:00:00.000Z",
    rawJsonlType: "user",
  });

  test("seeds history blocks from the frame", () => {
    const state = fold(createInitialDrivenAccumulatorState(), {
      type: "minsky_history",
      blocks: [historyBlock(0), historyBlock(1)],
    });
    expect(state.historyBlocks).toHaveLength(2);
    // History is held apart from the live list, not appended into it.
    expect(state.blocks).toHaveLength(0);
  });

  test("allDrivenBlocks renders history BEFORE live turns", () => {
    let state = fold(createInitialDrivenAccumulatorState(), {
      type: "minsky_history",
      blocks: [historyBlock(0)],
    });
    state = fold(state, {
      type: "assistant",
      message: { content: [{ type: "text", text: "new" }] },
    });

    const all = allDrivenBlocks(state);
    expect(all).toHaveLength(2);
    expect(all[0]?.id).toBe("conv:replay:0");
    expect(all[1]?.id).not.toContain(":replay:");
  });

  // The frame is produced by an async transcript read, so it can land AFTER the
  // first live turns. Holding it in a separate slot is what makes the rendered
  // order independent of arrival order — appending on arrival would splice old
  // history into the middle of the live stream.
  test("history arriving AFTER live turns still renders first", () => {
    let state = fold(createInitialDrivenAccumulatorState(), {
      type: "assistant",
      message: { content: [{ type: "text", text: "new" }] },
    });
    state = fold(state, { type: "minsky_history", blocks: [historyBlock(0)] });

    const all = allDrivenBlocks(state);
    expect(all[0]?.id).toBe("conv:replay:0");
    expect(all).toHaveLength(2);
  });

  test("a second history frame replaces rather than doubling", () => {
    let state = fold(createInitialDrivenAccumulatorState(), {
      type: "minsky_history",
      blocks: [historyBlock(0), historyBlock(1)],
    });
    state = fold(state, { type: "minsky_history", blocks: [historyBlock(0)] });
    expect(state.historyBlocks).toHaveLength(1);
  });

  test("a malformed history frame is ignored rather than crashing the fold", () => {
    const base = createInitialDrivenAccumulatorState();
    expect(fold(base, { type: "minsky_history" }).historyBlocks).toHaveLength(0);
    expect(fold(base, { type: "minsky_history", blocks: "nope" }).historyBlocks).toHaveLength(0);
  });

  test("with no history, allDrivenBlocks returns the live list unchanged", () => {
    const state = fold(createInitialDrivenAccumulatorState(), {
      type: "assistant",
      message: { content: [{ type: "text", text: "only-live" }] },
    });
    expect(allDrivenBlocks(state)).toBe(state.blocks);
  });
});

describe("foldDrivenSessionEvent — the model the run reports (mt#5990)", () => {
  const fold = (...events: Array<Record<string, unknown>>) =>
    events.reduce(foldDrivenSessionEvent, createInitialDrivenAccumulatorState());
  const init = { type: "system", subtype: "init", session_id: "h1", model: "claude-opus-5-6" };
  const reply = (model: string, parent: string | null = null) => ({
    type: "assistant",
    parent_tool_use_id: parent,
    message: { role: "assistant", model, content: [{ type: "text", text: "ok" }] },
  });

  test("takes it from init, then from each reply of the chat itself", () => {
    expect(fold(init).reportedModel).toBe("claude-opus-5-6");
    expect(fold(init, reply("claude-opus-5-5")).reportedModel).toBe("claude-opus-5-5");
  });

  test("ignores a subagent's reply and a synthetic retry turn", () => {
    expect(fold(init, reply("claude-haiku-5-5", "toolu_1")).reportedModel).toBe("claude-opus-5-6");
    expect(fold(init, reply("<synthetic>")).reportedModel).toBe("claude-opus-5-6");
  });
});

// ---------------------------------------------------------------------------
// Codex over ACP (mt#6900): raw session/update payloads and the host's own frames
// ---------------------------------------------------------------------------

const acpText = (text: string, messageId?: string) => ({
  sessionUpdate: "agent_message_chunk",
  content: { type: "text", text },
  ...(messageId ? { messageId } : {}),
});
const acpResult = (stopReason: string, error?: string) => ({
  type: "minsky_acp_prompt_result",
  stopReason,
  ...(error ? { error } : {}),
});
const operator = (text: string) => ({ type: "minsky_operator_input", text });
const TOOL_UPDATE = "tool_call_update";
const contents = (state: DrivenAccumulatorState) =>
  state.blocks.map((block) => (block.content as { content: unknown }).content);

describe("ACP drives", () => {
  test.each([SESSION_NEW, SESSION_RESUMED])(
    "%s names the conversation, so a crash keeps the transcript",
    (type) => {
      const state = fold(
        createInitialDrivenAccumulatorState(),
        { type, sessionId: "codex-1" },
        operator("hi"),
        acpText("hello"),
        { type: "minsky_error", message: "sign-in changed" }
      );
      expect(state.harnessSessionId).toBe("codex-1");
      expect(state.runStatus).toBe("crashed");
      expect(state.blocks).toHaveLength(2);
      expect(fold(createInitialDrivenAccumulatorState(), { type, sessionId: "x" }).runStatus).toBe(
        "running"
      );
    }
  );

  test("a failed prompt shows its reason, reopens the composer and keeps the next reply apart", () => {
    const failed = fold(
      createInitialDrivenAccumulatorState(),
      operator("one"),
      acpText("partial"),
      acpResult("error", "Codex could not finish this reply.")
    );
    expect(failed.interactionState).toBe("awaiting-input");
    expect(failed.resultSummary).toEqual({ subtype: "error", isError: true });
    expect(failed.errorMessage).toBe("Codex could not finish this reply.");
    const next = fold(failed, operator("two"));
    expect(next.errorMessage).toBeNull();
    const done = fold(next, acpText("answer"), acpResult("end_turn"));
    expect(contents(done)).toEqual([
      [{ type: "text", text: "one" }],
      [{ type: "text", text: "partial" }],
      [{ type: "text", text: "two" }],
      [{ type: "text", text: "answer" }],
    ]);
  });

  test("tool activity stays between the messages around it", () => {
    const state = fold(
      createInitialDrivenAccumulatorState(),
      operator("check"),
      acpText("I'll check ", "m1"),
      acpText("the file.", "m1"),
      acpText("One moment.", "m2"),
      {
        sessionUpdate: "tool_call",
        toolCallId: "t1",
        title: "cat a.txt",
        kind: "execute",
        status: "in_progress",
        rawInput: { command: "cat a.txt" },
      },
      { sessionUpdate: TOOL_UPDATE, toolCallId: "t1", status: "in_progress" },
      {
        sessionUpdate: TOOL_UPDATE,
        toolCallId: "t1",
        status: "failed",
        rawOutput: { formatted_output: "no such file", exit_code: 1 },
      },
      acpText("Done.", "m3"),
      acpResult("end_turn")
    );
    expect(contents(state)).toEqual([
      [{ type: "text", text: "check" }],
      [
        { type: "text", text: "I'll check the file." },
        { type: "text", text: "One moment." },
        { type: "tool_use", id: "t1", name: "cat a.txt", input: { command: "cat a.txt" } },
      ],
      [{ type: "tool_result", tool_use_id: "t1", content: "no such file", is_error: true }],
      [{ type: "text", text: "Done." }],
    ]);
    // A repeated or late tool update adds nothing and does not reopen the turn.
    const late = fold(state, {
      sessionUpdate: TOOL_UPDATE,
      toolCallId: "t1",
      status: "completed",
    });
    expect(late.blocks).toHaveLength(state.blocks.length);
    expect(late.interactionState).toBe("awaiting-input");
  });
});

describe("ACP updates after a reply has ended", () => {
  const open = [{ type: SESSION_NEW, sessionId: "codex-1" }, operator("one")];
  const ended = (openTurns: number) => ({ ...acpResult("end_turn"), openTurns });
  const lateTool = { sessionUpdate: "tool_call", toolCallId: "late", title: "ls" };

  // Codex reports an error that follows the reply as one more piece of text.
  test.each([
    ["text", acpText("late error")],
    ["a tool call", lateTool],
  ])("late %s is shown, and the drive still waits for the operator", (_name, late) => {
    const state = fold(
      createInitialDrivenAccumulatorState(),
      ...open,
      acpText("answer"),
      ended(0),
      late
    );
    expect(state.blocks).toHaveLength(3);
    expect(state.interactionState).toBe("awaiting-input");
    // The next reply does not continue the late block above the new message.
    const next = fold(state, operator("two"), acpText("second"));
    expect(next.interactionState).toBe("streaming");
    expect(contents(next).slice(-2)).toEqual([
      [{ type: "text", text: "two" }],
      [{ type: "text", text: "second" }],
    ]);
  });

  test("a reply is still expected while another message is open", () => {
    const state = fold(createInitialDrivenAccumulatorState(), ...open, operator("two"), ended(1));
    expect(state.interactionState).toBe("streaming");
    expect(fold(state, acpText("second"), ended(0)).interactionState).toBe("awaiting-input");
  });

  test("a reply that no shown message asked for still counts as one", () => {
    // After a resume the host can send a notice that the view does not show as a message.
    const resumed = { type: SESSION_RESUMED, sessionId: "codex-1" };
    const state = fold(createInitialDrivenAccumulatorState(), resumed, acpText("continuing"));
    expect(state.interactionState).toBe("streaming");
  });
});

describe("ACP frames after a drive has ended", () => {
  const terminal: Record<string, Record<string, unknown>> = {
    minsky_error: { type: "minsky_error", message: "why it ended" },
    "minsky_exit (crashed)": { type: "minsky_exit", status: "crashed", error: "why it ended" },
    "minsky_exit (exited)": { type: "minsky_exit", status: "exited" },
    minsky_unrecoverable: { type: "minsky_unrecoverable", reason: "why it ended" },
  };
  const late: Record<string, Record<string, unknown>> = {
    text: acpText("late"),
    "a tool call": { sessionUpdate: "tool_call", toolCallId: "new", title: "ls" },
    "a finished tool call": {
      sessionUpdate: "tool_call",
      toolCallId: "new",
      title: "ls",
      status: "completed",
    },
    "a tool result": { sessionUpdate: TOOL_UPDATE, toolCallId: "open", status: "completed" },
    "other metadata": { sessionUpdate: "session_info_update", title: "x" },
    "a new conversation": { type: SESSION_NEW, sessionId: "codex-1" },
    "a resumed conversation": { type: SESSION_RESUMED, sessionId: "codex-1" },
    "a reply's end": acpResult("end_turn"),
    "a failed reply's end": acpResult("error", "another reason"),
    "one of several ends": { ...acpResult("end_turn"), openTurns: 1 },
  };
  const table = Object.keys(terminal).flatMap((end) =>
    Object.keys(late).map((kind) => [end, kind])
  );

  test.each(table)("after %s, %s leaves the drive ended", (end, kind) => {
    const ended = fold(
      createInitialDrivenAccumulatorState(),
      operator("go"),
      acpText("working"),
      { sessionUpdate: "tool_call", toolCallId: "open", title: "cat" },
      terminal[end] ?? {}
    );
    const after = fold(ended, late[kind] ?? {});
    const status = (s: DrivenAccumulatorState) => [s.runStatus, s.interactionState, s.errorMessage];
    expect(status(after)).toEqual(status(ended));
    // What did arrive is still shown.
    if (kind === "text") expect(JSON.stringify(after.blocks)).toContain("late");
    // The next reply's text cannot reopen it either.
    expect(status(fold(after, acpText("more")))).toEqual(status(ended));
  });
});

test("a Codex file edit names its files", () => {
  // codex-acp sends an edit as diff items, without rawInput, and ends it without any content.
  const state = fold(
    createInitialDrivenAccumulatorState(),
    {
      sessionUpdate: "tool_call",
      toolCallId: "edit",
      title: "Editing files",
      kind: "edit",
      content: [
        { type: "diff", path: "/w/a.ts", oldText: "a", newText: "b" },
        { type: "diff", path: "/w/b.ts", oldText: null, newText: "c" },
      ],
    },
    { sessionUpdate: TOOL_UPDATE, toolCallId: "edit", status: "completed" }
  );
  expect(contents(state)[0]).toEqual([
    {
      type: "tool_use",
      id: "edit",
      name: "Editing files",
      input: { files: ["/w/a.ts", "/w/b.ts"] },
    },
  ]);
});

test("a message that could not be delivered stays on the page, marked as not sent", () => {
  const crashed = fold(createInitialDrivenAccumulatorState(), {
    type: "minsky_error",
    message: "sign-in changed",
  });
  const state = fold(crashed, { type: "minsky_input_refused", text: "my long message" });
  expect(contents(state)).toEqual([[{ type: "text", text: "[Not sent] my long message" }]]);
  expect(state.blocks[0]?.type).toBe("user-prompt");
  expect([state.runStatus, state.interactionState]).toEqual(["crashed", "exited"]);
  expect(state.errorMessage).toBe("sign-in changed");
});
