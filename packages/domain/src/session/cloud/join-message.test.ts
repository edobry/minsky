import { describe, expect, test } from "bun:test";

import {
  JOIN_MARKER,
  readCloudMessage,
  START_MARKER,
  UNTAKEN_SENTENCE,
  writeJoinMessage,
  writeStartMessage,
} from "./join-message";

const SECRET_PART = "InventedForThisTestOnly";
const KEY = `tskey-auth-kMadeUp-${SECRET_PART}`;
const SUFFIX = "ab12cd34";
const ADDRESS = "https://cockpit.example.invalid";

const message = (request: unknown, tail = `\n\n${UNTAKEN_SENTENCE}`) =>
  `${JOIN_MARKER}\n${typeof request === "string" ? request : JSON.stringify(request)}${tail}`;
const GOOD = { version: 1, key: KEY, suffix: SUFFIX };

describe("writing and reading", () => {
  test("the start message carries the marker and the sentence, and nothing else", () => {
    expect(writeStartMessage()).toBe(`${START_MARKER}\n\n${UNTAKEN_SENTENCE}`);
    expect(readCloudMessage(writeStartMessage())).toEqual({ kind: "start" });
    expect(readCloudMessage(`${writeStartMessage()}\n`)).toEqual({ kind: "start" });
  });

  test.each([
    ["without an address", {}],
    ["with an address", { cockpitUrl: ADDRESS }],
  ])("a join message %s comes back as it was written", (_name, extra) => {
    const written = writeJoinMessage({ key: KEY, suffix: SUFFIX, ...extra });
    const lines = written.split("\n");

    expect(lines[0]).toBe(JOIN_MARKER);
    expect(JSON.parse(lines[1] ?? "")).toEqual({ ...GOOD, ...extra });
    expect(lines.slice(2)).toEqual(["", UNTAKEN_SENTENCE]);
    const read = { kind: "join" as const, key: KEY, suffix: SUFFIX, ...extra };
    expect(readCloudMessage(written)).toEqual(read);
    expect(readCloudMessage(`${written}\n`)).toEqual(read);
  });

  test.each([
    ["a key of another kind", { key: `tskey-api-${SECRET_PART}`, suffix: SUFFIX }],
    ["a suffix that is not hex", { key: KEY, suffix: "ab12cd3g" }],
    ["an http address", { key: KEY, suffix: SUFFIX, cockpitUrl: "http://cockpit.example" }],
  ])("the writer refuses %s without quoting it", (_name, request) => {
    expect(() => writeJoinMessage(request)).toThrow(/^The join message/);
    try {
      writeJoinMessage(request);
    } catch (error) {
      expect(String(error)).not.toContain(SECRET_PART);
    }
  });

  test.each([
    ["an ordinary message", "Please run the tests."],
    ["an empty message", ""],
    ["a marker further down", `Read this:\n${JOIN_MARKER}`],
    ["a marker of another version", `minsky-cloud-join v2\n{}`],
    ["a marker with words behind it", `${START_MARKER} please`],
  ])("%s is not for the hook", (_name, text) => {
    expect(readCloudMessage(text)).toEqual({ kind: "none" });
  });

  test.each([
    ["a start message without the sentence", START_MARKER],
    ["a start message with more text", `${writeStartMessage()}\nAlso do this.`],
    ["a join message without the sentence", message(GOOD, "")],
    ["a join message with other text", message(GOOD, "\n\nAlso do this.")],
    ["a join message with text behind the sentence", `${message(GOOD)}\nAlso ${KEY}`],
    ["two trailing newlines", `${message(GOOD)}\n\n`],
    ["a marker line with a carriage return", message(GOOD).replaceAll("\n", "\r\n")],
    ["a line that is not JSON", message(`{"key":"${KEY}"`)],
    ["a list", message([KEY])],
    ["an unknown field", message({ ...GOOD, [KEY]: true })],
    ["a wrong version", message({ ...GOOD, version: 2 })],
    ["no version", message({ key: KEY, suffix: SUFFIX })],
    ["a key of another kind", message({ ...GOOD, key: `tskey-api-${SECRET_PART}` })],
    ["a key that is too long", message({ ...GOOD, key: `${KEY}${"a".repeat(200)}` })],
    ["a key with a space", message({ ...GOOD, key: `${KEY} x` })],
    ["a suffix in upper case", message({ ...GOOD, suffix: "AB12CD34" })],
    ["a suffix that is too short", message({ ...GOOD, suffix: "ab12" })],
    ["an http address", message({ ...GOOD, cockpitUrl: `http://${SECRET_PART}` })],
    ["an address that is none", message({ ...GOOD, cockpitUrl: `https://` })],
  ])("%s is refused, and the reason repeats nothing from it", (_name, text) => {
    const read = readCloudMessage(text);
    expect(read.kind).toBe("unreadable");
    const reason = read.kind === "unreadable" ? read.reason : "";
    for (const part of [SECRET_PART, "tskey", "Also", SUFFIX]) expect(reason).not.toContain(part);
    expect(reason.length).toBeGreaterThan(0);
  });
});
