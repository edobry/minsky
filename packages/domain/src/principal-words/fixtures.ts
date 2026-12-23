/**
 * Made-up chat lines in the shapes Claude Code writes, for tests of anything
 * that reads what a person typed. No line here is taken from a real chat.
 */

/** A time on the made-up day, `minute` minutes after ten. */
export const minuteAt = (minute: number): string =>
  `2026-01-05T10:${String(minute).padStart(2, "0")}:00.000Z`;

type Line = Record<string, unknown>;
const base = (minute: number): Line => ({
  uuid: `line-${minute}`,
  timestamp: minuteAt(minute),
  isSidechain: false,
  sessionId: "chat",
});

/** Typed in the desktop or phone app. */
export const fromApp = (text: string, minute: number, extra: Line = {}): Line => ({
  ...base(minute),
  type: "user",
  origin: { kind: "human" },
  promptSource: "sdk",
  clientPlatform: "desktop",
  message: { role: "user", content: text },
  ...extra,
});

/** Typed in a terminal. */
export const fromTerminal = (text: string, minute: number): Line => ({
  ...base(minute),
  type: "user",
  origin: { kind: "human" },
  promptSource: "typed",
  message: { role: "user", content: [{ type: "text", text }] },
});

/** Typed while the chat was busy. */
export const typedWhileBusy = (text: string, minute: number, kind = "human"): Line => ({
  ...base(minute),
  type: "attachment",
  attachment: {
    type: "queued_command",
    commandMode: kind === "human" ? "prompt" : kind,
    origin: { kind },
    prompt: text,
  },
});

/** What the chat said to him at the end of a turn. */
export const chatSaid = (text: string, minute: number): Line => ({
  ...base(minute),
  type: "assistant",
  message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text }] },
});

export const toolResult = (text: string, minute: number): Line => ({
  ...base(minute),
  type: "user",
  message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: text }] },
  toolUseResult: { stdout: text },
});

/** A user-role line with the given marks and nothing that names a person. */
export const marked = (text: string, minute: number, marks: Line): Line => ({
  ...base(minute),
  type: "user",
  message: { role: "user", content: text },
  ...marks,
});

/** The ways the same words reach a chat's file without a person sending them. */
export const NOT_FROM_A_PERSON: Record<string, (text: string, minute: number) => Line> = {
  "written by the chat": chatSaid,
  "in a tool result": toolResult,
  "sent by a peer agent": (text, minute) =>
    marked(text, minute, { origin: { kind: "peer" }, isMeta: true }),
  "sent by another chat through the app's connector": (text, minute) =>
    fromApp(text, minute, { fromConnector: true, textNotTyped: true }),
  "in a summary": (text, minute) => marked(text, minute, { isCompactSummary: true }),
  "on a line with no marks": (text, minute) => marked(text, minute, {}),
  "marked only as typed, with no origin": (text, minute) =>
    marked(text, minute, { promptSource: "typed" }),
  "in hook or skill text": (text, minute) =>
    marked(text, minute, { origin: { kind: "human" }, isMeta: true }),
  "in a notification that arrived while busy": (text, minute) =>
    typedWhileBusy(text, minute, "task-notification"),
  "in a helper agent's chat": (text, minute) =>
    fromApp(text, minute, { isSidechain: true, agentId: "a1" }),
};
