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

/**
 * A message that waited while the chat was busy, with marks on the outer line,
 * on the inner one, or on both. The app writes its marks on either.
 */
export const queued = (text: string, minute: number, outer: Line, inner: Line = {}): Line => ({
  ...typedWhileBusy(text, minute),
  ...outer,
  attachment: {
    ...(typedWhileBusy(text, minute)["attachment"] as Line),
    ...inner,
  },
});

/** The record a message leaves when it is sent and has to wait. Without a text when it was made of blocks. */
export const enqueued = (text: string | undefined, minute: number): Line => ({
  type: "queue-operation",
  operation: "enqueue",
  timestamp: minuteAt(minute),
  sessionId: "chat",
  ...(text === undefined ? {} : { content: text }),
});

/** The record of a message that leaves the queue at the end of a turn; its line follows. */
export const dequeued = (minute: number): Line => ({
  type: "queue-operation",
  operation: "dequeue",
  timestamp: minuteAt(minute),
  sessionId: "chat",
});

/** The record of the waiting messages going back into the input field: the queue is cleared. */
export const poppedAll = (minute: number): Line => ({
  type: "queue-operation",
  operation: "popAll",
  timestamp: minuteAt(minute),
  sessionId: "chat",
});

/** The record of a message that leaves the queue in the middle of a turn; its line follows. */
export const takenMidTurn = (text: string, minute: number): Line => ({
  type: "queue-operation",
  operation: "remove",
  reason: "absorbed_mid_turn",
  timestamp: minuteAt(minute),
  sessionId: "chat",
  content: text,
});

/** Typed at `typed` and handed over at `handed` in the middle of a turn: the lines of its hand-over. */
export const overMidTurn = (text: string, typed: number, handed: number): Line[] => [
  takenMidTurn(text, handed),
  typedWhileBusy(text, typed),
];

/** Typed earlier and handed over at `handed` at the end of a turn: the lines of its hand-over. */
export const overAtTheEnd = (text: string, handed: number, promptSource = "queued"): Line[] => [
  dequeued(handed),
  fromApp(text, handed, { promptSource }),
];

/** Sent in the app as blocks: its line holds a list, and the record of its sending holds no text. */
export const inBlocks = (text: string, minute: number, extra: Line = {}): Line =>
  fromApp("", minute, {
    message: { role: "user", content: [{ type: "text", text }] },
    ...extra,
  });

/**
 * The app sends its own sentence when it goes on after an error. The line is
 * marked like one a person sent, and the record of its sending holds no text.
 */
export const appResumes = (minute: number): Line =>
  fromApp("", minute, {
    message: {
      role: "user",
      content: [
        { type: "text", text: "<system-reminder>\nMade up.\n</system-reminder>" },
        {
          type: "text",
          text: "Something went wrong while you were working. Please continue from where you left off.",
        },
      ],
    },
  });

/** The chat calls a tool and says nothing. */
export const chatWorks = (minute: number): Line => ({
  ...base(minute),
  type: "assistant",
  message: {
    role: "assistant",
    stop_reason: "tool_use",
    content: [{ type: "tool_use", id: "t", name: "Bash", input: {} }],
  },
});

const OTHER_CHAT_MARKS = { fromConnector: true, textNotTyped: true };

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
  // Sent by another chat while this one was in the middle of its work.
  "queued by another chat, marked on the inner line": (text, minute) =>
    queued(text, minute, {}, OTHER_CHAT_MARKS),
  "queued by another chat, marked on the outer line": (text, minute) =>
    queued(text, minute, OTHER_CHAT_MARKS),
  "queued by another chat, one mark on each line": (text, minute) =>
    queued(text, minute, { fromConnector: true }, { textNotTyped: true }),
  "queued by another chat, the other way round": (text, minute) =>
    queued(text, minute, { textNotTyped: true }, { fromConnector: true }),
  "queued with a hook mark on the outer line": (text, minute) =>
    queued(text, minute, { isMeta: true }),
  "queued with another writer named on the outer line": (text, minute) =>
    queued(text, minute, { origin: { kind: "peer" } }),
  "queued inside a summary": (text, minute) => queued(text, minute, { isCompactSummary: true }),
  "queued in a helper agent's chat": (text, minute) =>
    queued(text, minute, { isSidechain: true, agentId: "a1" }),
};
