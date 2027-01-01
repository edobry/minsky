/**
 * The one rule of the join: what the view showed stays visible, unless the saved history has it.
 *
 * Run via:
 *   bun run test:components
 */
import { describe, expect, test } from "bun:test";
import type { SessionContextSnapshotBlock } from "@minsky/domain/context/types";
import { joinSavedHistory } from "./driven-saved-history";

type Item = Record<string, unknown>;
const text = (value: string): Item => ({ type: "text", text: value });
const call = (id: string): Item => ({ type: "tool_use", id, name: "shell", input: {} });
const result = (id: string): Item => ({ type: "tool_result", tool_use_id: id, content: "ok" });
/** How the saved Codex history writes a result whose outcome it does not know. */
const savedResult = (id: string): Item => ({ type: "codex_tool_output", call_id: id });

let blocks = 0;
const block = (type: "assistant-text" | "user-prompt", ...content: Item[]) =>
  ({
    id: `block-${++blocks}`,
    type,
    source: "observed",
    content: { content },
    timestamp: "2026-12-31T10:00:00Z",
  }) as SessionContextSnapshotBlock;
const agent = (...content: Item[]) => block("assistant-text", ...content);
const operator = (value: string) => block("user-prompt", text(value));
const items = (list: SessionContextSnapshotBlock[]) =>
  list.flatMap((b) => (b.content as { content: Item[] }).content);
const texts = (list: SessionContextSnapshotBlock[]) =>
  items(list).flatMap((item) => (item["type"] === "text" ? [item["text"]] : []));

describe("joinSavedHistory", () => {
  test("keeps the broken-off message of a block whose first message is saved", () => {
    const joined = joinSavedHistory(
      [operator("go"), agent(text("checking"), text("half a rep"))],
      [operator("go"), agent(text("checking"))]
    );
    expect(texts(joined)).toEqual(["go", "checking", "half a rep"]);
  });

  test("keeps a tool call that the saved history lacks, and shows a saved one once", () => {
    const shown = [
      operator("go"),
      agent(text("checking"), call("saved"), call("lost")),
      block("user-prompt", result("saved")),
      block("user-prompt", result("lost")),
      agent(text("done")),
    ];
    const saved = [
      operator("go"),
      agent(text("checking")),
      agent(call("saved")),
      block("user-prompt", savedResult("saved")),
      agent(text("done")),
    ];
    expect(items(joinSavedHistory(shown, saved))).toEqual([
      text("go"),
      text("checking"),
      call("saved"),
      call("lost"),
      savedResult("saved"),
      result("lost"),
      text("done"),
    ]);
  });

  test("the same words from the operator and the agent are not the same message", () => {
    const joined = joinSavedHistory([operator("yes"), agent(text("yes"))], [operator("yes")]);
    expect(joined.map((b) => b.type)).toEqual(["user-prompt", "assistant-text"]);
  });

  test("content of another kind, and a plain string, stay", () => {
    const image = { type: "image", source: { data: "x" } };
    const plain = { ...operator(""), content: { content: "typed in a terminal" } };
    const joined = joinSavedHistory(
      [operator("go"), agent(image), plain as SessionContextSnapshotBlock],
      [operator("go")]
    );
    expect(joined).toHaveLength(3);
    expect(joined[1]?.content).toEqual({ content: [image] });
    expect(joined[2]?.content).toEqual({ content: "typed in a terminal" });
  });

  test("either side alone comes back as it is", () => {
    const some = [operator("go")];
    expect(joinSavedHistory(some, [])).toBe(some);
    expect(joinSavedHistory([], some)).toBe(some);
  });

  test("no text is lost for any split into blocks, and saved text is not doubled", () => {
    // A fixed generator, so that a failure can be repeated.
    let seed = 6900;
    const below = (limit: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return Math.floor((seed / 2147483648) * limit);
    };
    const split = (all: Item[]) => {
      const out: SessionContextSnapshotBlock[] = [];
      for (let i = 0; i < all.length; ) {
        const size = 1 + below(4);
        out.push(agent(...all.slice(i, i + size)));
        i += size;
      }
      return out;
    };
    const count = (list: unknown[]) => {
      const counts = new Map<unknown, number>();
      for (const value of list) counts.set(value, (counts.get(value) ?? 0) + 1);
      return counts;
    };

    for (let round = 0; round < 2_000; round++) {
      // Few different words, so that many messages repeat.
      const said = Array.from({ length: below(12) }, () => text(`word ${below(5)}`));
      const older = Array.from({ length: below(3) }, (_, i) => text(`older ${i}`));
      const keep = below(4);
      // Everything, a part that breaks off, one that begins later, or any selection.
      const kept =
        keep === 0
          ? said
          : keep === 1
            ? said.slice(0, below(said.length + 1))
            : keep === 2
              ? said.slice(below(said.length + 1))
              : said.filter(() => below(2) === 0);
      const shown = split(said);
      const saved = split([...older, ...kept]);
      const joined = joinSavedHistory(shown, saved);

      // One saved message stands for one shown message, so exactly the unsaved ones are added.
      const expected = count([...texts(shown), ...older.map((item) => item["text"])]);
      expect(count(texts(joined))).toEqual(expected);
      // The saved blocks are all there, unchanged and in order.
      const known = new Set(saved.map((b) => b.id));
      expect(joined.filter((b) => known.has(b.id))).toEqual(saved);
      expect(new Set(joined.map((b) => b.id)).size).toBe(joined.length);
    }
  });
});
