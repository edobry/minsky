/**
 * An Antigravity chat as Minsky's checks read one: in Claude Code's lines and files.
 *
 * `antigravity-bridge.ts` calls {@link copyChat} for a check that reads the chat's own record and
 * passes the copy's path on as `transcript_path`. The copy has Claude Code's layout as well
 * (`<chat>.jsonl`, `<chat>/subagents/agent-<helper>.jsonl`), so that every check that looks for a
 * worker's file finds it.
 *
 * Reading the steps is the job of `antigravity-steps.ts`, which storing the chats uses too.
 *
 * Built-in modules only, here and in what this imports, so that it also works in a checkout whose
 * packages are not installed.
 *
 * @see docs/architecture/antigravity.md
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  callsOfResults,
  readAntigravitySteps,
  type AntigravityStep,
} from "../../packages/domain/src/transcripts/antigravity-steps";
import {
  recordedCall,
  recordedPrompt,
  recordedResult,
} from "../../packages/domain/src/transcripts/antigravity-tools";

export interface ClaudeChat {
  /** The record in Claude Code's lines. */
  text: string;
  /** Steps of a known type. */
  read: number;
  /** Lines and calls that could not be read, and steps of a type nobody knows. */
  unread: number;
  /** The ids of the helpers this chat started. */
  helpers: string[];
  /** The text the chat ended with, if its last answer called no tool. */
  closing?: string;
}

/** The fields of a hook event that name the chat. */
export interface ChatEvent {
  conversationId?: string;
  rootConversationId?: string;
  transcriptPath?: string;
}

export interface ChatCopy {
  /** For `transcript_path`: the main chat's file. */
  path: string;
  /** The closing text of the chat the event is about. */
  closing?: string;
  /** Deletes the copy. */
  remove(): void;
}

const LOGS = join(".system_generated", "logs");
/** The event names `transcript.jsonl` beside it, which shortens calls and results. */
const FULL_RECORD = "transcript_full.jsonl";
const SAFE_ID = /^[\w-]+$/;
const HELPER_TOOL = "invoke_subagent";
const HELPER_ID = /"conversationId":\s*"([\w-]+)"/;

/** Not JSON, so that a reader reports the record as incomplete. */
const UNREAD_LINE = "(a line of the Antigravity record that could not be read)";

const textOf = (value: unknown): string => (typeof value === "string" ? value : "");

/** One chat's record in Claude Code's lines. A step nobody knows is counted, not guessed at. */
export function claudeChat(conversationId: string, text: string, cwd: string): ClaudeChat {
  const records = text.split("\n").filter((line) => line.trim() !== "");
  const { steps, diagnostics, usage } = readAntigravitySteps(conversationId, records);
  const tokens = new Map(usage.map((entry) => [entry.stepKey, entry]));
  const byKey = new Map(steps.map((step) => [step.key, step]));
  const ties = callsOfResults(steps);
  const helpers = new Set<string>();
  let unread = diagnostics.malformed;
  let closing: string | undefined;

  const callId = (step: string, index: number) => `${step.slice(0, 16)}_${index}`;

  const messageOf = (step: AntigravityStep): Record<string, unknown> | undefined => {
    const content = textOf(step.content);
    if (step.type === "CHECKPOINT") {
      return { type: "user", isCompactSummary: true, message: { role: "user", content } };
    }
    switch (step.role) {
      case "user":
        return {
          type: "user",
          // An agent can write as the user, so the step does not prove who wrote it.
          origin: { kind: step.origin },
          message: { role: "user", content: recordedPrompt(content).prompt },
        };
      case "system":
        return { type: "system", content };
      case "assistant": {
        const count = tokens.get(step.key);
        return {
          type: "assistant",
          message: {
            role: "assistant",
            id: step.key,
            ...(typeof step.model === "string" ? { model: step.model } : {}),
            content: [
              ...(content ? [{ type: "text", text: content }] : []),
              ...step.calls.map((call, index) => ({
                type: "tool_use",
                id: callId(step.key, index),
                ...recordedCall(call.name, call.input, cwd),
              })),
            ],
            ...(count
              ? {
                  usage: {
                    input_tokens: count.inputTokens,
                    cache_read_input_tokens: count.cacheReadTokens,
                    output_tokens: count.outputTokens,
                  },
                }
              : {}),
          },
        };
      }
      case "tool": {
        const tie = ties.get(step.key);
        const call = tie && byKey.get(tie.callStep)?.calls[tie.callIndex];
        const { result, failed } = recordedResult(content, step.status, call?.name);
        const helper = call?.name === HELPER_TOOL ? HELPER_ID.exec(result)?.[1] : undefined;
        if (helper) helpers.add(helper);
        return {
          type: "user",
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                ...(tie ? { tool_use_id: callId(tie.callStep, tie.callIndex) } : {}),
                content: result,
                ...(failed ? { is_error: true } : {}),
              },
            ],
          },
        };
      }
      default:
        return undefined;
    }
  };

  const lines: string[] = [];
  for (const step of steps) {
    const line = messageOf(step);
    if (!line) {
      unread++;
      continue;
    }
    unread += step.unreadCalls ?? 0;
    if (step.role === "assistant" && step.calls.length === 0) closing = textOf(step.content);
    else if (step.role === "assistant" || step.role === "user") closing = undefined;
    lines.push(JSON.stringify({ ...line, uuid: step.key, timestamp: step.createdAt }));
  }
  const read = lines.length;
  for (let i = 0; i < unread; i++) lines.push(UNREAD_LINE);
  return {
    text: lines.map((line) => `${line}\n`).join(""),
    read,
    unread,
    helpers: [...helpers],
    ...(closing ? { closing } : {}),
  };
}

/** The folder with one folder per chat, if the path is where this chat's record belongs. */
function storeOf(transcriptPath: string, conversationId: string): string | undefined {
  const logs = dirname(transcriptPath.replace(/^~(?=\/)/, homedir()));
  const chat = dirname(dirname(logs));
  const belongs =
    SAFE_ID.test(conversationId) && basename(chat) === conversationId && logs === join(chat, LOGS);
  return belongs ? dirname(chat) : undefined;
}

/**
 * Copies the chat the event is about, its main chat and the helpers they started. The caller
 * removes the copy: the files hold a private chat.
 * @returns `undefined` when this chat's own record cannot be read, with the reason in `report`
 */
export function copyChat(
  event: ChatEvent,
  cwd: string,
  report: (line: string) => void
): ChatCopy | undefined {
  const own = event.conversationId ?? "";
  const main = event.rootConversationId || own;
  const nothing = (why: string): undefined => {
    report(`no record of chat ${own} for the checks: ${why}`);
    return undefined;
  };
  const store = event.transcriptPath && storeOf(event.transcriptPath, own);
  if (!store || !SAFE_ID.test(main)) return nothing("the event names no usable path");

  const chats = new Map<string, ClaudeChat | undefined>();
  const waiting = [own, main];
  for (let id = waiting.shift(); id !== undefined; id = waiting.shift()) {
    if (chats.has(id)) continue;
    let chat: ClaudeChat | undefined;
    let fault = "no step of it is of a known form";
    try {
      const text = String(readFileSync(join(store, id, LOGS, FULL_RECORD), "utf-8"));
      chat = claudeChat(id, text, cwd);
    } catch (error) {
      fault = error instanceof Error ? error.message : String(error);
    }
    if (!chat?.read) {
      if (id === own) return nothing(fault);
      report(`the record of chat ${id}, which belongs to chat ${own}, is not complete: ${fault}`);
    }
    chats.set(id, chat);
    waiting.push(...(chat?.helpers ?? []));
  }

  const folder = mkdtempSync(join(tmpdir(), "minsky-antigravity-chat-"));
  const remove = () => rmSync(folder, { recursive: true, force: true });
  try {
    const helpers = join(folder, main, "subagents");
    mkdirSync(helpers, { recursive: true, mode: 0o700 });
    for (const [id, chat] of chats) {
      if (!chat && id !== main) continue;
      const path = id === main ? join(folder, `${main}.jsonl`) : join(helpers, `agent-${id}.jsonl`);
      writeFileSync(path, chat?.text ?? `${UNREAD_LINE}\n`, { mode: 0o600 });
    }
  } catch (error) {
    remove();
    return nothing(error instanceof Error ? error.message : String(error));
  }
  const closing = chats.get(own)?.closing;
  return { path: join(folder, `${main}.jsonl`), ...(closing ? { closing } : {}), remove };
}
