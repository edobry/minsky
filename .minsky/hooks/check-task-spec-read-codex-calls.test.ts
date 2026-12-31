/**
 * The proof of a Codex spec read by the entry of the inner call and the text that was shown.
 * The exact scripts, the older proof, are tested in `check-task-spec-read.test.ts`.
 */
import { describe, expect, test } from "bun:test";
import {
  codexSpecReads,
  normalizeTaskId,
  specReadStatus,
  specWasSurfaced,
} from "./check-task-spec-read";
import type { TranscriptLine } from "./transcript";

// Codex records every inner call of a script as an entry of its own, whatever the script looks like.
describe("Codex spec reads by the entries of the calls a script made", () => {
  const taskId = "mt#2515";
  const target = normalizeTaskId(taskId);
  const call_id = "call_read";
  const OUTPUT = "custom_tool_call_output";
  const result = { success: true, taskId, task: { id: taskId }, content: "## Summary\nExample" };
  const item = (payload: Record<string, unknown>) => ({ type: "response_item", payload });
  const call = item({
    type: "custom_tool_call",
    name: "exec",
    status: "completed",
    call_id,
    input: 'text((await tools.mcp__minsky__tasks_spec_get({taskId:"mt#2515"})).content[0].text);',
  });
  const helper = 'const m=eval(load("helper"));text(await m("tasks_spec_get",{taskId:"mt#2515"}))';
  const script = item({ ...call.payload, input: helper });
  const body = '## Summary\nA "quoted" line\n\tand a tab — done';
  const answer = { ...result, content: body };
  const entry = (
    value: unknown,
    { tool = "tasks_spec_get", args = { taskId } as Record<string, unknown>, ...more } = {} as {
      tool?: string;
      args?: Record<string, unknown>;
      status?: string;
      server?: string;
      result?: unknown;
    }
  ): TranscriptLine => ({
    type: "event_msg",
    payload: {
      type: "item_completed",
      item: {
        type: "McpToolCall",
        id: "exec-1",
        server: "minsky",
        tool,
        arguments: args,
        status: "completed",
        result: { content: [{ type: "text", text: JSON.stringify(value) }] },
        ...more,
      },
    },
  });
  const shown = (...texts: string[]) =>
    item({
      type: OUTPUT,
      call_id,
      output: ["Script completed\nOutput:\n", ...texts].map((text) => ({
        type: "input_text",
        text,
      })),
    });
  let printed = 0;
  /** One more script that shows `texts`, and its output. */
  const print = (...texts: string[]) => {
    const id = `print_${++printed}`;
    return [
      item({ ...script.payload, call_id: id }),
      item({ ...shown(...texts).payload, call_id: id }),
    ];
  };
  const status = (lines: TranscriptLine[]) =>
    specReadStatus("fictional", undefined, target, () => ({ lines, complete: true }));
  const credited = (...lines: TranscriptLine[]) => codexSpecReads([script, ...lines]);
  const read = [{ id: target, content: body }];

  test("credits a completed read whose whole text the script showed, in whatever form", () => {
    const forms = {
      "the answer as it came": JSON.stringify(answer),
      "the text alone": body,
      "the answer as JSON inside JSON": JSON.stringify(["tasks_spec_get", JSON.stringify(answer)]),
      "beside other text": `before\n${body}\nafter`,
    };
    for (const [name, text] of Object.entries(forms)) {
      expect({ name, reads: credited(entry(answer), shown(text)) }).toEqual({
        name,
        reads: read,
      });
    }
    expect(credited(entry(answer), shown("status: READY", JSON.stringify(answer)))).toEqual(read);
    const pretty = item({ ...script.payload, call_id: "later" });
    const print = item({ ...shown(body).payload, call_id: "later" });
    expect(credited(entry(answer), shown("stored"), pretty, print)).toEqual(read);
  });

  test("credits tasks_get only when it was asked for the spec", () => {
    const whole = { success: true, taskId, task: { id: taskId }, spec: body };
    const args = { taskId, includeSpec: true };
    expect(credited(entry(whole, { tool: "tasks_get", args }), shown(body))).toEqual(read);
    expect(credited(entry(whole, { tool: "tasks_get" }), shown(body))).toEqual([]);
    const bare = { success: true, taskId, task: { id: taskId } };
    expect(credited(entry(bare, { tool: "tasks_get", args }), shown(body))).toEqual([]);
  });

  test("a tool's answer alone is no proof: the whole text must have been shown after it", () => {
    const cases = {
      "never shown": [entry(answer), shown("Task specification retrieved")],
      "no output at all": [entry(answer)],
      "one word changed": [entry(answer), shown(body.replace("tab", "tap"))],
      "without its end": [entry(answer), shown(JSON.stringify(answer).slice(0, -12))],
      "clipped in the middle": [
        entry(answer),
        shown(body.replace("quoted", "…12 tokens truncated…")),
      ],
      "clipped in the entry too": [
        entry({ ...result, content: "A …12 tokens truncated… Z" }),
        shown("A …12 tokens truncated… Z"),
      ],
      "shown only before the call": [shown(body), entry(answer)],
    };
    for (const [name, lines] of Object.entries(cases)) {
      expect({ name, reads: credited(...lines) }).toEqual({ name, reads: [] });
      expect(specWasSurfaced([script, ...lines], target)).toBe(false);
    }
  });

  test("refuses an entry that is not a complete successful read of this task", () => {
    const other = { ...answer, taskId: "mt#2", task: { id: "mt#2" } };
    const cases = {
      failed: entry(answer, { status: "failed" }),
      "no status": entry(answer, { status: undefined }),
      "an error result": entry(answer, {
        result: { isError: true, content: [{ type: "text", text: JSON.stringify(answer) }] },
      }),
      "another server": entry(answer, { server: "elsewhere" }),
      "another tool": entry(answer, { tool: "tasks_spec_freshness" }),
      "one section": entry(
        { ...answer, section: "Summary" },
        { args: { taskId, section: "Summary" } }
      ),
      "asked for one task, answered with another": entry(other),
      unsuccessful: entry({ ...answer, success: false }),
      empty: entry({ ...answer, content: "" }),
      "two parts": entry(answer, {
        result: {
          content: [
            { type: "text", text: JSON.stringify(answer) },
            { type: "text", text: "" },
          ],
        },
      }),
      "not JSON": entry(answer, { result: { content: [{ type: "text", text: body }] } }),
      "no result": entry(answer, { result: null }),
    };
    for (const [name, line] of Object.entries(cases)) {
      expect({ name, reads: credited(line, shown(JSON.stringify(answer))) }).toEqual({
        name,
        reads: [],
      });
    }
    expect(credited(entry(other, { args: { taskId: "mt#2" } }), shown(body))).toEqual([
      { id: "mt2", content: body },
    ]);
    expect(
      specWasSurfaced([script, entry(other, { args: { taskId: "mt#2" } }), shown(body)], target)
    ).toBe(false);
  });

  test("joins pages one script read, and asks for every page of one revision", () => {
    const pieces = ["BEGIN …3 tokens truncated… ", "middle\n", "END"];
    const whole = pieces.join("");
    const sha256 = new Bun.CryptoHasher("sha256").update(whole).digest("hex");
    const page = (number: number, digest = sha256) =>
      entry(
        { ...result, content: pieces[number - 1], page: { number, total: 3, sha256: digest } },
        { args: { taskId, page: number } }
      );
    const all = shown(...pieces.map((piece) => JSON.stringify(piece)));
    expect(credited(page(1), page(2), page(3), all)).toEqual([{ id: target, content: whole }]);
    for (const lines of [
      [page(1), page(2), all],
      [page(1), page(3), page(2), all],
      [page(1), page(2, "0".repeat(64)), page(3), all],
      [page(1), page(2), page(3), shown(pieces[0] ?? "", pieces[2] ?? "")],
    ]) {
      expect(credited(...lines)).toEqual([]);
    }
  });

  test("an answer that is no object proves nothing and does not break the check", () => {
    for (const value of [null, "text", 7, [], [answer]]) {
      const lines = [script, entry(value), shown(JSON.stringify(value), body)];
      expect(codexSpecReads(lines)).toEqual([]);
      expect(status(lines)).toBe("missing");
      expect(status([...lines, entry(answer), ...print(JSON.stringify(answer))])).toBe("verified");
    }
    for (const args of [null, "mt#2515", { taskId: null }]) {
      const lines = [script, entry(answer, { args: args as never }), shown(body)];
      expect(codexSpecReads(lines)).toEqual([]);
    }
  });

  test("escape signs count only inside a JSON string", () => {
    const spelled = JSON.stringify(body).slice(1, -1);
    expect(credited(entry(answer), shown(spelled))).toEqual([]);
    expect(credited(entry(answer), shown(`Spec: ${spelled} (end)`))).toEqual([]);
    expect(credited(entry(answer), shown(`Spec: ${JSON.stringify(body)} (end)`))).toEqual(read);
    expect(credited(entry(answer), shown(`{"content": "${spelled}`))).toEqual([]); // cut off
  });

  test("only what an exec script showed counts, not another tool's output or a part of another kind", () => {
    const patch = item({ ...script.payload, name: "apply_patch", call_id: "p" });
    const patched = item({ ...shown(body).payload, call_id: "p" });
    expect(credited(entry(answer), shown("stored"), patch, patched)).toEqual([]);
    const image = item({
      type: OUTPUT,
      call_id,
      output: [{ type: "input_image", text: body }],
    });
    expect(credited(entry(answer), image)).toEqual([]);
    // The first part is Codex's own status line. Nobody printed it.
    for (const words of ["Output:", "Script completed"]) {
      const short = { ...result, content: words };
      expect(credited(entry(short), shown("other text"))).toEqual([]);
      expect(credited(entry(short), shown(words))).toEqual([{ id: target, content: words }]);
    }
    const halves = body.split("\n");
    const split = shown(halves[0] ?? "", halves.slice(1).join("\n"));
    expect(credited(entry(answer), split)).toEqual([]);
  });

  test("a page that failed breaks the sequence until page 1 is read again", () => {
    const pieces = ["one ", "two ", "three"];
    const whole = pieces.join("");
    const sha256 = new Bun.CryptoHasher("sha256").update(whole).digest("hex");
    const page = (number: number, more = {}) => [
      entry(
        { ...result, content: pieces[number - 1], page: { number, total: 3, sha256 } },
        { args: { taskId, page: number }, ...more }
      ),
      ...print(pieces[number - 1] ?? ""),
    ];
    const failures = {
      "a failed call": page(2, { status: "failed" }),
      "an error result": page(2, { result: { isError: true, content: [{ text: "{}" }] } }),
      "an answer that is not JSON": page(2, { result: { content: [{ text: "gone" }] } }),
      "no answer": page(2, { result: null }),
    };
    for (const [name, failed] of Object.entries(failures)) {
      const lines = [...page(1), ...failed, ...page(2), ...page(3)];
      expect({ name, reads: codexSpecReads(lines) }).toEqual({ name, reads: [] });
      const again = [...lines, ...page(1), ...page(2), ...page(3)];
      expect(codexSpecReads(again)).toEqual([{ id: target, content: whole }]);
    }
  });

  test("a helper read that was clipped or failed leaves the task unread, not unclear", () => {
    const clipped = [script, entry(answer), shown(JSON.stringify(answer).slice(0, 40))];
    expect(status(clipped)).toBe("missing");
    expect(status([script, entry(answer, { status: "failed" }), shown("error")])).toBe("missing");
    expect(status([...clipped, entry(answer), ...print(body)])).toBe("verified");
  });

  test("the exact script and its own entry are one read", () => {
    expect(codexSpecReads([call, entry(answer), shown(JSON.stringify(answer))])).toEqual(read);
  });

  test("looks for the text only in the next outputs", () => {
    const later = Array.from({ length: 40 }, (_, n) => [
      item({ ...script.payload, call_id: `n${n}` }),
      item({ ...shown("other work").payload, call_id: `n${n}` }),
    ]).flat();
    const last = item({ ...script.payload, call_id: "last" });
    const print = item({ ...shown(body).payload, call_id: "last" });
    expect(credited(entry(answer), shown("stored"), ...later, last, print)).toEqual([]);
  });
});
