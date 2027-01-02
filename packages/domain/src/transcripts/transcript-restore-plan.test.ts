import { describe, expect, test } from "bun:test";
import { encode } from "gpt-tokenizer/encoding/cl100k_base";
import type { RawTurnLine } from "./transcript-source";
import { buildEmbedText } from "./per-turn-embedding-pipeline";
import { extractTurns } from "./turn-extractor";
import {
  planTranscriptRestore,
  totalRestoreCounts,
  type RestoreCounts,
} from "./transcript-restore-plan";

const timestamp = "2026-01-01T10:00:00Z";
const line = (uuid: string, type = "user", text = uuid): RawTurnLine => ({
  uuid,
  type,
  timestamp,
  message: { role: type, content: text },
});
const answer = (uuid: string, text = uuid): RawTurnLine => ({
  ...line(uuid, "assistant"),
  message: { id: uuid, content: text },
});
const capture = (...lines: RawTurnLine[]) =>
  lines.map((line, lineOrdinal) => ({ lineOrdinal, line }));
const countTokens = (text: string) => encode(text).length;
const plan = (all: RawTurnLine[], readable: RawTurnLine[] = []) =>
  planTranscriptRestore(
    { captured: capture(...all).reverse(), readable, launch: null },
    countTokens
  );
const start = line("first");
const reply = answer("answer");
const end = { ...line("later"), timestamp: "2026-01-01T09:00:00Z" };
const queued: RawTurnLine = {
  type: "attachment",
  uuid: "waiting",
  timestamp,
  attachment: { type: "queued_command", prompt: "keep this", origin: { kind: "human" } },
};
const zero = {
  missingLines: 0,
  affectedChats: 0,
  addedTurns: 0,
  renumberedTurns: 0,
  textChanges: 0,
  ambiguousTurns: 0,
  embeddings: 0,
  tokens: 0,
};

describe("planTranscriptRestore", () => {
  test("restores each missing UUID once by capture order regardless of time", () => {
    const result = plan([start, reply, reply, end], [end]);
    expect(result.candidate()).toEqual([start, reply, end]);
    expect(result.counts).toEqual({
      ...zero,
      missingLines: 2,
      affectedChats: 1,
      addedTurns: 1,
      renumberedTurns: 1,
      embeddings: 2,
      tokens: countTokens("first\n\nanswer") + countTokens("later"),
    });
    expect(plan([start, reply, reply, end], result.candidate()).counts).toEqual(zero);
  });
  test("uses UUIDs to track repeated text and a shifted tool call, charging only changed text slots", () => {
    const tool = {
      type: "assistant",
      uuid: "tool",
      timestamp,
      message: { content: [{ type: "tool_use", id: "call", name: "Read", input: { a: 1 } }] },
    };
    const copy = line("copy", "user", "first");
    const result = plan([start, reply, copy, tool], [copy, tool]);
    expect(extractTurns(result.candidate())[1]?.toolCalls).toMatchObject([{ name: "Read" }]);
    expect(result.counts).toMatchObject({
      addedTurns: 1,
      renumberedTurns: 1,
      textChanges: 0,
      embeddings: 2,
    });
    const repeated = plan(
      [start, reply, copy, answer("second", "answer")],
      [copy, answer("second", "answer")]
    );
    expect(repeated.counts).toMatchObject({
      renumberedTurns: 1,
      embeddings: 1,
      tokens: countTokens("first\n\nanswer"),
    });
    expect(plan([tool]).counts).toMatchObject({ addedTurns: 1, embeddings: 0, tokens: 0 });
  });
  test("counts text restored to a surviving turn separately from an added turn", () => {
    expect(plan([start, reply], [reply]).counts).toMatchObject({
      addedTurns: 0,
      textChanges: 1,
      embeddings: 1,
    });
    expect(plan([start, reply], [start]).counts).toMatchObject({
      addedTurns: 0,
      textChanges: 1,
      embeddings: 1,
    });
  });
  test("marks a split across two surviving source lines as ambiguous", () => {
    const result = plan([start, answer("inserted"), reply], [start, reply]);
    expect(result.counts).toMatchObject({
      ambiguousTurns: 1,
      renumberedTurns: 0,
      textChanges: 0,
      embeddings: 2,
    });
  });
  test("preserves readable redactions, omits sidecars, malformed times and missing queued lines", () => {
    const redacted = line("first", "user", "[REDACTED:example]");
    const result = plan(
      [
        start,
        { type: "last-prompt" },
        queued,
        { ...line("missing-time"), timestamp: undefined },
        { ...line("invalid"), timestamp: "bad" },
        line("other", "system"),
        reply,
      ],
      [redacted]
    );
    expect(result.candidate()).toEqual([redacted, reply]);
    expect(JSON.parse(JSON.stringify(result))).toEqual({ counts: result.counts });
  });
  test("does not expose a synthetic credential to the token counter or candidate", () => {
    const example = `ghp_${"a".repeat(36)}`;
    const inputs: string[] = [];
    const result = planTranscriptRestore(
      { captured: capture(line("sample", "user", example)), readable: [], launch: null },
      (text) => {
        inputs.push(text);
        return countTokens(text);
      }
    );
    expect(inputs).toHaveLength(1);
    expect(inputs.some((text) => text.includes(example))).toBe(false);
    expect(JSON.stringify(result.candidate()).includes(example)).toBe(false);
  });
  test("keeps readable queued content and refuses to move its turn", () => {
    const existing = [start, reply, queued, end, answer("close")];
    expect(plan([...existing, line("append")], existing).candidate()).toEqual([
      ...existing,
      line("append"),
    ]);
    expect(plan([start, reply, queued, end], [start, reply, queued, end]).candidate()).toEqual([
      start,
      reply,
      queued,
      end,
    ]);
    expect(() => plan([start, reply, queued, end], [queued, end])).toThrow("queued");
  });
  test("rejects duplicate positions, missing ordinals and missing or contradictory identities", () => {
    const check = (captured: ReturnType<typeof capture>) =>
      planTranscriptRestore({ captured, readable: [], launch: null }, countTokens);
    expect(() => check([...capture(start), ...capture(reply)])).toThrow("order");
    expect(() => check([{ line: start, lineOrdinal: 2 }])).toThrow("order");
    expect(() => plan([{ ...start, uuid: " " }])).toThrow("identity");
    expect(() => plan([start, line("first", "user", "changed")])).toThrow("conflict");
    expect(() => plan([start, reply], [reply, start])).toThrow("order");
    expect(() => plan([start], [reply])).toThrow("order");
    expect(() => plan([start], [start, start])).toThrow("identity");
    expect(() => plan([start], [answer("first")])).toThrow("conflict");
  });
  test("rejects conflicting message, lineage and tool identities but keeps redacted text", () => {
    const conflict = "identity conflict";
    const other = { ...answer("different"), uuid: reply.uuid };
    expect(() => plan([reply], [other])).toThrow(conflict);
    expect(() => plan([reply], [line("answer", "assistant")])).toThrow(conflict);
    expect(() => plan([reply], [{ ...reply, parentUuid: "parent" }])).toThrow(conflict);
    const tool = (id: string) => ({
      ...reply,
      message: { id: reply.uuid, content: [{ type: "tool_use", id, name: "Read" }] },
    });
    expect(() => plan([tool("a")], [tool("b")])).toThrow(conflict);
    const hidden = answer("answer", "[REDACTED]");
    expect(plan([reply], [hidden]).candidate()).toEqual([hidden]);
  });
  test("passes only actual changed inputs to the local counter and masks counter errors", () => {
    const input = { captured: capture(start, reply), readable: [start], launch: null };
    expect(() =>
      planTranscriptRestore(input, () => {
        throw new Error("private content");
      })
    ).toThrow(/^Invalid token count$/);
    expect(() => planTranscriptRestore(input, () => -1)).toThrow("token");
    expect(
      planTranscriptRestore({ ...input, readable: [start, reply] }, () => {
        throw new Error("unused");
      }).counts
    ).toEqual(zero);
  });
  test("generated chat plans match full extraction and embedding inputs and sum across chats", () => {
    const reports: RestoreCounts[] = [];
    let tokens = 0;
    for (let size = 1; size <= 12; size++) {
      const lines = Array.from({ length: size }, (_, i) => [line(`u${i}`), answer(`a${i}`)]).flat();
      const inputs: string[] = [];
      const result = planTranscriptRestore(
        {
          captured: capture(...lines),
          readable: lines.slice(2),
          launch: { parentAgentSessionId: "parent", parentToolUseId: "launch" },
        },
        (text) => {
          inputs.push(text);
          return countTokens(text);
        }
      );
      const turns = extractTurns(lines);
      expect(extractTurns(result.candidate())).toEqual(turns);
      expect(result.candidate()).toEqual(lines);
      expect(inputs).toEqual(turns.map((t) => buildEmbedText(t.userText, t.assistantText)));
      reports.push(result.counts);
      tokens += inputs.reduce((n, text) => n + countTokens(text), 0);
    }
    expect(totalRestoreCounts(reports)).toEqual({
      ...zero,
      affectedChats: 12,
      missingLines: 24,
      addedTurns: 12,
      renumberedTurns: 66,
      embeddings: 78,
      tokens,
    });
    expect(totalRestoreCounts([])).toEqual(zero);
  });
});
