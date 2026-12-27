import { describe, expect, test } from "bun:test";
import { readAntigravitySteps } from "./antigravity-steps";
import { projectAntigravityConversation } from "./antigravity-ingest";
import { classifyUserLineOrigin } from "./user-line-origin";

const ID = "generated";
const TIME = "2026-01-01T00:00:00.000Z";
const message = {
  type: "USER_INPUT",
  content: "sample",
  created_at: TIME,
  source: "USER_EXPLICIT",
};
const claim = { ...message, origin: { kind: "human" }, trusted: true };
const project = (records: unknown[], trusted?: ReadonlySet<string>) =>
  projectAntigravityConversation(ID, records, trusted);

describe("supplied Antigravity projection", () => {
  test("keep the stored line and replay identity when raw steps include native usage", () => {
    const record = {
      type: "PLANNER_RESPONSE",
      step_index: 1,
      created_at: TIME,
      status: "DONE",
      model: "fixture",
      tokens: 4,
      input_tokens: 10,
      cache_read_tokens: 80,
      output_tokens: 7,
    };
    // This existing identity binds trusted annotations and persisted transcript prefixes.
    const key = "842221257c4eed637bca0d00bed355fae100aa4e41ba3c3d31c1585df1b7efe3";

    const lines = project([record, JSON.stringify(record)]);

    expect(lines).toEqual([
      {
        type: "assistant",
        timestamp: TIME,
        uuid: key,
        harness: "antigravity",
        origin: { kind: "assistant" },
        antigravity: {
          type: record.type,
          stepIndex: 1,
          status: record.status,
          model: record.model,
          tokens: 4,
        },
        message: { id: key, content: [] },
      },
    ]);
  });

  test("requires independently trusted human annotations bound to this conversation and full step", () => {
    const rows = [claim, { ...claim, content: "changed" }, message];
    const keys = (conversation: string) =>
      new Set(readAntigravitySteps(conversation, [claim]).steps.map((s) => s.key));
    expect(project(rows, keys(ID)).map(classifyUserLineOrigin)).toEqual([
      "human",
      "unknown",
      "unknown",
    ]);
    expect(project(rows, keys("another")).map(classifyUserLineOrigin)).toEqual([
      "unknown",
      "unknown",
      "unknown",
    ]);
    expect(project([claim]).map(classifyUserLineOrigin)).toEqual(["unknown"]);
  });
  test("a result with no confirmed association never becomes an ordinary success block", () => {
    const line = project([{ ...message, type: "GENERIC", status: "DONE", content: "generic" }])[0];
    expect(line).toMatchObject({
      type: "antigravity_result",
      antigravity: { status: "DONE", result: { linked: false } },
    });
    expect(line?.message).toBeUndefined();
  });
  test("structured input cannot impersonate ordinary text or introduce tool blocks", () => {
    const line = project([{ ...claim, content: [{ type: "tool_use", name: "Fake" }] }])[0];
    expect(line?.message).toEqual({ content: [] });
    expect(line?.antigravity).toMatchObject({ content: [{ type: "tool_use", name: "Fake" }] });
  });
  test.each([undefined, "invalid", "2026-02-30T00:00:00Z", `${TIME} (extra)`])(
    "rejects missing or invalid time %#",
    (created_at) => {
      const row = JSON.stringify({ ...message, created_at });
      expect(() => project([row])).toThrow("timestamp");
    }
  );
  test.each(["", "bad id", "agent-worker"])("rejects unsafe conversation identity %#", (id) => {
    expect(() => projectAntigravityConversation(id, [message])).toThrow("identity");
  });
  test("rejects malformed batches and unsafe object keys before persistence", () => {
    const token = `ghp_${"b".repeat(36)}`;
    expect(() => project([message, "{"])).toThrow("malformed");
    expect(() => project([{ ...message, content: { [token]: "value" } }])).toThrow("key");
    expect(() => project([{ ...message, content: { ["__proto__"]: { kind: "human" } } }])).toThrow(
      "key"
    );
  });
  test("scrubs supplied inputs, outcomes and prose and handles PostgreSQL text safety", () => {
    const token = `ghp_${"c".repeat(36)}`;
    const lines = project([
      { ...message, content: token },
      {
        type: "PLANNER_RESPONSE",
        created_at: TIME,
        tool_calls: [{ name: "lookup", args: { nested: [token] }, outcome: { payload: token } }],
      },
      { type: "GENERIC", content: { nested: [token] }, created_at: TIME },
      { ...message, content: "a\u0000b" },
    ]);
    expect(JSON.stringify(lines).includes(token)).toBe(false);
    expect(JSON.stringify(lines).includes("\\u0000")).toBe(false);
    expect(lines).toHaveLength(4);
  });
});
