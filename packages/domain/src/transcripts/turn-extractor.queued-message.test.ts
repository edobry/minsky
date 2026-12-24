/**
 * A message typed while the chat was working, in the turns (mt#5947).
 *
 * All texts are made up. The line shapes follow what Claude Code writes: an
 * `attachment` line with `attachment.type` `queued_command`, after the `user`
 * line that carries the results of the running tool calls.
 */
import { describe, expect, test } from "bun:test";

import type { RawTurnLine } from "./transcript-source";
import { extractTurns, type ExtractedTurn } from "./turn-extractor";
import { DISPATCH_BRIEF_ORIGIN, withWorkerLaunch } from "./user-line-origin";
import { keepTail, extractTailTurns, type ChatTail } from "./turn-tail";

const at = (minute: number): string => `2026-01-01T10:${String(minute).padStart(2, "0")}:00.000Z`;

const typed = (text: string, minute: number): RawTurnLine => ({
  type: "user",
  timestamp: at(minute),
  origin: { kind: "human" },
  message: { role: "user", content: text },
});
const says = (text: string, minute: number, id: string): RawTurnLine => ({
  type: "assistant",
  timestamp: at(minute),
  message: { id, role: "assistant", content: [{ type: "text", text }] },
});
const calls = (minute: number, id: string): RawTurnLine => ({
  type: "assistant",
  timestamp: at(minute),
  message: {
    id,
    role: "assistant",
    content: [{ type: "tool_use", id: `call-${id}`, name: "Read", input: { file: "a.ts" } }],
  },
});
const results = (minute: number, id: string): RawTurnLine => ({
  type: "user",
  timestamp: at(minute),
  message: {
    role: "user",
    content: [{ type: "tool_result", tool_use_id: `call-${id}`, content: "ok" }],
  },
});
const queued = (
  prompt: unknown,
  minute: number,
  origin: Record<string, unknown> = { kind: "human" }
): RawTurnLine => ({
  type: "attachment",
  timestamp: at(minute),
  attachment: { type: "queued_command", prompt, origin, commandMode: "prompt" },
});

const QUEUED_BY_HIM = "use the blue one instead";

/** A typed prompt, then work during which three things arrive in the queue. */
const chat = (): RawTurnLine[] => [
  typed("paint the fence", 0),
  calls(1, "m1"),
  results(3, "m1"),
  queued(QUEUED_BY_HIM, 2),
  queued("the build of the other chat is done", 2, { kind: "peer" }),
  queued("<task-notification>shell 4 ended</task-notification>", 2, {
    kind: "task-notification",
  }),
  says("blue it is", 4, "m2"),
];

const byHim = (turns: ExtractedTurn[]): Array<string | null> =>
  turns.filter((turn) => turn.userOrigin === "human").map((turn) => turn.userText);

describe("extractTurns with messages typed while the chat worked", () => {
  test("AT1: of a typed prompt and three queued messages, the two by him are kept, in order", () => {
    const turns = extractTurns(chat());

    expect(byHim(turns)).toEqual(["paint the fence", QUEUED_BY_HIM]);
    expect(turns.map((turn) => turn.userText)).toEqual(["paint the fence", QUEUED_BY_HIM]);
    expect(turns[1]?.startedAt).toEqual(new Date(at(2)));
    expect(turns[1]?.assistantText).toBe("blue it is");
  });

  test("AT2: a queued message that is also delivered as a user line later counts once", () => {
    const turns = extractTurns([...chat(), typed(QUEUED_BY_HIM, 5), says("as said", 6, "m3")]);

    expect(byHim(turns)).toEqual(["paint the fence", QUEUED_BY_HIM]);
    // The delivered copy still opens its turn, so no later turn changes its number.
    expect(turns.map((turn) => turn.assistantText)).toEqual([null, "blue it is", "as said"]);
    expect(turns[2]?.userText).toBeNull();
    expect(turns[2]?.userOrigin).toBeNull();
  });

  test("AT3: of a prompt in blocks that begins with a reminder of the app, only his text is kept", () => {
    const blocks = [
      { type: "text", text: "<system-reminder>\nThe date has changed.\n</system-reminder>" },
      { type: "text", text: "and close the gate" },
    ];
    const turns = extractTurns([
      typed("go", 0),
      calls(1, "m1"),
      results(3, "m1"),
      queued(blocks, 2),
    ]);

    expect(byHim(turns)).toEqual(["go", "and close the gate"]);
  });

  test("a queued message opens no turn and closes none: every turn keeps its number", () => {
    const withQueued = [
      ...chat(),
      typed("now the gate", 5),
      calls(6, "m3"),
      queued("green, not blue", 6),
      results(7, "m3"),
      says("done", 8, "m4"),
    ];
    const without = withQueued.filter((line) => line.type !== "attachment");

    const turns = extractTurns(withQueued);
    const plain = extractTurns(without);

    const shape = ({
      turnIndex,
      assistantText,
      toolCalls,
      endedAt,
      isSpawnBoundary,
    }: ExtractedTurn) => ({
      turnIndex,
      assistantText,
      toolCalls,
      endedAt,
      isSpawnBoundary,
    });
    expect(turns.map(shape)).toEqual(plain.map(shape));
    // Updating test expectation: the turn had output already when he sent it, so his words
    // wait for the next turn instead of standing in front of that output (review of PR #4594).
    // Before: turn 2 held "now the gate\n\ngreen, not blue".
    expect(turns[2]?.userText).toBe("now the gate");
    expect(turns[3]?.userText).toBe("green, not blue");
    expect(turns[3]?.startedAt).toEqual(new Date(at(6)));
  });

  test("a message sent after output of the open turn goes to the next turn, and no turn ends before it starts", () => {
    const lines = [
      typed("go", 0),
      calls(1, "m1"),
      results(3, "m1"),
      calls(6, "m2"),
      queued(QUEUED_BY_HIM, 7),
      results(8, "m2"),
      says("blue it is", 9, "m3"),
    ];

    const turns = extractTurns(lines);

    expect(turns.map((turn) => [turn.userText, turn.assistantText])).toEqual([
      ["go", null],
      [null, null],
      [QUEUED_BY_HIM, "blue it is"],
    ]);
    expect(turns[1]?.startedAt).toEqual(new Date(at(3)));
    expect(turns[2]?.startedAt).toEqual(new Date(at(7)));
    for (const turn of turns) {
      expect(turn.startedAt?.getTime() ?? 0).toBeLessThanOrEqual(turn.endedAt?.getTime() ?? 0);
    }
    expect(turns).toHaveLength(extractTurns(lines.filter((l) => l.type !== "attachment")).length);
  });

  test("a waiting message goes to the turn a new answer opens, also past a split answer", () => {
    const turns = extractTurns([
      typed("go", 0),
      calls(1, "m1"),
      queued(QUEUED_BY_HIM, 2),
      says("still the first answer", 3, "m1"),
      says("a new answer", 4, "m2"),
    ]);

    expect(turns.map((turn) => [turn.userText, turn.assistantText])).toEqual([
      ["go", "still the first answer"],
      [QUEUED_BY_HIM, "a new answer"],
    ]);
  });

  test("a waiting message at the end of the lines is a last turn of its own", () => {
    const turns = extractTurns([
      typed("go", 0),
      says("done", 1, "m1"),
      queued("one more thing", 2),
    ]);

    expect(turns.map((turn) => [turn.turnIndex, turn.userText, turn.userOrigin])).toEqual([
      [0, "go", "human"],
      [1, "one more thing", "human"],
    ]);
    expect(turns[1]?.startedAt).toEqual(new Date(at(2)));
  });

  test("a worker's launch brief stays when he queues a message during the first turn", () => {
    const launch = { parentAgentSessionId: "parent", parentToolUseId: "toolu_1" };
    // The opening line of a worker carries no origin of its own.
    const brief: RawTurnLine = {
      type: "user",
      timestamp: at(0),
      message: { role: "user", content: "Build the fence as the spec says." },
    };
    const lines = withWorkerLaunch([brief, queued("use cedar", 1), says("ok", 2, "m1")], launch);

    const turns = extractTurns(lines);

    expect(turns).toHaveLength(1);
    expect(turns[0]?.userText).toBe("Build the fence as the spec says.\n\nuse cedar");
    expect(turns[0]?.userOrigin).toBe(DISPATCH_BRIEF_ORIGIN);
    expect(turns[0]?.startedAt).toEqual(new Date(at(0)));
  });

  test("the end of a chat takes over a message that waits from before it", () => {
    const stored = [
      typed("go", 0),
      calls(1, "m1"),
      queued(QUEUED_BY_HIM, 2),
      says("the first answer goes on", 3, "m1"),
      results(4, "m1"),
    ];
    const tail = keepTail(stored, extractTurns(stored).length);
    expect(tail.lines).toHaveLength(1);
    const added = [says("blue it is", 5, "m2"), typed(QUEUED_BY_HIM, 6)];

    const turns = extractTailTurns(tail, added);

    const whole = extractTurns([...stored, ...added]);
    expect(whole[1]?.userText).toBe(QUEUED_BY_HIM);
    expect(whole[2]?.userText).toBeNull();
    expect(turns?.before).toEqual(extractTurns(stored).slice(tail.firstTurnIndex));
    expect(turns?.after).toEqual(whole.slice(tail.firstTurnIndex));
  });

  test("results written after a queued message do not erase it", () => {
    const turns = extractTurns([
      typed("go", 0),
      calls(1, "m1"),
      results(3, "m1"),
      queued(QUEUED_BY_HIM, 2),
      results(3, "m1"),
      queued("the other chat is done", 3, { kind: "peer" }),
      says("ok", 4, "m2"),
    ]);

    expect(turns).toHaveLength(2);
    expect(turns[1]?.userText).toBe(QUEUED_BY_HIM);
    expect(turns[1]?.userOrigin).toBe("human");
  });

  test("two queued messages by him in one turn are joined, and the first one's time is kept", () => {
    const turns = extractTurns([
      typed("go", 0),
      calls(1, "m1"),
      results(4, "m1"),
      queued("first thought", 2),
      queued("second thought", 3),
      says("ok", 5, "m2"),
    ]);

    expect(turns[1]?.userText).toBe("first thought\n\nsecond thought");
    expect(turns[1]?.startedAt).toEqual(new Date(at(2)));
  });

  test("his queued message replaces text of another writer in the same slot", () => {
    const notice: RawTurnLine = {
      type: "user",
      timestamp: at(3),
      origin: { kind: "task-notification" },
      message: { role: "user", content: "<task-notification>shell 2 ended</task-notification>" },
    };
    const turns = extractTurns([typed("go", 0), says("on it", 1, "m1"), notice, queued("stop", 4)]);

    expect(turns[1]?.userText).toBe("stop");
    expect(turns[1]?.userOrigin).toBe("human");
  });

  test("a queued message at the very start of the lines is kept", () => {
    const turns = extractTurns([queued("are you there", 0), says("yes", 1, "m1")]);

    expect(turns).toHaveLength(1);
    expect(turns[0]?.userText).toBe("are you there");
    expect(turns[0]?.userOrigin).toBe("human");
  });

  test("the same words typed again after another message of his are a new message", () => {
    const turns = extractTurns([
      ...chat(),
      typed("thanks", 5),
      says("welcome", 6, "m3"),
      typed(QUEUED_BY_HIM, 7),
    ]);

    expect(byHim(turns)).toEqual(["paint the fence", QUEUED_BY_HIM, "thanks", QUEUED_BY_HIM]);
  });

  test("the end of a chat gives the same turns as the whole chat", () => {
    const stored = chat().slice(0, 3);
    const tail = keepTail(stored, extractTurns(stored).length);
    const added = [...chat().slice(3), typed("now the gate", 5), queued("quickly", 6)];

    const turns = extractTailTurns(tail, added);

    const whole = extractTurns([...stored, ...added]);
    expect(turns?.after).toEqual(whole.slice(tail.firstTurnIndex));
  });

  test("random chats read in random pieces through their kept end give the turns of one pass", () => {
    let state = 5_947;
    const random = (): number => (state = (state * 48_271) % 2_147_483_647) / 2_147_483_647;
    // Few different texts, so that a prompt often repeats a queued message word for word.
    const words = (): string => ["red", "green", "blue"][Math.floor(random() * 3)] ?? "red";
    const randomChat = (length: number): RawTurnLine[] => {
      let answer = 0;
      return Array.from({ length }, (_, i): RawTurnLine => {
        const kind = random();
        if (kind < 0.15) return typed(words(), i);
        if (kind < 0.3) return results(i, "m0");
        if (kind < 0.5) return queued(words(), i);
        if (kind < 0.55) return queued(words(), i, { kind: "peer" });
        if (random() < 0.6) answer++;
        return random() < 0.5 ? says(`answer ${i}`, i, `m${answer}`) : calls(i, `m${answer}`);
      });
    };

    for (let chat = 0; chat < 300; chat++) {
      const lines = randomChat(3 + Math.floor(random() * 40));
      let stored: ExtractedTurn[] = [];
      let tail: ChatTail | null = null;
      for (let done = 0; done < lines.length; ) {
        const batch = lines.slice(done, done + 1 + Math.floor(random() * 4));
        done += batch.length;
        if (tail === null) {
          stored = extractTurns(batch);
          tail = keepTail(batch, stored.length);
          continue;
        }
        const turns = extractTailTurns(tail, batch);
        if (turns === null) throw new Error("no Agent call is in these chats");
        expect(turns.before).toEqual(stored.slice(tail.firstTurnIndex));
        stored = [...stored.slice(0, tail.firstTurnIndex), ...turns.after];
        tail = keepTail([...tail.lines, ...batch], stored.length, tail.queuedBefore);
      }
      expect(stored).toEqual(extractTurns(lines));
    }
  });
});
