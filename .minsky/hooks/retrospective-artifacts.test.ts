import { describe, expect, test } from "bun:test";
import {
  collectWrittenArtifacts,
  extractHeredocWrites,
  isLinked,
  type WrittenArtifact,
} from "./retrospective-artifacts";
import type { TranscriptLine } from "./transcript";

function toolUse(id: string, name: string, input: Record<string, unknown>): TranscriptLine {
  return {
    type: "assistant",
    message: { content: [{ type: "tool_use", id, name, input }] },
  } as unknown as TranscriptLine;
}

function toolResult(id: string, text: string, isError = false): TranscriptLine {
  return {
    type: "user",
    message: {
      content: [{ type: "tool_result", tool_use_id: id, content: text, is_error: isError }],
    },
  } as unknown as TranscriptLine;
}

/** A call whose result says it was carried out. */
function carried(
  id: string,
  name: string,
  input: Record<string, unknown>,
  result = JSON.stringify({ success: true })
): TranscriptLine[] {
  return [toolUse(id, name, input), toolResult(id, result)];
}

describe("extractHeredocWrites", () => {
  test("reads a here-document written to a literal path", () => {
    const command = "cat > /tmp/notes/retro.md <<'EOF'\n### Triage\nProcess failure\nEOF\necho ok";
    expect(extractHeredocWrites(command)).toEqual([
      { path: "/tmp/notes/retro.md", text: "### Triage\nProcess failure" },
    ]);
  });

  test("resolves a variable assigned in the same command", () => {
    const command = [
      'B="/tmp/side notes/retro-widget"; mkdir -p "$B"',
      'cat > "$B/2-retro.md" <<EOF',
      "### Incident",
      "The widget fell over.",
      "EOF",
    ].join("\n");
    expect(extractHeredocWrites(command)).toEqual([
      {
        path: "/tmp/side notes/retro-widget/2-retro.md",
        text: "### Incident\nThe widget fell over.",
      },
    ]);
  });

  test("reads the append form and the redirect-after-delimiter form", () => {
    const append = "cat >> notes.md <<EOF\nmore\nEOF";
    const after = "cat <<'DOC' > out/retro.md\nbody\nDOC";
    expect(extractHeredocWrites(append)).toEqual([{ path: "notes.md", text: "more" }]);
    expect(extractHeredocWrites(after)).toEqual([{ path: "out/retro.md", text: "body" }]);
  });

  test("returns nothing for a command that writes no here-document", () => {
    expect(extractHeredocWrites("ls -la && grep -c x file.md")).toEqual([]);
  });
});

describe("collectWrittenArtifacts", () => {
  test("collects a file written with the Write tool", () => {
    const lines = carried(
      "t1",
      "Write",
      { file_path: "/tmp/retro.md", content: "### Fixes\n1. x" },
      "File created successfully at: /tmp/retro.md"
    );
    expect(collectWrittenArtifacts(lines)).toEqual([
      { kind: "file", ref: "/tmp/retro.md", text: "### Fixes\n1. x" },
    ]);
  });

  test("collects a here-document from a shell command", () => {
    const command = "cat > /tmp/r.md <<'EOF'\n### Verification\nyes\nEOF";
    const lines = carried("t1", "Bash", { command }, "");
    expect(collectWrittenArtifacts(lines)).toEqual([
      { kind: "file", ref: "/tmp/r.md", text: "### Verification\nyes" },
    ]);
  });

  test("collects a task spec patch under the task id", () => {
    const lines = carried("t1", "mcp__minsky__tasks_spec_patch", {
      taskId: "mt#9001",
      content: "### Root cause\nx",
    });
    expect(collectWrittenArtifacts(lines)).toEqual([
      { kind: "task", ref: "mt#9001", text: "### Root cause\nx" },
    ]);
  });

  test("names a created memory by the id its result returned", () => {
    const lines = [
      toolUse("t1", "mcp__minsky__memory_create", { name: "n", content: "### Incident\nx" }),
      toolResult("t1", '{"success":true,"shortId":"mem#9002","id":"x"}'),
    ];
    expect(collectWrittenArtifacts(lines)).toEqual([
      { kind: "memory", ref: "mem#9002", text: "### Incident\nx" },
    ]);
  });

  test("joins several writes to one target", () => {
    const lines = [
      ...carried("t1", "Write", { file_path: "/tmp/r.md", content: "### Triage\nMinor" }, "ok"),
      ...carried(
        "t2",
        "Edit",
        { file_path: "/tmp/r.md", old_string: "a", new_string: "### Fixes\nb" },
        "ok"
      ),
    ];
    const artifacts = collectWrittenArtifacts(lines);
    expect(artifacts).toHaveLength(1);
    expect(artifacts[0]?.text).toContain("### Triage");
    expect(artifacts[0]?.text).toContain("### Fixes");
  });

  test("marks a created task, and only a created one", () => {
    const lines = [
      ...carried(
        "t1",
        "mcp__minsky__tasks_create",
        { title: "t", spec: "## Summary\nx" },
        JSON.stringify({ success: true, taskId: "mt#9004" })
      ),
      ...carried("t2", "mcp__minsky__tasks_edit", {
        taskId: "mt#9001",
        specContent: "y",
        execute: true,
      }),
    ];
    expect(collectWrittenArtifacts(lines)).toEqual([
      { kind: "task", ref: "mt#9004", text: "## Summary\nx", created: true },
      { kind: "task", ref: "mt#9001", text: "y" },
    ]);
  });

  const SPEC_PATCH = "mcp__minsky__tasks_spec_patch";
  const patchInput = { taskId: "mt#9001", content: "## Success Criteria\n- [ ] x" };
  const fileInput = { sessionId: "s", path: "r.md", content: "### Fixes\nx" };
  /** A call whose result is flagged as an error. */
  const errored = (name: string, input: Record<string, unknown>, text: string) => [
    toolUse("t1", name, input),
    toolResult("t1", text, true),
  ];
  const notCarriedOut: Array<[string, TranscriptLine[]]> = [
    [
      "a refused spec patch",
      carried(
        "t1",
        SPEC_PATCH,
        patchInput,
        JSON.stringify({ success: false, error: "Nothing was saved." })
      ),
    ],
    ["a failed call", errored(SPEC_PATCH, patchInput, "Tool execution failed")],
    [
      "a dry-run",
      carried(
        "t1",
        SPEC_PATCH,
        { ...patchInput, dryRun: true },
        JSON.stringify({ success: true, dryRun: true, preview: "x" })
      ),
    ],
    [
      "a task edit without execute, which only previews",
      carried("t1", "mcp__minsky__tasks_edit", { taskId: "mt#9001", specContent: "x" }),
    ],
    ["a result that cannot be read", carried("t1", "session_write_file", fileInput, "garbled")],
    ["a call with no result", [toolUse("t1", "session_write_file", fileInput)]],
    [
      "a write a hook denied",
      errored("Write", { file_path: "/tmp/r.md", content: "x" }, "PreToolUse:Write hook error"),
    ],
    [
      "a here-document in a command still running in the background",
      carried(
        "t1",
        "Bash",
        { command: "cat > /tmp/r.md <<'EOF'\nx\nEOF" },
        "Command running in background with ID: b1."
      ),
    ],
  ];
  for (const [what, lines] of notCarriedOut) {
    test(`does not collect ${what}`, () => {
      expect(collectWrittenArtifacts(lines)).toEqual([]);
    });
  }

  test("skips a write with no text and a create with no returned id", () => {
    const lines = [
      toolUse("t1", "Write", { file_path: "/tmp/r.md" }),
      toolUse("t2", "mcp__minsky__memory_create", { content: "### Incident" }),
      toolUse("t3", "Read", { file_path: "/tmp/other.md" }),
    ];
    expect(collectWrittenArtifacts(lines)).toEqual([]);
  });

  test("survives malformed tool input", () => {
    const lines = [
      toolUse("t1", "Bash", { command: 42 as unknown as string }),
      {
        type: "assistant",
        message: { content: [null, { type: "tool_use" }] },
      } as unknown as TranscriptLine,
    ];
    expect(collectWrittenArtifacts(lines)).toEqual([]);
  });
});

describe("isLinked", () => {
  const file: WrittenArtifact = { kind: "file", ref: "/tmp/notes/retro-widget.md", text: "" };
  const task: WrittenArtifact = { kind: "task", ref: "mt#9001", text: "" };
  const memory: WrittenArtifact = { kind: "memory", ref: "mem#9002", text: "" };

  test("a file counts by its full path or its file name", () => {
    expect(isLinked(file, "The full version is in /tmp/notes/retro-widget.md.")).toBe(true);
    expect(isLinked(file, "See `retro-widget.md` for all parts.")).toBe(true);
    expect(isLinked(file, "I wrote the retrospective to a file.")).toBe(false);
  });

  test("a task counts by its id, plain or percent-encoded", () => {
    expect(isLinked(task, "Recorded on mt#9001.")).toBe(true);
    expect(isLinked(task, "[the task](minsky://task/mt%239001)")).toBe(true);
    expect(isLinked(task, "Recorded on mt#90011.")).toBe(false);
  });

  test("a memory patched by its uuid is still linked by its short number", () => {
    const uuid = "11111111-2222-4333-8444-555555555555";
    const lines = [
      toolUse("t1", "mcp__minsky__memory_patch", { id: uuid, section: "Recurrences", text: "x" }),
      toolResult(
        "t1",
        JSON.stringify({ success: true, memory: { id: uuid, shortId: "mem#9003" } })
      ),
    ];
    const [memoryByUuid] = collectWrittenArtifacts(lines);
    expect(memoryByUuid?.ref).toBe("mem#9003");
    expect(isLinked(memoryByUuid as WrittenArtifact, "Appended to mem#9003.")).toBe(true);
    expect(isLinked(memoryByUuid as WrittenArtifact, `Appended to ${uuid}.`)).toBe(true);
    expect(isLinked(memoryByUuid as WrittenArtifact, "Appended to mem#90031.")).toBe(false);
  });

  test("a memory patched by uuid with no short number in the result keeps the uuid", () => {
    const uuid = "11111111-2222-4333-8444-555555555555";
    const lines = [
      toolUse("t1", "mcp__minsky__memory_patch", { id: uuid, section: "Recurrences", text: "x" }),
      toolResult("t1", JSON.stringify({ success: true, content: "see mem#7" })),
    ];
    const [memoryByUuid] = collectWrittenArtifacts(lines);
    expect(memoryByUuid?.ref).toBe(uuid);
    expect(isLinked(memoryByUuid as WrittenArtifact, "See mem#7.")).toBe(false);
  });

  test("a memory counts by its short id", () => {
    expect(isLinked(memory, "Saved as mem#9002.")).toBe(true);
    expect(isLinked(memory, "Saved a memory.")).toBe(false);
  });
});
