/**
 * A transcript search result has lost the original turn boundaries. Capture the
 * completion of a single Desktop composer reply beside the two public messages.
 * This is protection against misattribution on a trusted single-user machine.
 * A hostile client on that machine can imitate the Desktop.
 */
import { z } from "zod";
import type { RawTurnLine } from "./transcript-source";
import { readField } from "./transcript-line-fields";
import { scrubText } from "./credential-scrubber";

export const CODEX_REPLY = "codex_reply";
const EVENT = "event_msg";
const RESPONSE = "response_item";
const COMPLETED = "item_completed";
const ASSISTANT = "assistant";
const USER = "user";
const messageId = z.string().regex(/^msg_[a-zA-Z0-9_-]+$/);
const time = z.string().datetime();
const id = z.string().min(1);
const clean = z
  .string()
  .trim()
  .min(1)
  .refine((t) => !t.includes("\u0000") && !scrubText(t).redactions.length);
const text = z.string().refine((t) => clean.safeParse(t).success);
const envelope = z.object({
  timestamp: time,
  type: z.literal(RESPONSE),
  metadata: z.object({
    client_authored: z.literal(false),
    retained_source: z.object({
      complete: z.literal(true),
      id: z.object({ turn_id: id, message_id: messageId, role: id }),
    }),
  }),
});
const marks = z.object({ turn_id: id, create_time: z.number().finite() });
const question = envelope.extend({
  payload: z.object({
    type: z.literal("message"),
    role: z.literal(ASSISTANT),
    id: messageId,
    status: z.literal("completed"),
    phase: z.literal("final_answer"),
    content: z.tuple([z.object({ type: z.literal("output_text"), text })]),
    internal_chat_message_metadata_passthrough: marks,
  }),
});
const reply = envelope.extend({
  payload: z.object({
    type: z.literal("message"),
    role: z.literal(USER),
    id: messageId,
    content: z.tuple([z.object({ type: z.literal("input_text"), text }).strict()]),
    internal_chat_message_metadata_passthrough: marks.extend({
      content_item_kinds: z.tuple([z.literal("user.text")]),
      content_item_metadata: z.tuple([
        z.object({ provenance: z.object({ type: z.literal(USER) }).strict() }).strict(),
      ]),
    }),
  }),
});
const start = z.object({
  timestamp: time,
  payload: z.object({
    turn_id: id,
    root_turn_id: id,
    parent_turn_id: z.null().optional(),
    turn_attribution: z
      .object({
        turn_id: id,
        root_turn_id: id,
        turn_trigger: z.literal("composer"),
      })
      .strict(),
  }),
});
const receipt = z.object({
  timestamp: time,
  payload: z.object({
    thread_id: id,
    turn_id: id,
    started_at_ms: z.number().int(),
    completed_at_ms: z.number().int(),
    item: z.object({
      type: z.literal("UserMessage"),
      id,
      client_id: id,
      content: z.tuple([
        z.object({ type: z.literal("text"), text, text_elements: z.tuple([]) }).strict(),
      ]),
    }),
  }),
});
const header = z.object({
  source: z.literal("vscode"),
  originator: z.literal("Codex Desktop"),
  account_scoped: z.literal(true),
  id,
  session_id: id,
  thread_source: z
    .enum(["agent_created_thread", "user", "user_created", "user_created_thread"])
    .optional(),
  forked_from_id: z.never().optional(),
  parent_thread_id: z.never().optional(),
});
function matches(line: z.infer<typeof reply> | z.infer<typeof question>, turn: string) {
  const original = line.metadata.retained_source.id;
  const source = line.payload.internal_chat_message_metadata_passthrough;
  return (
    original.message_id === line.payload.id &&
    original.role === line.payload.role &&
    original.turn_id === turn &&
    source.turn_id === turn &&
    Math.abs(source.create_time * 1000 - Date.parse(line.timestamp)) < 1
  );
}
const otherActivity = new Set([
  "function_call",
  "function_call_output",
  "custom_tool_call",
  "custom_tool_call_output",
  "reasoning",
]);
const harmlessEvents = new Set(["token_count", "thread_settings_applied"]);
const toolResults = new Set(["McpToolCall", "CommandExecution", "Reasoning", "DynamicToolCall"]);
const housekeeping = new Set(["turn_context", "world_state", "token_usage_record"]);

/** Storage only. Neither the audit reader nor callers can assert a receipt. */
export class DesktopReplies {
  private chat?: string;
  private current?: string;
  private final?: { text: string; at: string; finished?: number };
  private composer?: z.infer<typeof start>;
  private input?: z.infer<typeof reply>;
  private live?: string;
  private initialized = false;
  private readonly messageIds = new Set<string>();

  observe(record: unknown): RawTurnLine | undefined {
    const kind = readField(record, "type");
    const p = readField(record, "payload");
    const type = readField(p, "type");
    const role = readField(p, "role");
    const item = readField(readField(p, "item"), "type");
    const stamp = readField(record, "timestamp");
    if (!this.initialized) {
      this.initialized = true;
      const meta = header.safeParse(p);
      if (kind === "session_meta" && meta.success && meta.data.id === meta.data.session_id)
        this.chat = meta.data.id;
      return;
    }
    if (!this.chat) return;
    if (
      kind === "turn_context" &&
      (this.composer || this.live) &&
      readField(p, "turn_id") !== this.current
    ) {
      this.chat = undefined;
      if (this.live) return { type: CODEX_REPLY, timestamp: this.live, eligible: false };
      return;
    }
    if (housekeeping.has(String(kind)) || (kind === EVENT && harmlessEvents.has(String(type))))
      return;
    if (this.live) {
      // Ordinary work can follow the reply before the answer is recorded.
      // Any new message, boundary, rewind or unrecognized control ends that right.
      if (
        kind === RESPONSE &&
        otherActivity.has(String(type)) &&
        !["send_message_to_thread", "create_thread", "request_user_input_async"].includes(
          String(readField(p, "name"))
        )
      )
        return;
      if (kind === EVENT && type === COMPLETED && toolResults.has(String(item))) return;
      if (kind === RESPONSE && type === "message" && role === "developer") return;
      const expired = { type: CODEX_REPLY, timestamp: this.live, eligible: false };
      this.live = undefined;
      // The event ending the previous right may itself start a new exchange.
      // Reprocess it once with the receipt disarmed.
      if (role !== ASSISTANT && item !== "AgentMessage") this.current = undefined;
      this.observe(record);
      return expired;
    }
    const originalId = readField(p, "id");
    if (kind === RESPONSE && type === "message" && typeof originalId === "string") {
      if (this.messageIds.has(originalId)) {
        this.chat = undefined;
        return;
      }
      this.messageIds.add(originalId);
    }
    if (kind === "session_meta") this.chat = undefined;
    if (kind === EVENT && type === "task_started") {
      const parsed = start.safeParse(record);
      const turn = readField(p, "turn_id");
      const origin = parsed.data?.payload.turn_attribution;
      this.composer =
        parsed.success &&
        this.final?.finished !== undefined &&
        /\bask#\d+\b/i.test(this.final.text) &&
        Date.parse(parsed.data.timestamp) > this.final.finished &&
        turn !== this.current &&
        parsed.data.payload.root_turn_id === turn &&
        origin?.root_turn_id === turn &&
        origin?.turn_id === turn
          ? parsed.data
          : undefined;
      this.current = typeof turn === "string" ? turn : undefined;
      this.final = undefined;
      this.input = undefined;
      return;
    }
    if (
      kind === EVENT &&
      type === "task_complete" &&
      this.final &&
      !this.final.finished &&
      this.current === readField(p, "turn_id") &&
      this.final.text === readField(p, "last_agent_message") &&
      typeof stamp === "string" &&
      Date.parse(stamp) >= Date.parse(this.final.at)
    ) {
      this.final.finished = Date.parse(stamp);
      return;
    }
    this.final = undefined;
    if (kind === RESPONSE && type === "message" && role === ASSISTANT && this.current) {
      const shown = question.safeParse(record);
      if (shown.success && matches(shown.data, this.current))
        this.final = { text: shown.data.payload.content[0].text, at: shown.data.timestamp };
    }
    if (this.composer && this.current) {
      if (!this.input && kind === RESPONSE && role === USER) {
        const answer = reply.safeParse(record);
        if (
          answer.success &&
          matches(answer.data, this.current) &&
          Date.parse(answer.data.timestamp) >= Date.parse(this.composer.timestamp)
        ) {
          this.input = answer.data;
          return;
        }
      } else if (this.input && kind === EVENT && type === COMPLETED) {
        const done = receipt.safeParse(record);
        const input = this.input;
        const startedAt = this.composer.timestamp;
        this.input = undefined;
        this.composer = undefined;
        if (done.success) {
          const event = done.data.payload;
          const at = Date.parse(input.timestamp);
          if (
            event.thread_id === this.chat &&
            event.turn_id === this.current &&
            // The public item id must identify this retained message. A caller can
            // choose client_id. Matching words or timing cannot join distinct ids.
            event.item.id === input.payload.id &&
            event.item.content[0].text === input.payload.content[0].text &&
            Math.abs(event.started_at_ms - at) <= 1 &&
            event.completed_at_ms >= event.started_at_ms &&
            event.completed_at_ms <= Date.parse(done.data.timestamp) + 1 &&
            Date.parse(done.data.timestamp) >= at
          ) {
            this.live = done.data.timestamp;
            return {
              type: CODEX_REPLY,
              timestamp: this.live,
              eligible: true,
              lineId: input.payload.id,
              startedAt,
            };
          }
        }
      }
    }
    this.input = undefined;
    this.composer = undefined;
  }
}
