import { describe, expect, test } from "bun:test";

import {
  COMPARED_SINCE_MS,
  compareChat,
  isLossy,
  QUIET_AFTER_MS,
  sampleChats,
  type ChatSnapshot,
  type StoredChat,
} from "./chat-file-comparison";

const NOW = COMPARED_SINCE_MS + 48 * 3_600_000;
const CHAT = "chat-a";

/** A chat of `lines` lines written an hour ago, every second one a turn line `u<place>`. */
function file(lines: number, overrides: Partial<ChatSnapshot> = {}): ChatSnapshot {
  return {
    id: CHAT,
    kind: "quiet",
    isQuiet: true,
    lines,
    times: Array.from({ length: lines }, () => NOW - 3_600_000),
    turnLines: new Map(
      Array.from({ length: Math.ceil(lines / 2) }, (_, i) => [`u${i * 2}`, i * 2])
    ),
    turns: null,
    ...overrides,
  };
}

/** The database with everything of that chat. */
function stored(chat: ChatSnapshot, overrides: Partial<StoredChat> = {}): StoredChat {
  return {
    storedLines: chat.lines,
    lastOrdinal: chat.lines - 1,
    hasRow: true,
    ingestError: false,
    readableUuids: new Set(chat.turnLines.keys()),
    missingPlaces: [],
    turns: chat.turns ?? [],
    ...overrides,
  };
}

describe("a chat file compared with the database", () => {
  test("a chat that is stored whole has no finding", () => {
    const chat = file(10);
    const result = compareChat(chat, stored(chat), NOW);
    expect(isLossy(result)).toBe(false);
    expect(result).toMatchObject({ missingLines: 0, leftOutLines: 0, olderLostLines: 0 });
  });

  test("one line removed from transcript_lines is one missing line", () => {
    const chat = file(10);
    const result = compareChat(chat, stored(chat, { storedLines: 9, missingPlaces: [4] }), NOW);
    expect(result.missingLines).toBe(1);
    expect(isLossy(result)).toBe(true);
  });

  test("a stored turn line that the readable chat lacks is left out", () => {
    const chat = file(10);
    const readableUuids = new Set(["u0", "u2", "u6", "u8"]);
    const result = compareChat(chat, stored(chat, { readableUuids }), NOW);
    expect(result).toMatchObject({ missingLines: 0, leftOutLines: 1 });
  });

  test("the end of a chat that is written now is a delay, not a loss", () => {
    const chat = file(10, { isQuiet: false, kind: "busy" });
    const behind = stored(chat, {
      storedLines: 7,
      lastOrdinal: 6,
      readableUuids: new Set(["u0", "u2"]),
    });
    const result = compareChat(chat, behind, NOW);
    expect(result).toMatchObject({ missingLines: 0, leftOutLines: 0, notYetStored: 3 });
    expect(isLossy(result)).toBe(false);
  });

  test("in a chat that went quiet, the same end is a loss", () => {
    const chat = file(10);
    const behind = stored(chat, {
      storedLines: 7,
      lastOrdinal: 6,
      readableUuids: new Set(["u0", "u2"]),
    });
    expect(compareChat(chat, behind, NOW)).toMatchObject({ missingLines: 3, leftOutLines: 2 });
  });

  test("a quiet chat that the database does not have at all is missing whole", () => {
    const chat = file(4);
    const none = stored(chat, {
      storedLines: 0,
      lastOrdinal: null,
      hasRow: false,
      readableUuids: new Set(),
    });
    expect(compareChat(chat, none, NOW).missingLines).toBe(4);
  });

  test("lines from before the repair are counted apart and are no finding", () => {
    const chat = file(10, { times: Array.from({ length: 10 }, () => COMPARED_SINCE_MS - 1) });
    const result = compareChat(
      chat,
      stored(chat, { storedLines: 9, missingPlaces: [3], readableUuids: new Set(["u0", "u8"]) }),
      NOW
    );
    expect(result).toMatchObject({ missingLines: 0, leftOutLines: 0, olderLostLines: 4 });
    expect(isLossy(result)).toBe(false);
  });

  test("a chat whose last ingest failed is named as that, and its gaps are not counted", () => {
    const chat = file(10);
    const result = compareChat(
      chat,
      stored(chat, { storedLines: 5, lastOrdinal: 4, ingestError: true }),
      NOW
    );
    // The five lines behind the stored end are told apart, not dropped.
    expect(result).toMatchObject({ missingLines: 0, ingestError: true, uncountedLines: 5 });
  });

  test("turns without text are no difference; a turn of another shape is", () => {
    const turns: ChatSnapshot["turns"] = [
      [true, true, 0],
      [false, false, 0],
      [true, false, 2],
      [true, true, 1],
    ];
    const chat = file(10, { turns });
    expect(compareChat(chat, stored(chat), NOW).differingTurns).toBe(0);

    const other = stored(chat, {
      turns: [
        [true, true, 0],
        [false, false, 0],
        [true, false, 1],
      ],
    });
    expect(compareChat(chat, other, NOW).differingTurns).toBe(1);
    // The last turn of the file may have grown since, so a missing last one is none.
    expect(compareChat(chat, stored(chat, { turns: turns.slice(0, 3) }), NOW).differingTurns).toBe(
      0
    );
  });

  test("turns are not compared in a chat with a lost line", () => {
    const chat = file(10, { turns: [[true, true, 0]] });
    const result = compareChat(chat, stored(chat, { storedLines: 9, missingPlaces: [4] }), NOW);
    expect(result.differingTurns).toBeNull();
  });
});

describe("the sample of chats", () => {
  const chat = (name: string, ageMs: number, size: number) => ({
    path: `/chats/${name}.jsonl`,
    size,
    ino: 1,
    mtimeMs: NOW - ageMs,
  });

  test("takes chats that are written now, large ones and quiet ones, and none twice", () => {
    const files = [
      ...Array.from({ length: 6 }, (_, i) => chat(`busy-${i}`, 60_000, 1_000)),
      ...Array.from({ length: 6 }, (_, i) => chat(`large-${i}`, 1_800_000, 9_000_000 + i)),
      ...Array.from({ length: 8 }, (_, i) => chat(`quiet-${i}`, 2 * QUIET_AFTER_MS, 500)),
      chat("old", 48 * 3_600_000, 99_000_000),
      chat("empty", 60_000, 0),
    ];
    const sample = sampleChats(files, NOW, () => 0);
    const kinds = sample.map((entry) => entry.kind);
    expect(kinds.filter((kind) => kind === "busy")).toHaveLength(4);
    expect(kinds.filter((kind) => kind === "large")).toHaveLength(3);
    expect(kinds.filter((kind) => kind === "quiet")).toHaveLength(5);
    expect(new Set(sample.map((entry) => entry.file.path)).size).toBe(12);
    expect(sample.map((entry) => entry.file.path).join()).not.toMatch(/old|empty/);
    expect(sample.filter((e) => e.kind === "large").every((e) => e.file.size > 8_000_000)).toBe(
      true
    );
  });
});
