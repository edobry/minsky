// Codex Stop and PreToolUse for the handed-back-work check (mt#7011).
import { describe, expect, test } from "bun:test";
import { runCodexPreToolUse, runCodexStop, type CodexHookPayload } from "./handed-back-work-check";
import type { HoldStore, LastHold } from "./handed-back-work-check";
import { CODEX_MESSAGE_TOOLS } from "./codex-chat";

const CHAT = "aaaaaaaa-bbbb-4ccc-dddd-eeeeeeeeeeee";
const TS = "2026-12-29T18:22:00.000Z";
const NOW = Date.UTC(2026, 11, 29, 18, 22);
const STEP =
  "Computer Use refused Terminal access, so I can't enter the Bitwarden password for you. " +
  "You'd enter the Syncthing password once at a hidden prompt.";
const ASK = "request_user_input_async";
const NOTIFY = "send_message_to_user_async";
const TYPED = "Set up Syncthing.";

const sessionMeta = () => ({ type: "session_meta", payload: { id: CHAT, source: "vscode" } });

const writtenByUser = (text: string, id = "msg-user") => ({
  type: "response_item",
  timestamp: TS,
  payload: {
    type: "message",
    role: "user",
    id,
    content: [{ type: "input_text", text }],
    internal_chat_message_metadata_passthrough: {
      content_item_metadata: [{ provenance: { type: "user" } }],
    },
  },
});

const assistantAnswer = (text: string) => ({
  type: "response_item",
  timestamp: TS,
  payload: {
    type: "message",
    role: "assistant",
    phase: "final_answer",
    content: [{ type: "output_text", text }],
  },
});

function memoryStore(): HoldStore & { holds: Map<string, LastHold> } {
  const holds = new Map<string, LastHold>();
  return {
    holds,
    read: (chat) => holds.get(chat) ?? null,
    write: (chat, hold) => void holds.set(chat, hold),
  };
}

function chatFile(...items: unknown[]): string {
  return [sessionMeta(), ...items].map((row) => JSON.stringify(row)).join("\n");
}

function deps(store: HoldStore, files: Map<string, string>, logs: Record<string, unknown>[]) {
  return {
    store,
    holdEnabled: true,
    nowMs: NOW,
    logEvaluation: (record: Record<string, unknown>) => {
      logs.push(record);
    },
    readFile: (path: string) => {
      const text = files.get(path);
      if (text === undefined) throw Object.assign(new Error("missing"), { code: "ENOENT" });
      return text;
    },
  };
}

const stopPayload = (over: Partial<CodexHookPayload> = {}): CodexHookPayload => ({
  session_id: CHAT,
  transcript_path: "/chat.jsonl",
  cwd: "/tmp",
  hook_event_name: "Stop",
  last_assistant_message: STEP,
  stop_hook_active: false,
  ...over,
});

const prePayload = (
  tool: string,
  input: Record<string, unknown>,
  over: Partial<CodexHookPayload> = {}
): CodexHookPayload => ({
  session_id: CHAT,
  transcript_path: "/chat.jsonl",
  cwd: "/tmp",
  hook_event_name: "PreToolUse",
  tool_name: tool,
  tool_input: input,
  ...over,
});

describe("Codex PreToolUse on message tools", () => {
  test("refuses a step in a question title once, then accepts the retry", () => {
    const store = memoryStore();
    const logs: Record<string, unknown>[] = [];
    const files = new Map([["/chat.jsonl", chatFile(writtenByUser(TYPED))]]);
    const first = runCodexPreToolUse(
      prePayload(ASK, { questions: [{ title: STEP, options: ["You run it"] }] }),
      deps(store, files, logs)
    );
    expect(first?.hookSpecificOutput?.permissionDecision).toBe("deny");
    expect(first?.hookSpecificOutput?.permissionDecisionReason).toContain(
      "Your message gives the person something to do."
    );
    const second = runCodexPreToolUse(
      prePayload(ASK, { questions: [{ title: STEP, options: ["You run it"] }] }),
      deps(store, files, logs)
    );
    expect(second).toBeNull();
  });

  test("does not refuse a card whose action words are only in the options", () => {
    const store = memoryStore();
    const logs: Record<string, unknown>[] = [];
    const files = new Map([["/chat.jsonl", chatFile(writtenByUser("Which colour?"))]]);
    const answer = runCodexPreToolUse(
      prePayload(ASK, {
        questions: [{ title: "Pick a colour.", options: ["Open Terminal and run it"] }],
      }),
      deps(store, files, logs)
    );
    expect(answer).toBeNull();
  });

  test("refuses a send_message_to_user_async step", () => {
    const store = memoryStore();
    const logs: Record<string, unknown>[] = [];
    const files = new Map([["/chat.jsonl", chatFile(writtenByUser("Go."))]]);
    const answer = runCodexPreToolUse(
      prePayload(NOTIFY, { message: "Please paste the token in Settings." }),
      deps(store, files, logs)
    );
    expect(answer?.hookSpecificOutput?.permissionDecision).toBe("deny");
  });
});

describe("Codex Stop", () => {
  test("holds a closing step with the Codex block shape", () => {
    const store = memoryStore();
    const logs: Record<string, unknown>[] = [];
    const files = new Map([["/chat.jsonl", chatFile(writtenByUser(TYPED), assistantAnswer(STEP))]]);
    const answer = runCodexStop(stopPayload(), deps(store, files, logs));
    expect(answer).toEqual({
      decision: "block",
      reason: expect.stringContaining("Your message gives the person something to do."),
    });
  });

  test("does not hold again at Stop after the tool already refused the same step", () => {
    const store = memoryStore();
    const logs: Record<string, unknown>[] = [];
    const files = new Map([["/chat.jsonl", chatFile(writtenByUser(TYPED))]]);
    runCodexPreToolUse(prePayload(ASK, { questions: [{ title: STEP }] }), deps(store, files, logs));
    files.set("/chat.jsonl", chatFile(writtenByUser(TYPED), assistantAnswer(STEP)));
    expect(runCodexStop(stopPayload(), deps(store, files, logs))).toBeNull();
  });

  test("holds again after the person types or answers a card", () => {
    const store = memoryStore();
    const logs: Record<string, unknown>[] = [];
    const files = new Map([["/chat.jsonl", chatFile(writtenByUser(TYPED), assistantAnswer(STEP))]]);
    expect(runCodexStop(stopPayload(), deps(store, files, logs))?.decision).toBe("block");
    files.set(
      "/chat.jsonl",
      chatFile(
        writtenByUser(TYPED),
        assistantAnswer(STEP),
        writtenByUser("<send_user_message_question_reply>Blue", "msg-card"),
        assistantAnswer(STEP)
      )
    );
    expect(runCodexStop(stopPayload(), deps(store, files, logs))?.decision).toBe("block");
  });

  test("does not spend Claude's second recheck hold", () => {
    const store = memoryStore();
    const logs: Record<string, unknown>[] = [];
    const files = new Map([["/chat.jsonl", chatFile(writtenByUser(TYPED), assistantAnswer(STEP))]]);
    expect(runCodexStop(stopPayload(), deps(store, files, logs))?.decision).toBe("block");
    const limit =
      "I cannot enter the password: that is outside my permissions. Please type it yourself.";
    files.set("/chat.jsonl", chatFile(writtenByUser(TYPED), assistantAnswer(limit)));
    expect(
      runCodexStop(stopPayload({ last_assistant_message: limit }), deps(store, files, logs))
    ).toBeNull();
  });

  test("holds nothing when the chat file cannot be read, and logs the problem", () => {
    const store = memoryStore();
    const logs: Record<string, unknown>[] = [];
    const files = new Map<string, string>();
    expect(runCodexStop(stopPayload(), deps(store, files, logs))).toBeNull();
    expect(logs.some((row) => typeof row.problem === "string")).toBe(true);
  });
});

test("the three Codex message tools are the ones the check intercepts", () => {
  expect([...CODEX_MESSAGE_TOOLS]).toEqual([
    "request_user_input_async",
    "send_message_to_user_async",
    "request_user_input",
  ]);
});
