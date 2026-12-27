import { describe, expect, test } from "bun:test";
import { desktopExchange } from "./__fixtures__/codex-desktop";
import { readCodexConversation } from "./codex-rollout";
import { extractTurns } from "./turn-extractor";
const CHAT = "desk-one";
const ASK = "Open the window? [ask#42](minsky://ask/53fb447c-1893-41ef-879c-9dbca4b48359)";
const YES = "yes";
const ORIGIN = Date.parse("2026-04-21T00:00:00Z");
const make = () => desktopExchange(CHAT, ASK, YES, ORIGIN);
type Exchange = ReturnType<typeof make>;
const MARKER = "codex_reply";
function project(records: unknown[]) {
  return readCodexConversation([{ records }]).lines;
}
function latest(records: unknown[]) {
  return project(records)
    .filter((line) => line.type === MARKER)
    .at(-1)?.eligible;
}
describe("Codex Desktop evidence at the transcript boundary", () => {
  test("only a completed direct exchange supplies a receipt, without another turn or its own message text", () => {
    const { records } = make();
    const lines = project(records);
    const before = project(records.slice(0, -1));
    expect(lines.at(-1)).toMatchObject({
      type: MARKER,
      eligible: true,
      lineId: "msg_reply-1",
      startedAt: new Date(ORIGIN + 3000).toISOString(),
    });
    expect(lines.at(-1)).not.toHaveProperty("message");
    expect(JSON.stringify(lines.at(-1))).not.toContain(ASK);
    expect(lines.slice(0, -1)).toEqual(before);
    expect(extractTurns(lines)).toEqual(extractTurns(before));
    expect(project(records)).toEqual(lines);
  });
  test("an ordinary chat without an Ask keeps the original projection and ordinals", () => {
    const { records } = desktopExchange(CHAT, "Would you like a summary?", YES, ORIGIN);
    expect(project(records)).toEqual(project(records.slice(0, -1)));
  });
  const refusals: Record<string, (x: Exchange) => void> = {
    "queue origin": ({ start }) => {
      Object.assign(start.payload, {
        turn_attribution: {
          turn_trigger: "queue",
          turn_id: "reply-turn",
          root_turn_id: "reply-turn",
        },
      });
    },
    "agent parent": ({ start }) => {
      Object.assign(start.payload.turn_attribution as object, { parent_turn_id: "worker" });
    },
    "parent turn outside the attribution": ({ start }) => {
      start.payload.parent_turn_id = "prior";
    },
    "other turn in the reply context": ({ records }) => {
      records.splice(-2, 0, {
        type: "turn_context",
        payload: { turn_id: "other", root_turn_id: "other" },
      });
    },
    "completion in the future": ({ completed }) => {
      completed.payload.completed_at_ms = ORIGIN + 9100;
    },
    "agent source": ({ records }) => {
      records[0] = { type: "session_meta", payload: { source: { subagent: {} }, id: CHAT } };
    },
    "mixed content": ({ input }) => {
      input.payload.content.push({ type: "input_text", text: "if and only if" });
    },
    "incomplete record": ({ input }) => {
      input.metadata.retained_source.complete = false;
    },
    "client fragment": ({ input }) => {
      input.metadata.client_authored = true;
    },
    "unmarked input": ({ input }) => {
      input.payload.internal_chat_message_metadata_passthrough.content_item_metadata = [];
    },
    "injected input": ({ input }) => {
      input.payload.internal_chat_message_metadata_passthrough.content_item_metadata = [
        { provenance: { type: "hook" } },
      ];
    },
    "message in another turn": ({ input }) => {
      input.payload.internal_chat_message_metadata_passthrough.turn_id = "peer-turn";
    },
    "uncertain timing": ({ start }) => {
      start.timestamp = "";
    },
    "wrong thread": ({ completed }) => {
      completed.payload.thread_id = "another";
    },
    "a second input mid-turn": ({ records, input }) => {
      records.splice(-1, 0, input);
    },
    "same turn, text and time but a different completed item": ({ completed }) => {
      completed.payload.item = { ...(completed.payload.item as object), id: "msg_other" };
    },
    "a matching client id on the wrong completed item": ({ completed, input }) => {
      completed.payload.item = {
        ...(completed.payload.item as object),
        id: "another-reply",
        client_id: input.payload.id,
      };
    },
    "a differently worded receipt": ({ completed }) => {
      completed.payload.item = {
        ...(completed.payload.item as object),
        content: [{ type: "text", text: "no", text_elements: [] }],
      };
    },
    interruption: ({ records, event }) => {
      records.push(event(3500, "turn_aborted"));
    },
    rollback: ({ records, event }) => {
      records.push(event(3500, "thread_rolled_back"));
    },
    "later input": ({ records, input }) => {
      records.push(input);
    },
    "new turn": ({ records, event }) => {
      records.push(event(3500, "task_started"));
    },
    "unknown control": ({ records, event }) => {
      records.push(event(3500, "message_retracted"));
    },
    "peer delivery": ({ records }) => {
      records.push({
        type: "response_item",
        payload: { type: "function_call_output", name: "send_message_to_thread", output: YES },
      });
    },
    "mixed question": ({ questionLine }) => {
      questionLine.payload.content.push({ type: "output_text", text: "Or wait?" });
    },
    "different final": ({ questionLine }) => {
      questionLine.payload.phase = "commentary";
    },
  };
  test.each(Object.entries(refusals))("does not authorize a reply after %s", (_why, alter) => {
    const example = make();
    alter(example);
    expect(latest(example.records)).not.toBe(true);
  });
  test("each later question needs its own reply and completed turn", () => {
    const { records, event } = make();
    const second = desktopExchange(CHAT, ASK, "no", ORIGIN + 10000, true);
    const joined = [
      ...records,
      event(4000, "item_completed", { item: { type: "AgentMessage" } }),
      ...second.records.slice(3),
    ];
    expect(
      project(joined)
        .filter((line) => line.type === MARKER)
        .map((line) => line.eligible)
    ).toEqual([true, false, true]);
    expect(project(joined).at(-1)?.lineId).toBe("msg_reply-2");
  });
  test("a different later turn cannot reuse an old message id", () => {
    const { records, input } = make();
    const repeated = desktopExchange(CHAT, ASK, "no", ORIGIN + 10000, true);
    repeated.input.payload.id = input.payload.id;
    repeated.input.metadata.retained_source.id.message_id = input.payload.id;
    repeated.completed.payload.item = {
      ...(repeated.completed.payload.item as object),
      id: input.payload.id,
    };
    expect(latest([...records, ...repeated.records.slice(3)])).not.toBe(true);
  });

  test.each([undefined, 2])(
    "aligns copied messages without copying receipts, overlap %s",
    (overlap) => {
      const { records, questionLine, input } = make();
      const before = project(records);
      const { lines } = readCodexConversation([
        { records },
        { records: [records[0], questionLine, input], overlap },
      ]);
      expect(lines.slice(0, -1)).toEqual(before);
      expect(lines.at(-1)).toMatchObject({ type: MARKER, eligible: false });
      expect(extractTurns(lines)).toEqual(extractTurns(before));
    }
  );
  test("a continuation cannot reuse the previous reply", () => {
    const { records } = make();
    const { lines } = readCodexConversation([{ records }, { records: [records[0]] }]);
    expect(lines.filter((l) => l.type === MARKER).at(-1)?.eligible).toBe(false);
  });
});
