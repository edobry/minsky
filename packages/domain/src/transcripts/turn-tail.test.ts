import { describe, expect, test } from "bun:test";

import type { RawTurnLine } from "./transcript-source";
import { extractTurns, type ExtractedTurn } from "./turn-extractor";
import { extractTailTurns, keepTail, type ChatTail } from "./turn-tail";

const CHATS = 500;

/** A repeatable random number generator, so that a failure can be run again. */
function randomNumbers(seed: number): () => number {
  let state = seed;
  return () => (state = (state * 48_271) % 2_147_483_647) / 2_147_483_647;
}

/**
 * A chat with everything that decides where a turn begins or ends: model turns split
 * over several lines, missing message ids, user lines in a row, interrupts, and Agent
 * calls whose results arrive later, in any order, or never.
 */
function randomChat(length: number, random: () => number): RawTurnLine[] {
  const waitingAgents: string[] = [];
  let messageId = 0;
  return Array.from({ length }, (_, i): RawTurnLine => {
    const timestamp = new Date(1.7e12 + i * 1_000).toISOString();
    const kind = random();
    if (kind < 0.25) {
      return { type: "user", timestamp, message: { content: `say ${i}` } };
    }
    if (kind < 0.32) {
      const text = "[Request interrupted by user]";
      return { type: "user", timestamp, message: { content: [{ type: "text", text }] } };
    }
    if (kind < 0.5) {
      const agent = random() < 0.7 ? waitingAgents.shift() : undefined;
      const content = [{ type: "tool_result", tool_use_id: agent ?? `tool-${i}`, content: "ok" }];
      const toolUseResult = agent ? { agentId: `child-of-${agent}` } : undefined;
      return { type: "user", timestamp, message: { content }, toolUseResult };
    }
    if (random() < 0.6) messageId++;
    const content: Array<Record<string, unknown>> = [];
    if (random() < 0.6) content.push({ type: "text", text: `answer ${i}` });
    if (random() < 0.5) {
      const name = random() < 0.5 ? "Agent" : "Read";
      content.push({ type: "tool_use", id: `call-${i}`, name, input: { i } });
      if (name === "Agent") waitingAgents.push(`call-${i}`);
    }
    const id = random() < 0.1 ? undefined : `message-${messageId}`;
    return { type: "assistant", timestamp, message: { id, content } };
  });
}

/** Feeds a chat in batches the way ingest does, and returns the turns it would have stored. */
function ingestInBatches(chat: RawTurnLine[], random: () => number) {
  let stored: ExtractedTurn[] = [];
  let tail: ChatTail | null = null;
  let done = 0;
  let fullPasses = 0;
  let longestTail = 0;
  while (done < chat.length) {
    const batch = chat.slice(done, done + 1 + Math.floor(random() * 6));
    done += batch.length;
    const turns: ReturnType<typeof extractTailTurns> = tail && extractTailTurns(tail, batch);
    if (turns && tail) {
      expect(turns.before).toEqual(stored.slice(tail.firstTurnIndex));
      stored = [...stored.slice(0, tail.firstTurnIndex), ...turns.after];
      tail = keepTail([...tail.lines, ...batch], stored.length);
    } else {
      fullPasses++;
      stored = extractTurns(chat.slice(0, done));
      tail = keepTail(chat.slice(0, done), stored.length);
    }
    longestTail = Math.max(longestTail, tail.lines.length);
  }
  return { stored, fullPasses, longestTail };
}

describe("the end of a chat", () => {
  test("random chats in random batches end with the turns of a full extraction", () => {
    const random = randomNumbers(5_974);
    let fullPasses = 0;
    for (let i = 0; i < CHATS; i++) {
      const chat = randomChat(2 + Math.floor(random() * 60), random);
      const result = ingestInBatches(chat, random);
      expect(result.stored).toEqual(extractTurns(chat));
      fullPasses += result.fullPasses;
    }
    // Every chat needs its first pass. A later one means that the end was cut too short.
    expect(fullPasses).toBe(CHATS);
  });

  const user = (text: string): RawTurnLine => ({ type: "user", message: { content: text } });
  const answer = (id: string, ...content: unknown[]): RawTurnLine => ({
    type: "assistant",
    message: { id, content },
  });
  const agentCall = (id: string) => ({ type: "tool_use", id, name: "Agent", input: {} });
  const agentResult = (id: string): RawTurnLine => ({
    type: "user",
    message: { content: [{ type: "tool_result", tool_use_id: id }] },
    toolUseResult: { agentId: "a1" },
  });
  const talk = (turns: number): RawTurnLine[] =>
    Array.from({ length: turns }, (_, i) => [user(`q${i}`), answer(`m${i}`)]).flat();

  test("keeps the last turn only, however long the chat is", () => {
    const chat = talk(5_000);
    expect(keepTail(chat, 5_000)).toEqual({ lines: chat.slice(-2), firstTurnIndex: 4_999 });
  });

  test("keeps the turn of an Agent call until its result has arrived", () => {
    const chat = [...talk(3), user("go"), answer("call", agentCall("t1")), ...talk(2)];
    const tail = keepTail(chat, extractTurns(chat).length);
    expect(tail.firstTurnIndex).toBe(3);

    const turns = extractTailTurns(tail, [agentResult("t1")]);
    expect(turns?.before[0]?.toolCalls?.[0]).not.toHaveProperty("child_agent_session_id");
    expect(turns?.after[0]?.toolCalls?.[0]).toMatchObject({ child_agent_session_id: "agent-a1" });

    const answered = [...tail.lines, agentResult("t1"), ...talk(1)];
    expect(keepTail(answered, turns ? 3 + turns.after.length : 0).lines.length).toBeLessThan(4);
  });

  test("asks for a full pass when a result answers a call that is no longer kept", () => {
    const chat = [user("go"), answer("call", agentCall("t1")), ...talk(300)];
    const tail = keepTail(chat, extractTurns(chat).length);

    expect(tail.lines).toHaveLength(2);
    expect(extractTailTurns(tail, [agentResult("t1")])).toBeNull();
    expect(extractTailTurns(tail, [user("next")])).not.toBeNull();
  });
});
