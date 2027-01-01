import { describe, expect, test } from "bun:test";
import {
  readAuthoredText,
  runCheck,
  toolSucceeded,
  visibleTextsInWindow,
  TARGET_TOOLS,
} from "./visible-chat-claim";
import type { ToolHookInput } from "./types";
import type { TranscriptLine } from "./transcript";

function toolInput(partial: Partial<ToolHookInput>): ToolHookInput {
  return {
    tool_name: "mcp__minsky__tasks_spec_patch",
    tool_input: {},
    session_id: "sess",
    cwd: "/tmp",
    hook_event_name: "PostToolUse",
    ...partial,
  };
}

describe("visible-chat-claim hook", () => {
  test("targets the five write tools", () => {
    expect(TARGET_TOOLS.size).toBe(5);
  });

  test("reads authored text per tool field", () => {
    expect(
      readAuthoredText(toolInput({ tool_input: { content: "told him in the chat at noon" } }))
    ).toContain("told him");
  });

  test("dry-run and failed results do not run the check", () => {
    expect(toolSucceeded(toolInput({ tool_result: { success: true, dryRun: true } }))).toBe(false);
    expect(toolSucceeded(toolInput({ tool_result: { success: false } }))).toBe(false);
    expect(toolSucceeded(toolInput({ tool_result: { success: true } }))).toBe(true);
  });

  test("windows visible assistant text by timestamp", () => {
    const now = Date.now();
    const iso = new Date(now).toISOString();
    const lines = [
      {
        type: "assistant",
        timestamp: iso,
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Checking paste handling." }],
        },
      },
    ];
    expect(visibleTextsInWindow(lines, now)).toHaveLength(1);
  });

  test("warns when claim lacks visible evidence in the writer transcript", () => {
    const now = 1_700_000_000_000;
    const iso = new Date(now).toISOString();
    const lines: TranscriptLine[] = [
      {
        type: "assistant",
        timestamp: iso,
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Short progress only." }],
        },
      },
    ];

    const warnings = runCheck(
      toolInput({
        tool_input: {
          content: "The downsides were written to him in the chat at 03:14 UTC.",
        },
        tool_result: { success: true },
        transcript_path: "/fake/parent.jsonl",
      }),
      {
        nowMs: () => now,
        candidatesFn: () => ["/fake/parent.jsonl"],
        parseTranscriptFn: () => lines,
      }
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("downsides");
  });

  test("no transcript path yields no warnings", () => {
    expect(
      runCheck(
        toolInput({
          tool_input: {
            content: "The downsides were written to him in the chat at 03:14 UTC.",
          },
          tool_result: { success: true },
        })
      )
    ).toEqual([]);
  });
});
