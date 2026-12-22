/* eslint-disable custom/no-real-fs-in-tests -- the unit under test IS an incremental file read; temp files exercise the real reads, growth and replacement */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFile, mkdtemp, rename, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { readJsonlLines, TranscriptChangedDuringReadError } from "./jsonl-lines";

describe("readJsonlLines", () => {
  let dir: string;
  let file: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "jsonl-lines-"));
    file = join(dir, "session.jsonl");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const readAll = async (chunkBytes?: number): Promise<string[]> => {
    const lines: string[] = [];
    for await (const line of readJsonlLines(file, chunkBytes)) lines.push(line);
    return lines;
  };

  test("gives the same lines at every piece size, multi-byte characters included", async () => {
    const lines = ["first", "", "a dash \u2014 and \u{1F600} an emoji", "x".repeat(100), "last"];
    await writeFile(file, lines.join("\n"));

    for (let chunkBytes = 1; chunkBytes <= 160; chunkBytes++) {
      expect(await readAll(chunkBytes)).toEqual(lines);
    }
    expect(await readAll()).toEqual(lines);
  });

  test("a final newline adds no line, and an empty or missing file has none", async () => {
    await writeFile(file, "a\nb\n");
    expect(await readAll(2)).toEqual(["a", "b"]);

    await writeFile(file, "");
    expect(await readAll()).toEqual([]);

    await rm(file);
    expect(await readAll()).toEqual([]);
  });

  test("lines appended during the read are left for the next read", async () => {
    await writeFile(file, "a\nb\nc\n");
    const seen: string[] = [];
    for await (const line of readJsonlLines(file, 2)) {
      if (seen.length === 0) await appendFile(file, "d\n");
      seen.push(line);
    }

    expect(seen).toEqual(["a", "b", "c"]);
    expect(await readAll(2)).toEqual(["a", "b", "c", "d"]);
  });

  /** Reads two bytes at a time and changes the file after the first line. */
  const readWhile = async (change: () => Promise<void>): Promise<string[]> => {
    const seen: string[] = [];
    for await (const line of readJsonlLines(file, 2)) {
      if (seen.length === 0) await change();
      seen.push(line);
    }
    return seen;
  };

  test("a file that is replaced, cut short or rewritten during the read fails the read", async () => {
    const original = "a\nb\nc\nd\n";

    await writeFile(file, original);
    const replacement = join(dir, "replacement");
    await writeFile(replacement, "other\nlines\nentirely\n");
    await expect(readWhile(() => rename(replacement, file))).rejects.toThrow(
      TranscriptChangedDuringReadError
    );

    await writeFile(file, original);
    await expect(readWhile(() => truncate(file, 3))).rejects.toThrow(
      TranscriptChangedDuringReadError
    );

    await writeFile(file, original);
    await expect(readWhile(() => writeFile(file, "1\n2\n3\n4\n5\n"))).rejects.toThrow(
      TranscriptChangedDuringReadError
    );
  });

  test("a file that is deleted during the read is still read to its end", async () => {
    await writeFile(file, "a\nb\nc\n");
    expect(await readWhile(() => rm(file))).toEqual(["a", "b", "c"]);
  });

  test("other work runs between two pieces of one file", async () => {
    await writeFile(file, "line\n".repeat(20_000));
    let turns = 0;
    let reading = true;
    const countTurn = () => {
      turns++;
      if (reading) setImmediate(countTurn);
    };
    setImmediate(countTurn);

    const turnsAtLine: number[] = [];
    for await (const _line of readJsonlLines(file, 4_096)) turnsAtLine.push(turns);
    reading = false;

    expect(turnsAtLine).toHaveLength(20_000);
    // Lines of one piece see the same turn, so each piece needs a turn of its own.
    expect(new Set(turnsAtLine).size).toBeGreaterThanOrEqual(Math.ceil((20_000 * 5) / 4_096));
  });
});
