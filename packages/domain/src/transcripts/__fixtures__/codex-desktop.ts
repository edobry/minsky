/** Synthetic Codex Desktop records. No real conversation is read. */
export function desktopExchange(
  chat: string,
  question: string,
  answer: string,
  fromMs: number,
  followUp = false
) {
  const promptTurn = followUp ? "reply-turn" : "question-turn";
  const turn = followUp ? "next-turn" : "reply-turn";
  const time = (ms: number) => new Date(fromMs + ms).toISOString();
  const event = (
    ms: number,
    type: string,
    fields: Record<string, unknown> = {}
  ): {
    type: string;
    timestamp: string;
    payload: Record<string, unknown>;
  } => ({
    type: "event_msg",
    timestamp: time(ms),
    payload: { type, ...fields },
  });
  function message(ms: number, role: "assistant" | "user", text: string, turn_id: string) {
    const id =
      ms === 750
        ? "msg_opening"
        : `msg_${role === "user" ? "reply" : "question"}-${followUp ? 2 : 1}`;
    return {
      type: "response_item",
      timestamp: time(ms),
      metadata: {
        client_authored: false,
        retained_source: { complete: true, id: { turn_id, message_id: id, role } },
      },
      payload: {
        type: "message",
        id,
        role,
        ...(role === "assistant" ? { phase: "final_answer", status: "completed" } : {}),
        content: [{ type: role === "user" ? "input_text" : "output_text", text }],
        internal_chat_message_metadata_passthrough: {
          turn_id,
          create_time: (fromMs + ms) / 1000,
          content_item_kinds: [`${role}.text`],
          ...(role === "user" ? { content_item_metadata: [{ provenance: { type: "user" } }] } : {}),
        },
      },
    };
  }
  const start = event(3000, "task_started", {
    turn_id: turn,
    root_turn_id: turn,
    turn_attribution: { turn_id: turn, root_turn_id: turn, turn_trigger: "composer" },
  });
  const input = message(3100, "user", answer, turn);
  const questionLine = message(1500, "assistant", question, promptTurn);
  const completed = event(3101, "item_completed", {
    thread_id: chat,
    turn_id: turn,
    started_at_ms: fromMs + 3100,
    completed_at_ms: fromMs + 3101,
    item: {
      type: "UserMessage",
      // Synthetic supported shape. Independent item ids are negative fixtures.
      id: input.payload.id,
      client_id: followUp ? "client-2" : "client-1",
      content: [{ type: "text", text: answer, text_elements: [] }],
    },
  });
  const records: unknown[] = [
    {
      type: "session_meta",
      payload: {
        id: chat,
        session_id: chat,
        source: "vscode",
        originator: "Codex Desktop",
        account_scoped: true,
        thread_source: "agent_created_thread",
      },
    },
    event(500, "task_started", { turn_id: promptTurn }),
    message(750, "user", "Which change?", promptTurn),
    questionLine,
    event(2000, "task_complete", { turn_id: promptTurn, last_agent_message: question }),
    start,
    { type: "turn_context", timestamp: time(3020), payload: { turn_id: turn, root_turn_id: turn } },
    input,
    completed,
  ];
  return { records, start, input, completed, questionLine, event };
}
