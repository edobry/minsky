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
import { keepTail, extractTailTurns } from "./turn-tail";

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
    // Sent while the call ran, before its result was written: it belongs to the open turn.
    expect(turns[2]?.userText).toBe("now the gate\n\ngreen, not blue");
    expect(turns[2]?.startedAt).toEqual(new Date(at(5)));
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
});
