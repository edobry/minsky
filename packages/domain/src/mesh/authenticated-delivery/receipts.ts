import { z } from "zod";
import { COUNTER, label, originalSchema, type Original, type Receipt } from "./types";

export const READ_TOOL = "minsky_read_original";
const NAME = "deliver_message";
const NAMESPACE = "minsky";
const KIND = "delegation";
const ITEM_TYPE = "functionCallOutput";

/** Only a host-supplied structured observation may have this presentation. No text classifier. */
function envelope(input: Original) {
  const { binding, body, presentation } = originalSchema.parse(input);
  const version = 1;
  if (presentation.kind !== COUNTER) return { version, binding, body };
  const { samples } = presentation;
  const canonical = samples
    .map((n, i) => `Display sample ${i + 1}. Read-only check succeeded, ${n} tiles visible.`)
    .join("\n");
  const tiles = samples[0];
  if (body !== canonical || !samples.every((sample) => sample === tiles)) {
    throw new Error("Invalid display counter");
  }
  return {
    version,
    binding,
    reference: { tool: READ_TOOL, requestId: binding.requestId },
    counter: { count: samples.length, tiles },
  };
}

/** Keep an address after compaction even for telemetry. The detailed read is a dynamic tool. */
export function deliveryInput(original: Original) {
  return {
    threadId: original.binding.recipient.holder,
    input: [],
    toolOutput: {
      name: NAME,
      namespace: NAMESPACE,
      kind: KIND,
      retain: true,
      output: JSON.stringify(envelope(original)),
    },
  };
}

// Reject incomplete history as a whole. A deferred item could hide a second insertion.
const itemShape = z.looseObject({
  id: label,
  type: label,
  outputDeferred: z.literal(false).optional(),
});
const historyShape = z.object({
  thread: z.object({
    id: label,
    turns: z.array(
      z.object({
        id: label,
        status: label,
        itemsView: z.literal("full"),
        items: z.array(itemShape),
      })
    ),
  }),
});
type HistoryItem = z.infer<typeof itemShape>;

function matches(item: HistoryItem, text: string) {
  return (
    item.type === ITEM_TYPE &&
    item.name === NAME &&
    item.namespace === NAMESPACE &&
    item.kind === KIND &&
    item.output === text
  );
}

/**
 * A successful start can join another request's active turn. A completed, fully loaded
 * receiver history must identify one exact insertion, including after a lost start response.
 */
export function identifyReceipt(
  original: Original,
  response: unknown,
  acceptedTurn?: string
): Receipt | undefined {
  const history = historyShape.safeParse(response);
  if (!history.success) return undefined;
  const { thread } = history.data;
  const { threadId, toolOutput } = deliveryInput(original);
  if (thread.id !== threadId) return undefined;
  let found: Receipt | undefined;
  const turns = new Set<string>();
  for (const turn of thread.turns) {
    if (turns.has(turn.id)) return undefined;
    turns.add(turn.id);
    const items = new Set<string>();
    for (const item of turn.items) {
      if (items.has(item.id)) return undefined;
      items.add(item.id);
      if (!matches(item, toolOutput.output)) continue;
      if (
        found ||
        turn.status !== "completed" ||
        (acceptedTurn !== undefined && turn.id !== acceptedTurn)
      )
        return undefined;
      found = { turnId: turn.id, itemId: item.id };
    }
  }
  return found;
}

const itemResult = z.object({
  data: z.tuple([
    z.object({ turnId: label, outputDeferred: z.literal(false).optional(), item: itemShape }),
  ]),
});

/** Cross-check with thread/items/read on the same protected receiver connection. */
export function confirmItem(original: Original, receipt: Receipt, response: unknown): boolean {
  const result = itemResult.safeParse(response);
  if (!result.success) return false;
  const [row] = result.data.data;
  return (
    row.turnId === receipt.turnId &&
    row.item.id === receipt.itemId &&
    matches(row.item, deliveryInput(original).toolOutput.output)
  );
}
