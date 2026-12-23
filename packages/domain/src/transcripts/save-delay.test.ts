import { describe, expect, test } from "bun:test";

import {
  LATE_AFTER_MS,
  LIST_EVERY_ROUNDS,
  SAVE_DELAY_ROUND_MS,
  SaveDelayMeter,
  STARTUP_GRACE_MS,
  type ChatFile,
  type SaveDelayIo,
  type SaveDelayRound,
  type StoredEnd,
} from "./save-delay";

const START = 1_800_000_000_000;
const PATH = "/chats/project/chat-a.jsonl";
const OTHER_PATH = "/chats/project/chat-b.jsonl";
const CHAT = "chat-a";
const OTHER_CHAT = "chat-b";
const OK = "ok";
const LATE = "late";

/** A line is its `uuid`, or null. A place in a file is a number of lines. */
type Line = string | null;

const pathOf = (chat: string): string => `/chats/project/${chat}.jsonl`;

/** Files and a database in memory. The database stores the first lines of a chat. */
function setUp(startedAtMs = START - STARTUP_GRACE_MS) {
  const files = new Map<string, { lines: Line[]; ino: number; mtimeMs: number }>();
  const stored = new Map<string, number>();
  const calls = { list: 0, stat: 0, ends: 0, linesRead: 0 };
  const fail = { database: false, files: false, unreadable: "" };
  let now = START;

  const fileOf = (path: string): ChatFile | null => {
    const file = files.get(path);
    return file ? { path, size: file.lines.length, ino: file.ino, mtimeMs: file.mtimeMs } : null;
  };
  const io: SaveDelayIo = {
    listFiles: async () => {
      calls.list++;
      if (fail.files) throw new Error("the folder cannot be read");
      return [...files.keys()].flatMap((path) => fileOf(path) ?? []);
    },
    statFile: async (path) => {
      calls.stat++;
      return fileOf(path);
    },
    readLines: async (path, from, to) => {
      const uuids = (files.get(path)?.lines ?? []).slice(from, to);
      calls.linesRead += uuids.length;
      return { uuids, end: from + uuids.length };
    },
    // Back to the last line with a `uuid`, like the real read of the end of a file.
    readEnd: async (path, size) => {
      if (fail.unreadable === path) throw new Error("EACCES: the file cannot be read");
      const lines = (files.get(path)?.lines ?? []).slice(0, size);
      const first = Math.max(
        0,
        lines.findLastIndex((line) => line !== null)
      );
      return { uuids: lines.slice(first), end: size, whole: first === 0 };
    },
    readStoredEnds: async (ids) => {
      calls.ends++;
      if (fail.database) throw new Error("the database does not answer");
      return new Map(
        ids.map((id): [string, StoredEnd] => {
          const lines = (files.get(pathOf(id))?.lines ?? []).slice(0, stored.get(id) ?? 0);
          const named = lines.findLastIndex((line) => line !== null);
          return [
            id,
            {
              lastOrdinal: lines.length === 0 ? null : lines.length - 1,
              namedOrdinal: named === -1 ? null : named,
              uuid: named === -1 ? null : (lines[named] ?? null),
              ingestError: false,
            },
          ];
        })
      );
    },
  };
  const meter = new SaveDelayMeter(io, startedAtMs);

  const lab = {
    calls,
    fail,
    /** Writes a file as it stands before the process sees it. */
    write(path: string, lines: Line[], ino = 1) {
      files.set(path, { lines: [...lines], ino, mtimeMs: now });
    },
    append(path: string, ...lines: Line[]) {
      const file = files.get(path);
      if (!file) throw new Error(`no file ${path}`);
      file.lines.push(...lines);
      file.mtimeMs = now;
    },
    /** Stores the first `count` lines of a chat, or all of them. */
    store(chat: string, count = files.get(pathOf(chat))?.lines.length ?? 0) {
      stored.set(chat, count);
    },
    /** Lets time pass, then runs one round. */
    async round(afterMs = SAVE_DELAY_ROUND_MS) {
      now += afterMs;
      return meter.round(now);
    },
    /** Rounds until the folder has been listed, which is when a new file is seen. */
    async roundsUntilListed() {
      const before = calls.list;
      let round = await lab.round();
      while (calls.list === before) round = await lab.round();
      return round;
    },
  };
  return lab;
}

/** A chat of three stored lines that the meter has seen and checked once. */
async function watchedChat() {
  const lab = setUp();
  lab.write(PATH, ["u1", "u2", "u3"]);
  lab.store(CHAT);
  await lab.round();
  await lab.round();
  return lab;
}

describe("the delay until a chat line is stored", () => {
  test("an ingest that is held up for a minute shows as a delay that grows, then as none", async () => {
    const lab = await watchedChat();
    lab.append(PATH, "u4", "u5");

    const seen: SaveDelayRound[] = [];
    for (let i = 0; i < 13; i++) seen.push(await lab.round());
    const last = seen.at(-1);
    expect(last?.status).toBe(LATE);
    expect(last?.chatsWithUnsavedLines).toBe(1);
    expect(last?.unsavedLines).toBe(2);
    expect(last?.oldest).toEqual([{ chat: CHAT, ageMs: 65_000, lines: 2, ingestError: false }]);
    // The first check that finds the lines older than the limit.
    expect(seen.map((round) => round.status).indexOf(LATE)).toBe(
      LATE_AFTER_MS / SAVE_DELAY_ROUND_MS
    );

    lab.store(CHAT);
    const after = await lab.round();
    expect(after.status).toBe(OK);
    expect(after.oldestUnsavedAgeMs).toBe(0);
    expect(after.unsavedLines).toBe(0);
  });

  test("a line that is stored before the next check never counts as unsaved", async () => {
    const lab = await watchedChat();
    for (let i = 4; i < 10; i++) {
      lab.append(PATH, `u${i}`);
      const read = await lab.round();
      expect(read.chatsWithUnsavedLines).toBe(0);
      lab.store(CHAT);
    }
    expect((await lab.round()).oldestUnsavedAgeMs).toBe(0);
  });

  test("only the lines that are not stored yet count", async () => {
    const lab = await watchedChat();
    lab.append(PATH, "u4", "u5", "u6");
    await lab.round();
    lab.store(CHAT, 5);
    const round = await lab.round();
    expect(round.unsavedLines).toBe(1);
    expect(round.oldestUnsavedAgeMs).toBe(2 * SAVE_DELAY_ROUND_MS);
  });

  test("stored lines without a uuid behind the last one with a uuid count as stored", async () => {
    const lab = await watchedChat();
    lab.append(PATH, null, null);
    await lab.round();
    lab.store(CHAT);
    expect((await lab.round()).unsavedLines).toBe(0);
    for (let i = 0; i < 8; i++) expect((await lab.round()).status).toBe(OK);
  });

  test("a chat that ends in lines without a uuid is placed by the last line that has one", async () => {
    const lab = setUp();
    lab.write(PATH, ["u1", "u2", null, null]);
    lab.store(CHAT);
    await lab.round();
    await lab.round();
    lab.append(PATH, null);
    await lab.round();
    expect((await lab.round()).unsavedLines).toBe(1);
    lab.store(CHAT);
    expect((await lab.round()).unsavedLines).toBe(0);
  });

  test("no line counts as late in the first minutes after a start", async () => {
    const lab = setUp(START);
    lab.write(PATH, ["u1"]);
    lab.store(CHAT);
    await lab.round();
    await lab.round();
    lab.append(PATH, "u2");

    await lab.round(50_000);
    const stillStarting = await lab.round(60_000);
    expect(stillStarting.status).toBe("starting");
    expect(stillStarting.oldestUnsavedAgeMs).toBe(110_000);
    expect((await lab.round(60_000)).status).toBe(LATE);
  });

  test("a chat that was behind at the start is counted apart, and is late once it is written to", async () => {
    const lab = setUp();
    lab.write(PATH, ["u1", "u2", "u3", "u4"]);
    lab.store(CHAT, 2);
    await lab.round();
    const quiet = await lab.round();
    expect(quiet.status).toBe(OK);
    expect(quiet.chatsBehindSinceStart).toBe(1);

    lab.append(PATH, "u5");
    for (let i = 0; i < 7; i++) await lab.round();
    expect((await lab.round()).status).toBe(LATE);

    lab.store(CHAT);
    const caughtUp = await lab.round();
    expect(caughtUp.status).toBe(OK);
    expect(caughtUp.chatsBehindSinceStart).toBe(0);
  });

  test("a chat that is written to and stored on every round for minutes never counts as late", async () => {
    const lab = setUp();
    // Not read whole at first sight, as every chat above 64 KB.
    lab.write(PATH, ["u0", "u1"]);
    lab.store(CHAT);
    await lab.round();
    const seen: SaveDelayRound[] = [];
    // Five minutes. Each line is stored before the meter reads it, so the database's
    // last line is always one that the meter has not read yet when it asks.
    for (let i = 0; i < 60; i++) {
      lab.append(PATH, `w${i}`, null);
      lab.store(CHAT);
      seen.push(await lab.round());
    }
    expect(seen.filter((round) => round.status !== OK)).toEqual([]);
    expect(seen.at(-1)).toMatchObject({ unsavedLines: 0, chatsBehindSinceStart: 0 });

    // And a line that is then not stored still shows.
    lab.append(PATH, "held up");
    for (let i = 0; i < 7; i++) await lab.round();
    expect((await lab.round()).status).toBe(LATE);
  });

  test("a small chat that is read whole at first sight and stored in part is behind", async () => {
    const lab = setUp();
    // The read of the end reaches the start of the file, as it does for every small file.
    lab.write(PATH, ["u1", null, null]);
    lab.store(CHAT, 1);
    await lab.round();
    const quiet = await lab.round();
    expect(quiet.status).toBe(OK);
    expect(quiet.chatsBehindSinceStart).toBe(1);

    lab.store(CHAT);
    expect((await lab.round()).chatsBehindSinceStart).toBe(0);
  });

  test("a small chat that the database does not have at all is behind", async () => {
    const lab = setUp();
    lab.write(PATH, ["u1", null]);
    await lab.round();
    expect((await lab.round()).chatsBehindSinceStart).toBe(1);
  });

  test("one file that cannot be read is an error, and the others are read and the round counts", async () => {
    const lab = setUp();
    lab.write(PATH, ["u1"]);
    lab.write(OTHER_PATH, ["u1"]);
    lab.store(CHAT);
    lab.store(OTHER_CHAT);
    lab.fail.unreadable = PATH;
    const round = await lab.round();
    expect(round.status).toBe("error");
    expect(round.errorKind).toBe("files");

    const next = await lab.round();
    expect(next.status).toBe(OK);
    expect(next.chatsWatched).toBe(1);
    // The folder is listed every 24th round, not again because one file failed.
    expect(lab.calls.list).toBe(1);
  });

  test("a chat that the database does not have at all is late once it is written to", async () => {
    const lab = setUp();
    lab.write(PATH, ["u1"]);
    await lab.round();
    lab.append(PATH, "u2");
    for (let i = 0; i < 8; i++) await lab.round();
    const round = await lab.round();
    expect(round.status).toBe(LATE);
    expect(round.unsavedLines).toBe(1);
  });

  test("a new chat is watched from the next listing of the folder", async () => {
    const lab = await watchedChat();
    lab.write(OTHER_PATH, ["b1"]);
    expect((await lab.round()).chatsWatched).toBe(1);
    expect((await lab.roundsUntilListed()).chatsWatched).toBe(2);
    lab.append(OTHER_PATH, "b2");
    for (let i = 0; i < 9; i++) await lab.round();
    expect((await lab.round()).oldest[0]?.chat).toBe(OTHER_CHAT);
  });

  test("a file that is replaced is seen anew, and its old lines are forgotten", async () => {
    const lab = await watchedChat();
    lab.append(PATH, "u4");
    await lab.round();
    lab.write(PATH, ["x1", "x2"], 2);
    lab.store(CHAT);
    await lab.round();
    expect((await lab.round()).unsavedLines).toBe(0);
  });

  test("a chat that went quiet is no longer watched, unless it has unsaved lines", async () => {
    const lab = await watchedChat();
    lab.write(OTHER_PATH, ["b1"]);
    lab.store(OTHER_CHAT);
    await lab.roundsUntilListed();
    lab.append(OTHER_PATH, "b2");
    await lab.round();

    await lab.round(700_000);
    const round = await lab.roundsUntilListed();
    expect(round.chatsWatched).toBe(1);
    expect(round.oldest[0]?.chat).toBe(OTHER_CHAT);
  });

  test("a database that fails is an error, not zero unsaved lines", async () => {
    const lab = await watchedChat();
    lab.append(PATH, "u4");
    await lab.round();
    lab.fail.database = true;
    const round = await lab.round();
    expect(round.status).toBe("error");
    expect(round.errorKind).toBe("database");

    lab.fail.database = false;
    for (let i = 0; i < 6; i++) await lab.round();
    expect((await lab.round()).status).toBe(LATE);
  });

  test("a folder that cannot be read is an error", async () => {
    const lab = setUp();
    lab.fail.files = true;
    const round = await lab.round();
    expect(round.status).toBe("error");
    expect(round.errorKind).toBe("files");
  });

  test("a round asks the database once, lists the folder every 24th time and reads only new lines", async () => {
    const lab = setUp();
    const chats = ["chat-a", "chat-b", "chat-c"];
    for (const chat of chats) {
      lab.write(pathOf(chat), ["u1", "u2", "u3"]);
      lab.store(chat);
    }
    for (let i = 0; i < LIST_EVERY_ROUNDS; i++) {
      for (const chat of chats) {
        lab.append(pathOf(chat), `n${i}`);
        lab.store(chat);
      }
      await lab.round();
    }
    expect(lab.calls.list).toBe(1);
    // None in the first round: nothing is watched yet.
    expect(lab.calls.ends).toBe(LIST_EVERY_ROUNDS - 1);
    expect(lab.calls.stat).toBe(3 * (LIST_EVERY_ROUNDS - 1));
    // The line of the first round stood in the file when it was first seen.
    expect(lab.calls.linesRead).toBe(3 * (LIST_EVERY_ROUNDS - 1));
  });
});
