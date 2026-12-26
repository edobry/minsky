import { describe, expect, test } from "bun:test";
import { measureConversation, summarize } from "./measure-tool-output-redundancy";

const READ = "Read";
const BASH = "Bash";
const FILE = { file_path: "/private/a.ts" };
const COMMAND = { command: "bun test foo.test.ts" };
const MERGE = "mcp__minsky__session_pr_merge";
const MEMORY = "mcp__minsky__memory_search";
const COMPACT = { type: "system", subtype: "compact_boundary" };

function use(id: string, name: string, input: object, message = id) {
  return {
    type: "assistant",
    message: { id: message, content: [{ type: "tool_use", id, name, input }] },
  };
}

function result(id: string, content: unknown, isError = false) {
  return {
    type: "user",
    message: {
      content: [{ type: "tool_result", tool_use_id: id, content, is_error: isError }],
    },
  };
}

function scan(...entries: unknown[]) {
  return measureConversation(entries.map((entry) => JSON.stringify(entry)).join("\n"));
}

describe("tool output repeats", () => {
  test("recognizes three repeats and one fresh call after two seed calls", () => {
    const original = { ...FILE, offset: 10, limit: 20 };
    const measured = scan(
      use("a", READ, original),
      use("b", BASH, COMMAND),
      use("c", READ, { ...FILE, offset: 11, limit: 19 }),
      use("d", BASH, { ...COMMAND, description: "verify" }),
      use("e", BASH, { command: "bun test other.test.ts" }),
      COMPACT,
      use("f", READ, original)
    );

    expect(measured.calls).toBe(6);
    expect(measured.repeats.map((r) => r.kind)).toEqual(["read", "command", "read"]);
    expect(measured.repeats.map((r) => r.contained)).toEqual([true, false, true]);
    expect(summarize([measured]).postCompaction).toEqual({ reads: 1, rereads: 1, share: 1 });
  });

  test("counts separate message ids, including text-only requests, and joins out-of-order results", () => {
    const image = { type: "image", source: { data: "YQ==" } };
    const measured = scan(
      use("a", READ, FILE, "first"),
      use("b", BASH, COMMAND, "first"),
      result("b", "unrelated"),
      result("a", [{ type: "text", text: "é" }, image]),
      { type: "assistant", message: { id: "middle", content: [{ type: "text", text: "ok" }] } },
      COMPACT,
      use("c", READ, FILE),
      result("c", "new")
    );

    expect(measured.requests).toBe(3);
    expect(measured.repeats).toEqual([
      {
        kind: "read",
        requestsSinceOriginal: 2,
        originalBytes: Buffer.byteLength(JSON.stringify(image)) + 2,
        resultBytes: 3,
        crossedCompaction: true,
        persisted: false,
        persistedJson: false,
        persistedText: false,
        contained: true,
      },
    ]);
  });

  test("joins multiple calls and results in one message by id", () => {
    const one = use("a", READ, FILE);
    const two = use("b", BASH, COMMAND);
    const measured = scan(
      {
        type: "assistant",
        message: { id: "batch", content: [...one.message.content, ...two.message.content] },
      },
      {
        type: "user",
        message: {
          content: [...result("b", "two").message.content, ...result("a", "1").message.content],
        },
      },
      use("c", READ, FILE),
      use("d", BASH, COMMAND)
    );

    expect(measured.repeats.map((r) => r.originalBytes)).toEqual([1, 3]);
    expect(measured.repeats.map((r) => r.requestsSinceOriginal)).toEqual([1, 2]);
  });

  test("reads split UTF-8 and a final record without a newline across chunk boundaries", () => {
    const entries = [
      use("a", READ, FILE),
      result("a", "é"),
      COMPACT,
      use("b", READ, FILE),
      result("b", "漢"),
    ];
    const raw = entries.map((entry) => JSON.stringify(entry)).join("\n");
    const bytes = new TextEncoder().encode(raw);
    const chunks = [...bytes].map((byte) => Uint8Array.of(byte));

    const streamed = measureConversation(chunks);

    expect(streamed).toEqual(scan(...entries));
    expect(streamed.resultBytes).toBe(5);
    expect(streamed.repeats[0]?.crossedCompaction).toBe(true);
  });

  test("compares ranges against any earlier request, while path matches include disjoint reads", () => {
    const page = (id: string, offset: number, limit?: number) =>
      use(id, READ, { ...FILE, offset, limit });
    const measured = scan(
      page("a", 1, 10),
      page("b", 11, 5),
      page("c", 2, 2),
      page("d", 10, 2),
      page("e", 11),
      page("f", 15)
    );

    expect(measured.repeats.map((r) => r.contained)).toEqual([false, true, false, false, true]);
  });

  test("includes an unkeyable Read in the post-compaction denominator only", () => {
    const measured = scan(use("a", READ, FILE), COMPACT, use("b", READ, {}), use("c", READ, FILE));

    expect(summarize([measured]).postCompaction).toEqual({ reads: 2, rereads: 1, share: 0.5 });
  });

  test("keeps same-request repeats at zero distance and ignores replay of a tool id", () => {
    const original = use("a", BASH, COMMAND, "same");
    const measured = scan(
      original,
      original,
      use("b", BASH, COMMAND, "same"),
      result("a", "source mentions /tool-results/file.json"),
      result("b", "x")
    );

    expect(measured.calls).toBe(2);
    expect(measured.repeats[0]).toMatchObject({ requestsSinceOriginal: 0, persisted: false });
  });

  test("compares each post-compaction read to paths known before the latest boundary", () => {
    const other = { file_path: "/other" };
    const measured = scan(
      use("a", READ, FILE),
      COMPACT,
      use("b", READ, other),
      use("c", READ, other),
      use("d", READ, FILE),
      use("e", READ, FILE),
      COMPACT,
      use("f", READ, other)
    );

    expect(summarize([measured]).postCompaction).toEqual({ reads: 5, rereads: 3, share: 0.6 });
  });

  test.each([
    ["Grep", "search"],
    ["Glob", "search"],
    ["mcp__minsky__repo_search", "search"],
    ["mcp__minsky__session_grep_search", "search"],
    ["mcp__minsky__tasks_spec_get", "minskyRead"],
    ["mcp__minsky__memory_get", "minskyRead"],
    ["mcp__minsky__session_read_file", "minskyRead"],
    ["mcp__minsky__tasks_get", "minskyRead"],
  ] as const)("matches %s by all parameters, ignoring key order", (name, kind) => {
    const measured = scan(
      use("a", name, { a: 1, b: { c: 2, d: [3, 4] } }),
      use("b", name, { b: { d: [3, 4], c: 2 }, a: 1 }),
      use("c", name, { a: 1, b: { c: 2, d: [4, 3] } })
    );

    expect(measured.repeats.map((r) => r.kind)).toEqual([kind]);
  });

  test("identifies a persisted original independently of the new result and counts it once", () => {
    const preview =
      "<persisted-output>Saved to /private/tool-results/toolu_a.json\n</persisted-output>";
    const exec = "mcp__minsky__session_exec";
    const measured = scan(
      use("a", exec, COMMAND),
      result("a", [{ type: "text", text: preview }]),
      use("b", exec, COMMAND),
      result("b", "1234"),
      use("c", MEMORY, {}),
      result("c", "1234"),
      result("orphan", "x")
    );
    const report = summarize([measured]);

    expect(measured.repeats[0]?.persisted).toBe(true);
    expect(report.byClass.command).toEqual({ calls: 1, share: 1 / 3, bytes: 4 });
    expect(report.byClass.persisted).toEqual(report.byClass.command);
    expect(report.unmatchedResultBytes).toBe(1);
    expect(report.repeatByteShare).toBe(4 / (Buffer.byteLength(preview) + 9));
    expect(report.materiality).toMatchObject({ basis: "memory_search", material: true });
    expect(JSON.stringify(report)).not.toContain("/private");
    expect(JSON.stringify(report)).not.toContain(COMMAND.command);
  });

  test("a later saved result counts for subsequent reruns while distance stays anchored to the first call", () => {
    // mt#5146: only the second of three identical commands produced a saved result.
    const measured = scan(
      use("a", BASH, COMMAND),
      result("a", "first"),
      COMPACT,
      use("b", BASH, COMMAND),
      result("b", "<persisted-output>Saved to /work/tool-results/second.json\n</persisted-output>"),
      use("c", BASH, COMMAND),
      result("c", "again")
    );

    expect(measured.repeats.map((r) => r.persisted)).toEqual([false, true]);
    expect(measured.repeats[1]).toMatchObject({
      requestsSinceOriginal: 2,
      originalBytes: 5,
      crossedCompaction: true,
    });
    expect(summarize([measured]).byClass.persisted).toEqual({ calls: 1, bytes: 5, share: 1 / 3 });
  });

  test("a parallel rerun cannot see a save notice that has not arrived yet", () => {
    const measured = scan(
      use("a", READ, FILE, "batch"),
      use("b", READ, FILE, "batch"),
      result("a", "<persisted-output>Saved to /work/tool-results/first.json\n</persisted-output>"),
      result("b", "other"),
      use("c", READ, FILE)
    );

    expect(measured.repeats.map((r) => r.persisted)).toEqual([false, true]);
  });

  test("a repeat after both saved formats contributes only once to the union", () => {
    const text = "<persisted-output>folder/\nSaved to /work/tool-results/file.txt";
    const json = "<persisted-output>Saved to /work/tool-results/file.json";
    const measured = scan(
      use("a", BASH, COMMAND),
      result("a", text),
      use("b", BASH, COMMAND),
      result("b", json),
      use("c", BASH, COMMAND),
      result("c", "é")
    );

    const report = summarize([measured]);
    const bytes = Buffer.byteLength(json) + 2;
    expect(report.byClass.persistedText).toEqual({ calls: 2, bytes, share: 2 / 3 });
    expect(report.byClass.persisted).toEqual({ calls: 1, bytes: 2, share: 1 / 3 });
    expect(report.byClass.persistedJson).toEqual(report.byClass.persisted);
    expect(report.byClass.persistedAny).toEqual({ calls: 2, bytes, share: 2 / 3 });
    expect(report.repeats).toBe(2);
    expect(report.repeatBytes).toBe(bytes);
  });

  test("only later calls to the same target can see a split text notice", () => {
    const measured = scan(
      use("a", READ, FILE, "batch"),
      use("b", READ, FILE, "batch"),
      result("a", [
        { type: "text", text: "<persisted-output>Full output saved to: /work/tool-results/" },
        { type: "text", text: "saved.txt\nPreview:\n/tool-results/example.json" },
      ]),
      result("b", "early"),
      use("c", BASH, COMMAND),
      result("c", "ordinary path /work/tool-results/result.txt"),
      use("d", BASH, COMMAND),
      result("d", "<persisted-output>/work/tool-results/file.bin\nPreview:\n/tool-results/foo.txt"),
      use("e", BASH, COMMAND),
      result("e", "unrelated"),
      use("f", READ, FILE),
      result("f", "late")
    );

    const report = summarize([measured]);
    expect(report.byClass.persistedText).toEqual({ calls: 1, bytes: 4, share: 1 / 6 });
    expect(report.byClass.persisted).toEqual({ calls: 0, bytes: 0, share: 0 });
    expect(report.byClass.persistedAny).toEqual(report.byClass.persistedText);
  });

  test.each([
    ["Saved to /other/a.log; related /work/tool-results/b.txt", 0],
    ["Saved to /other/a.log; related /work/tool-results/b.json", 1],
    ["unavailable</persisted-output> /tool-results/a.json", 1],
    ["Preview: /tool-results/a.txt", 0],
  ] as const)("ignores a later path in the strict counts for %s", (notice, historical) => {
    const stored = result("a", `<persisted-output>${notice}`);
    const report = summarize([scan(use("a", READ, FILE), stored, use("b", READ, FILE))]);

    expect(report.byClass.persistedAny.calls).toBe(0);
    expect(report.byClass.persistedJson.calls).toBe(0);
    expect(report.byClass.persistedText.calls).toBe(0);
    expect(report.byClass.persisted.calls).toBe(historical);
  });

  test("keeps preview-only paths out of the strict counts", () => {
    const measured = scan(
      use("a", READ, FILE),
      result(
        "a",
        "<persisted-output>Saved to /other/a.log\nPreview (first 2KB):\n/tool-results/not.json"
      ),
      use("b", BASH, COMMAND),
      result("b", "<persisted-output>unavailable</persisted-output>\n/tool-results/not.txt"),
      use("c", READ, FILE),
      use("d", BASH, COMMAND)
    );

    const report = summarize([measured]);
    expect(report.repeats).toBe(2);
    // The historical JSON counter searched the entire marked result, including preview text.
    expect(report.byClass.persisted.calls).toBe(1);
    expect(report.byClass.persistedJson.calls).toBe(0);
    expect(report.byClass.persistedText.calls).toBe(0);
    expect(report.byClass.persistedAny.calls).toBe(0);
  });

  test("recognizes a split harness notice without treating paths in preview text as its target", () => {
    const marker = "<persisted-output>\nOutput too large. Full output saved to: ";
    const measured = scan(
      use("a", READ, FILE),
      result("a", [
        { type: "text", text: marker },
        { type: "text", text: "/private/tool-results/first.json\nPreview:\ntext" },
      ]),
      use("b", BASH, COMMAND),
      result("b", `${marker}/private/tool-results/second.txt\nPreview:\n/tool-results/not.json`),
      COMPACT,
      use("c", READ, FILE),
      use("d", BASH, COMMAND)
    );

    expect(measured.repeats.map((r) => r.persisted)).toEqual([true, false]);
    expect(summarize([measured]).crossedCompaction).toBe(2);
  });

  test("ignores incomplete calls as repeat keys and keeps a missing result distinct from zero", () => {
    const raw = [
      use("a", READ, {}),
      use("b", READ, {}),
      use("c", BASH, {}),
      use("d", BASH, {}),
      use("e", READ, FILE),
      use("f", READ, FILE),
      result("f", ""),
    ]
      .map((entry) => JSON.stringify(entry))
      .join("\n");
    const measured = measureConversation(`${raw}\nnull\n{"unfinished"`);

    expect(measured.repeats).toHaveLength(1);
    expect(measured.repeats[0]).toMatchObject({ originalBytes: null, resultBytes: 0 });
  });
});

describe("per-task denominator", () => {
  test("counts one conversation with two merges, excluding missing and failed merges", () => {
    const repeat = [use("a", READ, FILE), use("b", READ, FILE), result("b", "abc")];
    const yes = JSON.stringify({ success: true });
    const no = JSON.stringify({ success: false });
    const report = summarize([
      scan(...repeat, use("c", MERGE, {}), result("c", yes), use("d", MERGE, {}), result("d", yes)),
      scan(...repeat, use("c", MERGE, {}), result("c", yes, true)),
      scan(...repeat, use("c", MERGE, {}), result("c", [{ type: "text", text: no }])),
      scan(...repeat, use("c", MERGE, {})),
    ]);

    expect(report.repeats).toBe(4);
    expect(report.merged).toMatchObject({ conversations: 1, repeatBytes: 3, bytesPerTask: 3 });
    expect(report.materiality.material).toBe(false);
    expect(report.distance).toMatchObject({ p50: 1, p90: 1, max: 1 });
  });

  test("does not pool paths across conversations or invent a denominator for absent evidence", () => {
    const report = summarize([scan(use("a", READ, FILE)), scan(use("b", READ, FILE))]);

    expect(report.repeats).toBe(0);
    expect(report.repeatByteShare).toBeNull();
    expect(report.postCompaction.share).toBeNull();
    expect(report.merged.bytesPerTask).toBeNull();
    expect(report.materiality.material).toBeNull();
  });
});
