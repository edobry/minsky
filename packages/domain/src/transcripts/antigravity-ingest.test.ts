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
const PLANNER = "PLANNER_RESPONSE";
const claim = { ...message, origin: { kind: "human" }, trusted: true };
const project = (records: unknown[], trusted?: ReadonlySet<string>) =>
  projectAntigravityConversation(ID, records, trusted);

describe("supplied Antigravity projection", () => {
  test("keep the stored line and replay identity when raw steps include native usage", () => {
    const record = {
      type: PLANNER,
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
          // Until 31 December 2026 these were left out of the line. No Antigravity chat was stored
          // by then, and the database has to answer without the file.
          fields: { input_tokens: 10, cache_read_tokens: 80, output_tokens: 7 },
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
        type: PLANNER,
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

  describe("steps as Antigravity writes them", () => {
    const TIMES = "Created At: 2026-01-01T00:00:01Z\nCompleted At: 2026-01-01T00:00:02Z";
    const answer = {
      type: PLANNER,
      step_index: 1,
      created_at: TIME,
      status: "DONE",
      thinking: "First look.",
      content: "Looking.",
      tool_calls: [
        { name: "run_command", args: { CommandLine: "ls", WaitMsBeforeAsync: 500 } },
        {
          name: "call_mcp_tool",
          args: { ServerName: "minsky", ToolName: "tasks_get", Arguments: { taskId: "mt#1" } },
        },
      ],
    };
    const { content: _spoken, ...silent } = answer;
    const result = (step_index: number, content: string, over = {}) => ({
      type: "GENERIC",
      step_index,
      created_at: TIME,
      status: "DONE",
      content: `${TIMES}\n${content}`,
      ...over,
    });
    const content = (line?: { message?: unknown }) =>
      (line?.message as { content: Record<string, unknown>[] } | undefined)?.content;

    test("calls carry Claude Code's names and fields, with the rest beside them", () => {
      const [line] = project([answer]);
      expect(line?.antigravity).toMatchObject({ fields: { thinking: "First look." } });
      expect(content(line)).toEqual([
        { type: "text", text: "Looking." },
        {
          type: "tool_use",
          id: expect.any(String),
          name: "Bash",
          input: { command: "ls" },
          antigravity: { name: "run_command", args: { WaitMsBeforeAsync: 500 } },
        },
        {
          type: "tool_use",
          id: expect.any(String),
          name: "mcp__minsky__tasks_get",
          input: { taskId: "mt#1" },
          antigravity: {
            name: "call_mcp_tool",
            args: { ServerName: "minsky", ToolName: "tasks_get" },
          },
        },
      ]);
    });

    test("a result answers its call, says whether it failed, and keeps its times", () => {
      const failed = "Command exited with code 2.\n\nCommand output:\nno";
      const [line, first, second] = project([
        answer,
        result(2, failed, { exit_code: 2 }),
        result(3, '{"success":true}'),
      ]);
      const ids = content(line)?.flatMap((block) => block.id ?? []);
      expect(first).toMatchObject({
        type: "user",
        origin: { kind: "tool" },
        antigravity: { status: "DONE", times: TIMES, fields: { exit_code: 2 } },
      });
      expect([...(content(first) ?? []), ...(content(second) ?? [])]).toEqual([
        { type: "tool_result", tool_use_id: ids?.[0], content: failed, is_error: true },
        {
          type: "tool_result",
          tool_use_id: ids?.[1],
          content: '{"success":true}',
          is_error: false,
        },
      ]);
    });

    test("a call that still runs has a result without an outcome", () => {
      const [, running] = project([answer, result(2, "Tool is running", { status: "RUNNING" })]);
      expect(content(running)?.[0]).not.toHaveProperty("is_error");
    });

    test("a prompt is stored as it was typed, and what stood around it beside it", () => {
      const around =
        "<ADDITIONAL_METADATA>\nThe current local time is noon.\n</ADDITIONAL_METADATA>";
      const typed = `<USER_REQUEST>\nFix the parser\n</USER_REQUEST>\n${around}`;
      const [line] = project([{ ...message, content: typed }]);
      expect(content(line)).toEqual([{ type: "text", text: "Fix the parser" }]);
      expect(line?.antigravity).toMatchObject({ around });
    });

    test("an argument is left out only where the translation holds it", () => {
      const same = {
        name: "edit_file",
        args: { Path: "file:///a/my%20b", Target: "x", Replacement: "x", ArtifactMetadata: "x" },
      };
      const [line] = project([{ ...silent, tool_calls: [same] }]);
      expect(content(line)).toEqual([
        {
          type: "tool_use",
          id: expect.any(String),
          name: "Edit",
          input: { file_path: "/a/my b", old_string: "x", new_string: "x" },
          antigravity: {
            name: "edit_file",
            args: { Path: "file:///a/my%20b", ArtifactMetadata: "x" },
          },
        },
      ]);
    });

    test("values of another form and unknown members of a call are kept", () => {
      const odd = { name: "run_command", args: { CommandLine: "ls" }, priority: 3 };
      const [first, second] = project([
        { ...silent, tool_calls: [odd] },
        { type: "GENERIC", step_index: "7", created_at: TIME, status: 5, content: "x" },
      ]);
      expect(content(first)?.[0]).toMatchObject({ name: "Bash", fields: { priority: 3 } });
      expect(second?.antigravity).toMatchObject({ fields: { step_index: "7", status: 5 } });
      const unread = [{ args: { CommandLine: "ls" } }];
      const [third] = project([{ ...answer, tool_calls: unread }]);
      expect(third?.antigravity).toMatchObject({ unreadCalls: 1, fields: { tool_calls: unread } });
    });

    test("fields nobody knows yet are kept and filtered", () => {
      const token = `ghp_${"e".repeat(36)}`;
      const [line] = project([{ ...message, brand_new: { note: token } }]);
      expect(line?.antigravity).toMatchObject({
        fields: { brand_new: { note: expect.any(String) } },
      });
      expect(JSON.stringify(line)).not.toContain(token);
    });
  });
});
