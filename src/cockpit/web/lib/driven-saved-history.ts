/**
 * Joins the turns a view already shows with the saved history of the same conversation, after the
 * process behind a drive was replaced (mt#6900).
 *
 * The history alone is not enough: it is limited in length, it can be missing, and it has neither
 * a message that never reached the agent nor a reply that broke off. The two also cut the same turn
 * into different blocks, so they are compared item by item: a text by its words and speaker, a
 * tool call and its result by the call's id.
 *
 * One rule decides every doubt: an item gives way only to its own counterpart in the saved
 * history. Anything else the view showed stays where it was, even if that shows something twice.
 */
import type { SessionContextSnapshotBlock } from "@minsky/domain/context/types";
import { OPERATOR_BLOCK } from "./driven-session-accumulator";

type Item = Record<string, unknown>;
interface Located {
  key: string;
  block: number;
}

function itemsOf(block: SessionContextSnapshotBlock): Item[] {
  const content = (block.content as { content?: unknown } | null)?.content;
  if (Array.isArray(content)) return content as Item[];
  return typeof content === "string" ? [{ type: "text", text: content }] : [];
}

function keyOf(item: Item, block: SessionContextSnapshotBlock): string {
  const type = String(item["type"]);
  if (type === "text" && typeof item["text"] === "string")
    return `${block.type === "user-prompt" ? "operator" : "agent"}:${item["text"].trim()}`;
  if (type === "tool_use" && item["id"]) return `call:${String(item["id"])}`;
  // The saved Codex history names a result by its call when it does not know the outcome.
  const call = item["tool_use_id"] ?? (type === "codex_tool_output" ? item["call_id"] : undefined);
  return call ? `result:${String(call)}` : JSON.stringify(item);
}

/**
 * What a view showed before the reply that a new server found still running (mt#7117). That server
 * sends the whole reply again, beginning with the messages `startsWith`, so the view's own part of
 * it goes. The view may lack the last of these messages. If it has none of them, nothing goes.
 */
export function beforeRunningReply(
  shown: SessionContextSnapshotBlock[],
  startsWith: readonly string[]
): SessionContextSnapshotBlock[] {
  const messages = shown.flatMap((block, index) => {
    // Text that the harness puts in, such as a skill, is a prompt as well, but not a message.
    const text = block.id.startsWith(OPERATOR_BLOCK) ? itemsOf(block)[0]?.["text"] : undefined;
    return typeof text === "string" ? [{ text, index }] : [];
  });
  const first = messages.findIndex(
    (_, at) =>
      messages.length - at <= startsWith.length &&
      messages.slice(at).every(({ text }, i) => text === startsWith[i])
  );
  const cut = messages[first];
  return cut ? shown.slice(0, cut.index) : shown;
}

const locate = (blocks: readonly SessionContextSnapshotBlock[]): Located[] =>
  blocks.flatMap((block, index) =>
    itemsOf(block).map((item) => ({ key: keyOf(item, block), block: index }))
  );

/**
 * Pairs each shown item with its saved counterpart, both in order: the longest common subsequence,
 * so a repeated message does not pair with a later one of the same words and strand those between.
 * Returns the saved block for each shown item, or undefined.
 */
function pair(shown: readonly Located[], saved: readonly Located[]): (number | undefined)[] {
  const width = saved.length + 1;
  const best = new Uint32Array((shown.length + 1) * width);
  const at = (i: number, k: number) => best[i * width + k] ?? 0;
  for (let i = shown.length - 1; i >= 0; i--)
    for (let k = saved.length - 1; k >= 0; k--)
      best[i * width + k] =
        shown[i]?.key === saved[k]?.key
          ? at(i + 1, k + 1) + 1
          : Math.max(at(i + 1, k), at(i, k + 1));

  let k = 0;
  return shown.map((item, i) => {
    while (k < saved.length && saved[k]?.key !== item.key && at(i, k + 1) === at(i, k)) k++;
    const match = saved[k];
    if (match?.key !== item.key) return undefined;
    k++;
    return match.block;
  });
}

export function joinSavedHistory(
  shown: SessionContextSnapshotBlock[],
  saved: SessionContextSnapshotBlock[]
): SessionContextSnapshotBlock[] {
  if (shown.length === 0) return saved;
  if (saved.length === 0) return shown;
  const pairs = pair(locate(shown), locate(saved));
  const joined: SessionContextSnapshotBlock[] = [];
  let nextSaved = 0;
  let position = 0;
  for (const block of shown) {
    const items = itemsOf(block);
    const counterparts = items.map(() => pairs[position++]);
    if (counterparts.every((counterpart) => counterpart === undefined)) {
      joined.push(block);
      continue;
    }
    let rest: Item[] = [];
    const keep = () => {
      if (rest.length === 0) return;
      const content = { ...(block.content as object), content: rest };
      joined.push({ ...block, id: `${block.id}:rest:${joined.length}`, content });
      rest = [];
    };
    items.forEach((item, index) => {
      const counterpart = counterparts[index];
      if (counterpart === undefined) {
        rest.push(item);
        return;
      }
      keep();
      joined.push(...saved.slice(nextSaved, counterpart + 1));
      nextSaved = Math.max(nextSaved, counterpart + 1);
    });
    keep();
  }
  return [...joined, ...saved.slice(nextSaved)];
}
