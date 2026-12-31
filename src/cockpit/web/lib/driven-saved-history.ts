/**
 * Joins the turns a view already shows with the saved history of the same conversation, after the
 * process behind a drive was replaced (mt#6900).
 *
 * The two describe the same turns in different shapes: a live reply holds its texts and tool calls
 * in one block, and the saved history has one block for each. So they are compared by their texts.
 * The saved history wins. What it lacks stays where it was: turns older than its limit, a message
 * that never reached the agent, and a reply that broke off.
 */
import type { SessionContextSnapshotBlock } from "@minsky/domain/context/types";

interface Text {
  key: string;
  block: number;
}

function textsOf(blocks: readonly SessionContextSnapshotBlock[]): Text[] {
  return blocks.flatMap((block, index) => {
    const content = (block.content as { content?: unknown } | null)?.content;
    const items: unknown[] = Array.isArray(content) ? content : [{ type: "text", text: content }];
    return items.flatMap((item) => {
      const { type, text } = (item ?? {}) as { type?: unknown; text?: unknown };
      if (type !== "text" || typeof text !== "string" || !text.trim()) return [];
      return [{ key: `${block.type === "user-prompt"}:${text.trim()}`, block: index }];
    });
  });
}

/** Longest common subsequence: a repeated message must not pair with a later one of the same words. */
function matchTexts(shown: Text[], saved: Text[]): Map<number, number> {
  const width = saved.length + 1;
  const best = new Uint16Array((shown.length + 1) * width);
  const at = (i: number, j: number) => best[i * width + j] ?? 0;
  for (let i = shown.length - 1; i >= 0; i--)
    for (let j = saved.length - 1; j >= 0; j--)
      best[i * width + j] =
        shown[i]?.key === saved[j]?.key
          ? at(i + 1, j + 1) + 1
          : Math.max(at(i + 1, j), at(i, j + 1));

  const matches = new Map<number, number>();
  for (let i = 0, j = 0; i < shown.length && j < saved.length; ) {
    const left = shown[i];
    const right = saved[j];
    if (left && right && left.key === right.key) {
      matches.set(left.block, right.block);
      i++;
      j++;
    } else if (at(i + 1, j) >= at(i, j + 1)) i++;
    else j++;
  }
  return matches;
}

export function joinSavedHistory(
  shown: SessionContextSnapshotBlock[],
  saved: SessionContextSnapshotBlock[]
): SessionContextSnapshotBlock[] {
  if (shown.length === 0) return saved;
  if (saved.length === 0) return shown;
  const texts = textsOf(shown);
  const withText = new Set(texts.map((text) => text.block));
  const matches = matchTexts(texts, textsOf(saved));
  const joined: SessionContextSnapshotBlock[] = [];
  let next = 0;
  let matched = false;
  shown.forEach((block, index) => {
    const position = matches.get(index);
    if (position !== undefined) {
      joined.push(...saved.slice(next, position + 1));
      next = Math.max(next, position + 1);
      matched = true;
    } else if (withText.has(index) || !matched) joined.push(block);
    // A tool call or result without text is in the saved history, beside the text around it.
  });
  return [...joined, ...saved.slice(next)];
}
