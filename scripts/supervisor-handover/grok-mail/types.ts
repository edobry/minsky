export const GROK_SESSION_ID_RE = /^[0-9a-f-]{36}$/u;

/** Standard Grok model for supervisor script SendMessage (not fast variants). */
export const GROK_SCRIPT_MESSAGE_MODEL_ID = "grok-4.7" as const;

/** Queued waits on daemon or hook. Delivered reached the chat context. Acted_on is manual only today. */
export type GrokReceiptPhase = "queued" | "delivered" | "acted_on";

export type GrokDeliveryChannel = "daemon" | "mailbox" | "hook";

export type GrokMessageReceipt = {
  id: string;
  ok: boolean;
  phase: GrokReceiptPhase;
  channel: GrokDeliveryChannel;
  destination: { app: "grok"; sessionId: string; area?: string };
  sender: string;
  turnId?: string;
  deliveredAs?: string;
  savedAt: string;
  updatedAt: string;
  note: string;
};

export type GrokLetter = {
  id: string;
  from: string;
  text: string;
  savedAt: string;
  receiptId: string;
};
