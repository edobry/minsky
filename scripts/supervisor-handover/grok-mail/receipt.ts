import type { GrokDeliveryChannel, GrokMessageReceipt, GrokReceiptPhase } from "./types";

const QUEUE_DELIVERY = "AGENT_HOST_SEND_DELIVERY_QUEUE";

export function buildReceipt(input: {
  id: string;
  sessionId: string;
  area?: string;
  sender: string;
  phase: GrokReceiptPhase;
  channel: GrokDeliveryChannel;
  turnId?: string;
  deliveredAs?: string;
  note: string;
  ok: boolean;
}): GrokMessageReceipt {
  const now = new Date().toISOString();
  return {
    id: input.id,
    ok: input.ok,
    phase: input.phase,
    channel: input.channel,
    destination: {
      app: "grok",
      sessionId: input.sessionId,
      ...(input.area ? { area: input.area } : {}),
    },
    sender: input.sender,
    turnId: input.turnId,
    deliveredAs: input.deliveredAs,
    savedAt: now,
    updatedAt: now,
    note: input.note,
  };
}

export function phaseFromDaemon(deliveredAs?: string): GrokReceiptPhase {
  return deliveredAs === QUEUE_DELIVERY ? "queued" : "delivered";
}

export function exitCodeForReceipt(receipt: GrokMessageReceipt): number {
  if (!receipt.ok) return 1;
  if (receipt.phase === "queued") return 3;
  return 0;
}
