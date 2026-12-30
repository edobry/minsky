// The replay of trial records, checked without Python and without files: each test hands it
// stand-ins for the two sides.
import { describe, expect, test } from "bun:test";
import { PyDict, type PyValue } from "../py/values";
import { hashOfBytes, READS, type RecordSides, replayRecords } from "./records";

const USAGE = "claude_usage";
const SECRET = "what the record says";

function record(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/** What a side makes of bytes: their hash, and a stand-in for a hashed result. */
function made(bytes: Uint8Array, usage: string): PyDict {
  return new PyDict([
    ["bytes", hashOfBytes(bytes)],
    [USAGE, ["returned", usage]],
  ]);
}

/** Two sides that read `files` by name. Python answers `usage` for every record. */
function sides(files: Record<string, Uint8Array>, usage = "same"): RecordSides {
  const bytesOf = (file: string): Uint8Array => files[file] ?? new Uint8Array();
  return {
    read: bytesOf,
    python: (file) => Promise.resolve(made(bytesOf(file), usage)),
    port: (bytes) => made(bytes, "same"),
  };
}

describe("replaying trial records", () => {
  test("every record both sides read alike is compared, and equal answers are no difference", async () => {
    const files = { a: record("one"), b: record("two") };
    const replay = await replayRecords(["a", "b"], sides(files));
    expect(replay).toEqual({ compared: 2, differing: [], unsettled: [] });
  });

  test("a difference names the record by its position and what differs, and nothing of the record", async () => {
    const files = { a: record(SECRET), b: record(SECRET) };
    const replay = await replayRecords(["a", "b"], sides(files, "other"));
    expect(replay.differing).toEqual([`record 0: ${USAGE}`, `record 1: ${USAGE}`]);
    expect(replay.differing.join(" ")).not.toContain(SECRET);
    expect(replay.differing.join(" ")).not.toContain("other");
  });

  test("a record that grew between the two reads is read again, and then compared", async () => {
    const shorter = record("one");
    const longer = record("one\ntwo");
    let reads = 0;
    const growing: RecordSides = {
      // The port's side reads before the record grew, once.
      read: () => {
        reads += 1;
        return reads === 1 ? shorter : longer;
      },
      python: () => Promise.resolve(made(longer, "same")),
      port: (bytes) => made(bytes, "same"),
    };
    const replay = await replayRecords(["a"], growing);
    expect(replay).toEqual({ compared: 1, differing: [], unsettled: [] });
    expect(reads).toBe(2);
  });

  test("a record that never settles is reported, and is not left out as if it had passed", async () => {
    const atRest = record("done");
    let reads = 0;
    const racing: RecordSides = {
      // Record `a` holds something new at every read; record `b` is at rest.
      read: (file) => {
        if (file === "b") return atRest;
        reads += 1;
        return record(`read ${reads}`);
      },
      python: (file) =>
        Promise.resolve(made(file === "b" ? atRest : record("another moment"), "same")),
      port: (bytes) => made(bytes, "same"),
    };
    const replay = await replayRecords(["a", "b"], racing);
    expect(replay).toEqual({ compared: 1, differing: [], unsettled: ["record 0"] });
    expect(reads).toBe(READS);
  });

  test("an answer that is no dict, or carries no hash of the bytes, is a difference", async () => {
    const files = { a: record("one") };
    const noDict: PyValue = "text";
    const first = await replayRecords(["a"], {
      ...sides(files),
      python: () => Promise.resolve(noDict),
    });
    expect(first.differing).toEqual(["record 0: the adapter's answer"]);
    const second = await replayRecords(["a"], {
      ...sides(files),
      python: () => Promise.resolve(new PyDict([[USAGE, ["returned", "same"]]])),
    });
    expect(second.differing).toEqual(["record 0: bytes"]);
    expect(second.unsettled).toEqual([]);
  });
});
