import { describe, expect, test } from "bun:test";
import { createRenewalSignals, type RenewalIo } from "./scoped-rule-renewal";

const PID_DIR = "/state/conversation-by-pid";
const CHAT = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const AT = Date.parse("2026-12-22T10:00:00.000Z");

function fakeIo(files: Record<string, string>): RenewalIo & { lists: number } {
  const io = {
    lists: 0,
    list(dir: string) {
      io.lists += 1;
      const names = Object.keys(files)
        .filter((path) => path.startsWith(`${dir}/`))
        .map((path) => path.slice(dir.length + 1));
      if (names.length === 0) throw new Error("ENOENT");
      return names;
    },
    read(path: string) {
      const text = files[path];
      if (text === undefined) throw new Error("ENOENT");
      return text;
    },
  };
  return io;
}

/** What `writeConversationMapping` writes for one Claude Code process. */
const mapping = (conversationId: string, source: string, at: number): string =>
  JSON.stringify({ conversationId, source, updatedAt: new Date(at).toISOString() });

function signals(files: Record<string, string>, clock = { now: AT + 60_000 }) {
  const io = fakeIo(files);
  const renewedAt = createRenewalSignals({ pidMapDir: PID_DIR, now: () => clock.now, io });
  return { renewedAt, io, clock };
}

describe("when a conversation was condensed", () => {
  test("a SessionStart with source compact gives the time of the condensing", () => {
    const { renewedAt } = signals({
      [`${PID_DIR}/100.json`]: mapping(CHAT.toUpperCase(), "compact", AT),
      [`${PID_DIR}/200.json`]: mapping(OTHER, "resume", AT + 500),
      [`${PID_DIR}/300.json`]: mapping(OTHER, "startup", AT + 900),
    });
    expect(renewedAt(CHAT)).toBe(AT);
    // A start, a resume or a clear is not a condensing.
    expect(renewedAt(OTHER)).toBe(0);
  });

  test("of two processes that condensed the same conversation, the later counts", () => {
    const { renewedAt } = signals({
      [`${PID_DIR}/100.json`]: mapping(CHAT, "compact", AT),
      [`${PID_DIR}/200.json`]: mapping(CHAT, "compact", AT + 5_000),
    });
    expect(renewedAt(CHAT)).toBe(AT + 5_000);
  });

  test("a missing folder and damaged files mean nothing is known, never an error", () => {
    expect(signals({}).renewedAt(CHAT)).toBe(0);
    const { renewedAt } = signals({
      [`${PID_DIR}/100.json`]: "{not json",
      [`${PID_DIR}/101.json`]: JSON.stringify({ source: "compact" }),
      [`${PID_DIR}/102.json`]: "null",
      [`${PID_DIR}/103.json`]: JSON.stringify({ conversationId: OTHER, source: "compact" }),
      [`${PID_DIR}/104.json`]: mapping(CHAT, "compact", AT),
      [`${PID_DIR}/notes.txt`]: mapping(CHAT, "compact", AT + 99_000),
    });
    expect(renewedAt(CHAT)).toBe(AT);
    expect(renewedAt(OTHER)).toBe(0);
  });

  test("the folder is read at most once per five seconds", () => {
    const files = { [`${PID_DIR}/100.json`]: mapping(CHAT, "compact", AT) };
    const { renewedAt, io, clock } = signals(files);
    for (let call = 0; call < 50; call++) renewedAt(CHAT);
    expect(io.lists).toBe(1);

    files[`${PID_DIR}/100.json`] = mapping(CHAT, "compact", AT + 30_000);
    expect(renewedAt(CHAT)).toBe(AT);
    clock.now += 5_001;
    expect(renewedAt(CHAT)).toBe(AT + 30_000);
    expect(io.lists).toBe(2);
  });
});
