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
  return outputInput(original.binding.recipient.holder, JSON.stringify(envelope(original)));
}

/** Both private transports use the same named tool output and receipt checks. */
export function outputInput(threadId: string, output: string) {
  return {
    threadId,
    input: [],
    toolOutput: {
      name: NAME,
      namespace: NAMESPACE,
      kind: KIND,
      retain: true,
      output,
    },
  };
}

// An incomplete response can conceal a duplicate, even if another item matches exactly.
// Accept omitted flags or literal false. Never discard a positive or malformed marker.
const completeness = {
  truncated: z.literal(false).optional(),
  outputTruncated: z.literal(false).optional(),
  outputDeferred: z.literal(false).optional(),
};
const itemShape = z.looseObject({ ...completeness, id: label, type: label });
const historyShape = z.object({
  ...completeness,
  thread: z.object({
    ...completeness,
    id: label,
    turns: z.array(
      z.object({
        ...completeness,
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
  return locateOutput(deliveryInput(original), response, acceptedTurn);
}

export function locateOutput(
  input: ReturnType<typeof outputInput>,
  response: unknown,
  acceptedTurn?: string
): Receipt | undefined {
  const history = historyShape.safeParse(response);
  if (!history.success) return undefined;
  const { thread } = history.data;
  const { threadId, toolOutput } = input;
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
  ...completeness,
  data: z.tuple([z.object({ ...completeness, turnId: label, item: itemShape })]),
});

/** Cross-check with thread/items/read on the same protected receiver connection. */
export function confirmItem(original: Original, receipt: Receipt, response: unknown): boolean {
  return confirmOutput(deliveryInput(original).toolOutput.output, receipt, response);
}

export function confirmOutput(output: string, receipt: Receipt, response: unknown): boolean {
  const result = itemResult.safeParse(response);
  if (!result.success) return false;
  const [row] = result.data.data;
  return (
    row.turnId === receipt.turnId && row.item.id === receipt.itemId && matches(row.item, output)
  );
}
