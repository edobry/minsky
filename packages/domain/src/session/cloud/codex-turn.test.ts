import { describe, expect, test } from "bun:test";
import {
  createCodexTurnReader,
  notSubmittedEvidence,
  type CodexTurnIssue,
  type CodexTurnReader,
} from "./codex-turn";

const THREAD = "11111111-1111-4111-8111-111111111111";
const OTHER_THREAD = "22222222-2222-4222-8222-222222222222";
const TURN = "turn-104";
const SECRET = "raw-provider-text";

const UNCONFIRMED = "interrupted_unconfirmed";
const INVALID_SEQUENCE: CodexTurnIssue = "invalid_sequence";
const MISSING_TERMINAL: CodexTurnIssue = "missing_terminal";
const CONFLICTING_TERMINAL: CodexTurnIssue = "conflicting_terminal";
const CONTRADICTORY_EXIT: CodexTurnIssue = "contradictory_exit";
const MALFORMED_EVENT: CodexTurnIssue = "malformed_event";
const THREAD_MISMATCH: CodexTurnIssue = "thread_mismatch";
const TURN_MISMATCH: CodexTurnIssue = "turn_mismatch";

const threadStarted = (id: string = THREAD) => ({ type: "thread.started", thread_id: id });
const turnStarted = { type: "turn.started" };
const itemCompleted = { type: "item.completed", item: { type: "agent_message", text: SECRET } };
const turnCompleted = {
  type: "turn.completed",
  usage: { input_tokens: 10, cached_input_tokens: 4, output_tokens: 2 },
};
const turnFailed = { type: "turn.failed", error: { message: SECRET } };
const errorEvent = { type: "error", message: SECRET };

const jsonl = (...events: object[]) => events.map((e) => `${JSON.stringify(e)}\n`).join("");
const bytes = (text: string) => new TextEncoder().encode(text);

function run(text: string, exitCode: number | null = 0, expectedConversationId?: string) {
  const reader = createCodexTurnReader({ expectedConversationId });
  reader.push(bytes(text));
  return reader.finish({ kind: "exited", exitCode });
}

const happy = [threadStarted(), turnStarted, itemCompleted, turnCompleted];

describe("Codex turn reader", () => {
  // Codex exec 0.179 serializes configuration warnings as completed error items,
  // including before the first turn. Ordinary items still require an active turn.
  const warning = {
    type: "item.completed",
    item: { id: "item_0", type: "error", message: SECRET, severity: "warning" },
  };
  test("a startup warning preserves the observed Cloud turn", () => {
    const result = run(jsonl(threadStarted(), warning, turnStarted, itemCompleted, turnCompleted));
    expect(result.outcome).toBe("completed");
    expect(result.issues).toEqual([]);
    expect(result.turnStarted).toBe(true);
    expect(result.conversationId).toBe(THREAD);
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  test("a configuration warning alone confirms neither start nor completion", () => {
    const result = run(jsonl(threadStarted(), warning), 1);
    expect(result.outcome).toBe(UNCONFIRMED);
    expect(result.turnStarted).toBe(false);
    expect(result.issues).toEqual([MISSING_TERMINAL]);
  });

  test.each<[string, object[]]>([
    [
      "without explicit warning severity",
      [
        threadStarted(),
        { type: "item.completed", item: { id: "item_0", type: "error", message: SECRET } },
        turnStarted,
        turnCompleted,
      ],
    ],
    ["before thread.started", [warning, threadStarted(), turnStarted, turnCompleted]],
    [
      "carrying a turn_id",
      [threadStarted(), { ...warning, turn_id: TURN }, turnStarted, turnCompleted],
    ],
  ])("an early item %s still needs a started turn", (_name, events) => {
    const result = run(jsonl(...events));
    expect(result.outcome).toBe(UNCONFIRMED);
    expect(result.issues).toContain(INVALID_SEQUENCE);
  });

  test("keeps the provider turn id only when the stream supplies it", () => {
    const start = { ...turnStarted, turn_id: TURN };
    const complete = { ...turnCompleted, turn_id: TURN };
    expect(run(jsonl(threadStarted(), start, turnCompleted)).providerTurnId).toBe(TURN);
    expect(run(jsonl(threadStarted(), turnStarted, complete)).providerTurnId).toBe(TURN);
    expect(run(jsonl(...happy)).providerTurnId).toBeUndefined();
    const unrelated = { ...itemCompleted, turn_id: TURN };
    expect(
      run(jsonl(threadStarted(), turnStarted, unrelated, turnCompleted)).providerTurnId
    ).toBeUndefined();
  });

  test.each<[string, object, number]>([
    ["turn.completed", { ...turnCompleted, turn_id: "older-turn" }, 0],
    ["turn.failed", { ...turnFailed, turn_id: "older-turn" }, 1],
    ["error", { ...errorEvent, turn_id: "older-turn" }, 1],
  ])(
    "does not accept a late %s event from another turn on the same conversation",
    (_n, late, code) => {
      const evidence = run(jsonl(threadStarted(), { ...turnStarted, turn_id: TURN }, late), code);
      expect(evidence.outcome).toBe(UNCONFIRMED);
      expect(evidence.providerTurnId).toBe(TURN);
      expect(evidence.issues).toContain(TURN_MISMATCH);
      expect(evidence.usage).toBeUndefined();
    }
  );

  test("a terminal event for a different thread cannot complete this turn", () => {
    const evidence = run(
      jsonl(threadStarted(), turnStarted, { ...turnCompleted, thread_id: OTHER_THREAD })
    );
    expect(evidence.outcome).toBe(UNCONFIRMED);
    expect(evidence.issues).toContain(THREAD_MISMATCH);
    expect(evidence.usage).toBeUndefined();
  });

  test.each<[string, object[], number]>([
    [
      "on turn.started",
      [threadStarted(), { ...turnStarted, turn_id: `raw event detail\n${SECRET}` }, turnCompleted],
      0,
    ],
    [
      "on error",
      [threadStarted(), turnStarted, { ...errorEvent, turn_id: `raw event detail\n${SECRET}` }],
      1,
    ],
  ])("an invalid turn identity %s does not enter the result", (_name, events, code) => {
    const evidence = run(jsonl(...events), code);
    expect(evidence.outcome).toBe(UNCONFIRMED);
    expect(evidence.issues).toContain(MALFORMED_EVENT);
    expect(JSON.stringify(evidence)).not.toContain(SECRET);
  });

  test.each<[string, object[], number | null]>([
    ["unknown exit after error", [errorEvent], null],
    ["empty provider error", [{ type: "error" }], 1],
    ["missing failure details", [threadStarted(), turnStarted, { type: "turn.failed" }], 1],
    ["late progress", [...happy, { type: "item.started" }], 0],
    ["early progress", [{ type: "item.updated" }, ...happy], 0],
  ])("keeps %s unconfirmed", (_name, events, code) => {
    const evidence = run(jsonl(...events), code);
    expect(evidence.outcome).toBe(UNCONFIRMED);
    expect(evidence.issues.length).toBeGreaterThan(0);
  });

  test("reports completion with typed evidence only", () => {
    const evidence = run(jsonl(...happy));

    expect(evidence).toEqual({
      outcome: "completed",
      conversationId: THREAD,
      turnStarted: true,
      exitCode: 0,
      usage: { inputTokens: 10, cachedInputTokens: 4, outputTokens: 2 },
      issues: [],
    });
    expect(JSON.stringify(evidence)).not.toContain(SECRET);
  });

  test("parses split UTF-8, split lines and a final line without newline", () => {
    const item = { type: "item.completed", item: { text: "héllo 🌍" } };
    const all = bytes(jsonl(threadStarted(), turnStarted, item, turnCompleted).trimEnd());
    const reader = createCodexTurnReader({});
    for (const byte of all) reader.push(Uint8Array.of(byte));

    const evidence = reader.finish({ kind: "exited", exitCode: 0 });

    expect(evidence.outcome).toBe("completed");
    expect(evidence.issues).toEqual([]);
  });

  test("sends the conversation identity and start as soon as each line arrives", () => {
    const seen: string[] = [];
    const reader = createCodexTurnReader({
      onConversation: (id) => seen.push(id),
      onStarted: () => seen.push("started"),
    });

    reader.push(bytes(jsonl(threadStarted())));
    expect(seen).toEqual([THREAD]);
    reader.push(bytes(jsonl(turnStarted)));
    expect(seen).toEqual([THREAD, "started"]);
  });

  test("ignores event types it does not use", () => {
    const evidence = run(
      jsonl(threadStarted(), turnStarted, { type: "item.started" }, turnCompleted)
    );

    expect(evidence.outcome).toBe("completed");
  });

  test.each<[string, object[], string | undefined]>([
    ["without a thread", [turnFailed], undefined],
    ["without a turn start", [threadStarted(), turnFailed], THREAD],
    ["with an uncorrelated ID", [threadStarted(), { ...turnFailed, turn_id: TURN }], THREAD],
  ])("keeps a failure %s unconfirmed", (_name, events, conversationId) => {
    const evidence = run(jsonl(...events), 1);

    expect(evidence.outcome).toBe(UNCONFIRMED);
    expect(evidence.issues).toContain(INVALID_SEQUENCE);
    expect(evidence.turnStarted).toBe(false);
    if (conversationId === undefined) expect(evidence.conversationId).toBeUndefined();
    else expect(evidence.conversationId).toBe(conversationId);
    expect(evidence.providerTurnId).toBeUndefined();
    expect(JSON.stringify(evidence)).not.toContain(SECRET);
  });

  test.each<[string, object[]]>([
    ["turn.failed", [threadStarted(), turnStarted, turnFailed]],
    ["error then turn.failed", [threadStarted(), turnStarted, errorEvent, turnFailed]],
    ["error before any thread", [errorEvent]],
  ])("reports provider rejection for %s", (_name, events) => {
    const evidence = run(jsonl(...events), 1);

    expect(evidence.outcome).toBe("provider_rejected");
    expect(evidence.issues).toEqual([]);
    expect(JSON.stringify(evidence)).not.toContain(SECRET);
  });

  test.each<[string, string, number | null, CodexTurnIssue]>([
    ["no events", "", 1, MISSING_TERMINAL],
    ["no terminal", jsonl(threadStarted(), turnStarted), 0, MISSING_TERMINAL],
    ["completion then error", jsonl(...happy, errorEvent), 0, CONFLICTING_TERMINAL],
    [
      "error then completion",
      jsonl(...happy.slice(0, 2), errorEvent, turnCompleted),
      0,
      CONFLICTING_TERMINAL,
    ],
    ["completion then failure", jsonl(...happy, turnFailed), 1, CONFLICTING_TERMINAL],
    ["nonzero exit after completion", jsonl(...happy), 1, CONTRADICTORY_EXIT],
    ["unknown exit after completion", jsonl(...happy), null, CONTRADICTORY_EXIT],
    [
      "zero exit after failure",
      jsonl(threadStarted(), turnStarted, turnFailed),
      0,
      CONTRADICTORY_EXIT,
    ],
    ["turn before thread", jsonl(turnStarted, threadStarted(), turnCompleted), 0, INVALID_SEQUENCE],
    ["completion without a turn", jsonl(threadStarted(), turnCompleted), 0, INVALID_SEQUENCE],
    ["completion without a thread", jsonl(turnCompleted), 0, INVALID_SEQUENCE],
    [
      "item outside a turn",
      jsonl(threadStarted(), itemCompleted, turnStarted, turnCompleted),
      0,
      INVALID_SEQUENCE,
    ],
    ["item after completion", jsonl(...happy, itemCompleted), 0, INVALID_SEQUENCE],
    ["second turn", jsonl(...happy, turnStarted), 0, INVALID_SEQUENCE],
    ["second thread", jsonl(...happy, threadStarted(OTHER_THREAD)), 0, THREAD_MISMATCH],
    ["non-JSON line", `${SECRET}\n${jsonl(...happy)}`, 0, MALFORMED_EVENT],
    ["non-object line", `null\n${jsonl(...happy)}`, 0, MALFORMED_EVENT],
    [
      "empty event type",
      jsonl(threadStarted(), turnStarted, { type: "" }, turnCompleted),
      0,
      MALFORMED_EVENT,
    ],
    [
      "thread id that is not a UUID",
      jsonl(threadStarted("latest"), turnStarted, turnCompleted),
      0,
      MALFORMED_EVENT,
    ],
    [
      "completion without usage",
      jsonl(threadStarted(), turnStarted, { type: "turn.completed" }),
      0,
      MALFORMED_EVENT,
    ],
    [
      "completion with invalid cached_input_tokens",
      jsonl(threadStarted(), turnStarted, {
        type: "turn.completed",
        usage: { input_tokens: 10, cached_input_tokens: -1, output_tokens: 2 },
      }),
      0,
      MALFORMED_EVENT,
    ],
  ])("never counts %s as success or rejection", (_name, text, exitCode, issue) => {
    const evidence = run(text, exitCode);

    expect(evidence.outcome).toBe(UNCONFIRMED);
    expect(evidence.issues).toContain(issue);
    expect(JSON.stringify(evidence)).not.toContain(SECRET);
  });

  test("does not adopt a different thread on resume", () => {
    const seen: string[] = [];
    const reader = createCodexTurnReader({
      expectedConversationId: THREAD,
      onConversation: (id) => seen.push(id),
    });
    reader.push(bytes(jsonl(threadStarted(OTHER_THREAD), turnStarted, turnCompleted)));

    const evidence = reader.finish({ kind: "exited", exitCode: 0 });

    expect(seen).toEqual([]);
    expect(evidence.conversationId).toBeUndefined();
    expect(evidence.outcome).toBe(UNCONFIRMED);
    expect(evidence.issues).toContain(THREAD_MISMATCH);
  });

  test("reports an interrupted stream as unconfirmed even after completion", () => {
    const reader = createCodexTurnReader({});
    reader.push(bytes(jsonl(...happy)));

    const evidence = reader.finish({ kind: "interrupted" });

    expect(evidence.outcome).toBe(UNCONFIRMED);
    expect(evidence.issues).toEqual(["stream_interrupted"]);
  });

  test("rejects a truncated UTF-8 sequence at the end", () => {
    const reader = createCodexTurnReader({});
    reader.push(bytes(jsonl(...happy)));
    reader.push(Uint8Array.of(0xf0, 0x9f));

    const evidence = reader.finish({ kind: "exited", exitCode: 0 });

    expect(evidence.issues).toContain(MALFORMED_EVENT);
  });

  test("drops late events without touching another invocation", () => {
    const seenA: string[] = [];
    const seenB: string[] = [];
    const first: CodexTurnReader = createCodexTurnReader({
      onConversation: (id) => seenA.push(id),
    });
    const firstEvidence = first.finish({ kind: "interrupted" });
    const second = createCodexTurnReader({ onConversation: (id) => seenB.push(id) });
    second.push(bytes(jsonl(threadStarted(OTHER_THREAD), turnStarted)));

    first.push(bytes(jsonl(...happy)));

    expect(seenA).toEqual([]);
    expect(seenB).toEqual([OTHER_THREAD]);
    expect(first.finish({ kind: "exited", exitCode: 0 })).toEqual(firstEvidence);
    expect(second.finish({ kind: "exited", exitCode: 0 }).outcome).toBe(UNCONFIRMED);
  });

  test("describes a launch that never submitted", () => {
    expect(notSubmittedEvidence("launch_failed")).toEqual({
      outcome: "not_submitted",
      turnStarted: false,
      exitCode: null,
      issues: ["launch_failed"],
    });
  });
});
