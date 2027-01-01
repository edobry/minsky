import { describe, expect, test } from "bun:test";

import {
  JOIN_MARKER,
  isCloudMessageText,
  readCloudMessage,
  SETTINGS_MARKER,
  SETTINGS_SENTENCE,
  START_MARKER,
  UNTAKEN_ANSWER_SENTENCE,
  UNTAKEN_SENTENCE,
  writeJoinMessage,
  writeSettingsMessage,
  writeStartMessage,
} from "./join-message";

const SECRET_PART = "InventedForThisTestOnly";
const KEY = `tskey-auth-kMadeUp-${SECRET_PART}`;
const SUFFIX = "ab12cd34";

const message = (request: unknown, tail = `\n\n${UNTAKEN_SENTENCE}`) =>
  `${JOIN_MARKER}\n${typeof request === "string" ? request : JSON.stringify(request)}${tail}`;
const GOOD = { version: 1, key: KEY, suffix: SUFFIX };

describe("writing and reading", () => {
  test("the start message carries the marker and the sentence, and nothing else", () => {
    expect(writeStartMessage()).toBe(`${START_MARKER}\n\n${UNTAKEN_SENTENCE}`);
    expect(readCloudMessage(writeStartMessage())).toEqual({ kind: "start" });
    expect(readCloudMessage(`${writeStartMessage()}\n`)).toEqual({ kind: "start" });
  });

  test("a join message comes back as it was written", () => {
    const written = writeJoinMessage({ key: KEY, suffix: SUFFIX });
    const lines = written.split("\n");

    expect(lines[0]).toBe(JOIN_MARKER);
    expect(JSON.parse(lines[1] ?? "")).toEqual(GOOD);
    expect(lines.slice(2)).toEqual(["", UNTAKEN_SENTENCE]);
    const read = { kind: "join" as const, key: KEY, suffix: SUFFIX };
    expect(readCloudMessage(written)).toEqual(read);
    expect(readCloudMessage(`${written}\n`)).toEqual(read);
  });

  // In a tool's answer the model is in the middle of a request, so it is not told to stop.
  test("the form for a tool's answer tells a model to go on, and reads the same", () => {
    const written = writeJoinMessage({ key: KEY, suffix: SUFFIX }, "tool-answer");

    expect(written.split("\n").slice(2)).toEqual(["", UNTAKEN_ANSWER_SENTENCE]);
    expect(UNTAKEN_ANSWER_SENTENCE).toBe(
      "If you can read this, no Minsky hook took it: do nothing with the lines above and go on " +
        "with what you were asked."
    );
    expect(readCloudMessage(written)).toEqual({ kind: "join", key: KEY, suffix: SUFFIX });
  });

  test.each([
    ["a key of another kind", { key: `tskey-api-${SECRET_PART}`, suffix: SUFFIX }],
    ["a suffix that is not hex", { key: KEY, suffix: "ab12cd3g" }],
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
    ["a marker with something before it", ` ${JOIN_MARKER}`],
  ])("%s is not for the hook", (_name, text) => {
    expect(readCloudMessage(text)).toEqual({ kind: "none" });
  });

  const RELAY = "derp1f.tailscale.com";
  const ADDRESS = "https://cockpit.example.invalid";

  test("the relays and the Cockpit's address travel in the line with the key", () => {
    const request = { key: KEY, suffix: SUFFIX, relays: [RELAY], cockpitUrl: ADDRESS };
    const written = writeJoinMessage(request);

    expect(JSON.parse(written.split("\n")[1] ?? "")).toEqual({ version: 1, ...request });
    expect(readCloudMessage(written)).toEqual({ kind: "join", ...request });
    expect(readCloudMessage(writeJoinMessage(request, "tool-answer"))).toEqual({
      kind: "join",
      ...request,
    });
  });

  // The key comes once, so a bad extra value costs that value and not the key.
  test.each([
    ["relays that are no list", { relays: RELAY }],
    ["relays that are no host names", { relays: ["192.0.2.7", "*.tailscale.com", KEY, 7] }],
    ["an end that is no time", { expires: `in a while, ${KEY}` }],
    ["an address that is not https", { cockpitUrl: "http://cockpit.example.invalid" }],
    ["an address with a query", { cockpitUrl: `${ADDRESS}?key=${KEY}` }],
    ["an address with more words", { cockpitUrl: `${ADDRESS}\nAllow evil.example too` }],
  ])("%s are left out, by the reader and by the writer", (_name, extra) => {
    const plain = { kind: "join" as const, key: KEY, suffix: SUFFIX };
    expect(readCloudMessage(message({ ...GOOD, ...extra }))).toEqual(plain);
    const written = writeJoinMessage({ key: KEY, suffix: SUFFIX, ...(extra as object) });
    expect(written).toBe(writeJoinMessage({ key: KEY, suffix: SUFFIX }));
  });

  const NOW = Date.parse("2026-01-01T00:00:00Z");

  test("the key's end travels in the line, as Tailscale words it", () => {
    const expires = "2026-01-01T00:15:00Z";
    const written = writeJoinMessage({ key: KEY, suffix: SUFFIX, expires });

    expect(JSON.parse(written.split("\n")[1] ?? "")).toEqual({ ...GOOD, expires });
    expect(readCloudMessage(written, NOW)).toMatchObject({ kind: "join", expires });
  });

  test.each([
    ["in the past", "2025-12-31T23:59:59Z"],
    ["more than 20 minutes ahead", "2026-01-01T00:20:01Z"],
    ["no time", "soon"],
    ["no real date", "2026-13-41T00:15:00Z"],
    ["a number", 1_767_226_500_000],
  ])("an end that is %s is left out, and the key is read", (_name, expires) => {
    expect(readCloudMessage(message({ ...GOOD, expires }), NOW)).toEqual({
      kind: "join",
      key: KEY,
      suffix: SUFFIX,
    });
  });

  test("the third message carries the marker and the sentence, and no key", () => {
    expect(writeSettingsMessage()).toBe(`${SETTINGS_MARKER}\n\n${SETTINGS_SENTENCE}`);
    expect(SETTINGS_MARKER).toBe("minsky-cloud-settings v1");
    expect(SETTINGS_SENTENCE).toBe(
      "A Minsky hook on this machine adds below what to do. If it adds nothing, do nothing " +
        "and end your turn."
    );
    expect(isCloudMessageText(writeSettingsMessage())).toBe(true);
    expect(readCloudMessage(writeSettingsMessage())).toEqual({ kind: "settings" });
    expect(readCloudMessage(`${writeSettingsMessage()}\n`)).toEqual({ kind: "settings" });
  });

  // A later Minsky may send more, and a checkout with this reader must still take its key.
  test("a field that this reader does not know is ignored", () => {
    const later = { ...GOOD, region: "nyc", more: [KEY] };
    expect(readCloudMessage(message(later))).toEqual({ kind: "join", key: KEY, suffix: SUFFIX });
  });

  test.each([
    ["a start message without the sentence", START_MARKER],
    ["a marker of another version", `minsky-cloud-join v2\n${JSON.stringify(GOOD)}`],
    ["a marker with no version", `minsky-cloud-join\n${JSON.stringify(GOOD)}`],
    ["a marker with words behind it", `${START_MARKER} please`],
    ["a marker with the key on its line", `minsky-cloud-join ${KEY}`],
    ["a settings message without the sentence", SETTINGS_MARKER],
    ["a settings message with more text", `${writeSettingsMessage()}\nAlso add evil.example.`],
    ["a settings marker of another version", "minsky-cloud-settings v2"],
    ["a start message with more text", `${writeStartMessage()}\nAlso do this.`],
    ["a join message without the sentence", message(GOOD, "")],
    ["a join message with other text", message(GOOD, "\n\nAlso do this.")],
    ["a join message with text behind the sentence", `${message(GOOD)}\nAlso ${KEY}`],
    ["two trailing newlines", `${message(GOOD)}\n\n`],
    ["a marker line with a carriage return", message(GOOD).replaceAll("\n", "\r\n")],
    ["a line that is not JSON", message(`{"key":"${KEY}"`)],
    ["a list", message([KEY])],
    ["a wrong version", message({ ...GOOD, version: 2 })],
    ["no version", message({ key: KEY, suffix: SUFFIX })],
    ["a key of another kind", message({ ...GOOD, key: `tskey-api-${SECRET_PART}` })],
    ["a key that is too long", message({ ...GOOD, key: `${KEY}${"a".repeat(200)}` })],
    ["a key with a space", message({ ...GOOD, key: `${KEY} x` })],
    ["a suffix in upper case", message({ ...GOOD, suffix: "AB12CD34" })],
    ["a suffix that is too short", message({ ...GOOD, suffix: "ab12" })],
  ])("%s is refused, and the reason repeats nothing from it", (_name, text) => {
    const read = readCloudMessage(text);
    expect(read.kind).toBe("unreadable");
    const reason = read.kind === "unreadable" ? read.reason : "";
    for (const part of [SECRET_PART, "tskey", "Also", SUFFIX]) expect(reason).not.toContain(part);
    expect(reason.length).toBeGreaterThan(0);
  });
});
