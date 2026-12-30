import { z } from "zod";
import { textDigest } from "@minsky/domain/session/worker-receipt";

const identity = z.object({
  uuid: z.uuid().optional(),
  request_id: z.string().min(1).nullable().optional(),
  timestamp: z.iso.datetime().optional(),
  message: z.object({ id: z.string().min(1).optional(), role: z.literal("assistant").optional() }),
});

interface SeenResponse {
  atMs?: number;
  request?: string;
  singleEvent?: string;
}

// Claude may stream many individually timestamped blocks for one assistant message.
// Compare a repeated event, but count the enclosing response only once.
export class ClaudeResponses {
  private readonly events = new Map<string, string>();
  private readonly messages = new Map<string, SeenResponse>();

  observe(event: unknown) {
    const parsed = identity.safeParse(event);
    if (!parsed.success) return "conflict";
    const { uuid, request_id, timestamp, message } = parsed.data;
    const digest = textDigest(JSON.stringify(event));
    if (uuid) {
      const prior = this.events.get(uuid);
      if (prior) return prior === digest ? "duplicate" : "conflict";
      this.events.set(uuid, digest);
    }
    if (!message.id) return "new";
    const seen = this.messages.get(message.id);
    if (seen && (seen.singleEvent || !uuid)) {
      return seen.singleEvent === digest ? "duplicate" : "conflict";
    }
    if (seen?.request && request_id && seen.request !== request_id) return "conflict";
    const response: SeenResponse = seen ?? {};
    if (!uuid) response.singleEvent = digest;
    if (request_id) response.request = request_id;
    if (timestamp) {
      const time = Date.parse(timestamp);
      if (!Number.isFinite(time)) return "conflict";
      response.atMs = Math.min(response.atMs ?? time, time);
    }
    this.messages.set(message.id, response);
    return "new";
  }

  *occurrences() {
    for (const [responseId, response] of this.messages) {
      if (response.atMs !== undefined) yield { responseId, atMs: response.atMs };
    }
  }
}
