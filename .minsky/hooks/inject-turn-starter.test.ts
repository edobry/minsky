import { describe, expect, test } from "bun:test";
import {
  classifyPrompt,
  formatDuration,
  run,
  type TurnStarterDecision,
  type TurnStarterIo,
} from "./inject-turn-starter";
import type { ClaudeHookInput } from "./types";

// Every line in this file is invented.

const CONVERSATION_ID = "conversation-1";
const UNKNOWN = "<unknown>";
const MISMATCH_EVENT = "origin-mismatch";
const NOW = Date.parse("2026-01-02T12:00:00.000Z");
const LAST_WROTE = "2026-01-02T08:52:00.000Z"; // 3 h 8 min before NOW

const REPORT =
  'Another Claude session sent a message:\n<agent-message from="worker-1">done</agent-message>';
const NOTICE = "<task-notification>\n<task-id>t1</task-id>\n</task-notification>";

const AWAY_FIVE =
  "This turn was started by a worker, another chat or a background job, not by Eugene. " +
  "Eugene last wrote here 3 h 8 min ago, and 5 closing messages are waiting for them. " +
  "Close with one or two short sentences: what changed, and whether work goes on, waits " +
  "(for what), or is done. Write it in full only if it is the result of Eugene's last " +
  "request, if something now needs Eugene or is broken, or if it would surprise them.";

const backNote = (since: string, waiting: number): string =>
  `Eugene is back after ${since}. ${waiting} closing messages are waiting; assume none was ` +
  "read. Answer their message first. Then say what is true now and what needs Eugene, with " +
  "each question in full, and briefly what changed, what went wrong and what is still to do. " +
  "Do not refer to earlier messages.";

const BACK_FIVE = backNote("3 h 8 min", 5);

/** A timestamp this many minutes before NOW. */
const minutesAgo = (minutes: number): string => new Date(NOW - minutes * 60_000).toISOString();

let nextId = 0;

function typed(text: string, timestamp = LAST_WROTE): object {
  return {
    type: "user",
    timestamp,
    origin: { kind: "human" },
    message: { role: "user", content: text },
  };
}

function machine(text: string, kind = "peer"): object {
  return {
    type: "user",
    timestamp: "2026-01-02T09:00:00.000Z",
    isMeta: true,
    origin: { kind },
    message: { role: "user", content: text },
  };
}

function queued(text: string, kind: string, timestamp = LAST_WROTE): object {
  return {
    type: "attachment",
    timestamp,
    attachment: {
      type: "queued_command",
      origin: { kind },
      prompt: [{ type: "text", text }],
    },
  };
}

function assistant(
  stopReason: string,
  blocks: object[],
  extra: { id?: string; model?: string } = {}
): object {
  nextId += 1;
  return {
    type: "assistant",
    message: {
      role: "assistant",
      id: extra.id ?? `msg_${nextId}`,
      model: extra.model ?? "model-x",
      stop_reason: stopReason,
      content: blocks,
    },
  };
}

const closing = (): object => assistant("end_turn", [{ type: "text", text: "finished" }]);
const closings = (n: number): object[] => Array.from({ length: n }, closing);

const jsonl = (lines: object[]): string => lines.map((l) => JSON.stringify(l)).join("\n");

interface Harness {
  io: TurnStarterIo;
  logs: Array<Record<string, unknown>>;
  decisions: Map<string, TurnStarterDecision>;
  setTranscript(lines: object[]): void;
}

function harness(lines: object[] | Error): Harness {
  let content: string | Error = lines instanceof Error ? lines : jsonl(lines);
  const logs: Array<Record<string, unknown>> = [];
  const decisions = new Map<string, TurnStarterDecision>();
  return {
    logs,
    decisions,
    setTranscript(next) {
      content = jsonl(next);
    },
    io: {
      readTranscript() {
        if (content instanceof Error) throw content;
        return content;
      },
      readDecision: (id) => decisions.get(id) ?? null,
      writeDecision: (id, decision) => {
        decisions.set(id, decision);
      },
      appendLog: (record) => {
        logs.push(record);
      },
    },
  };
}

function fire(
  h: Harness,
  prompt: string,
  over: Partial<ClaudeHookInput> = {},
  env: NodeJS.ProcessEnv = {}
) {
  const input: ClaudeHookInput = {
    session_id: CONVERSATION_ID,
    transcript_path: `/invented/${CONVERSATION_ID}.jsonl`,
    cwd: "/invented",
    hook_event_name: "UserPromptSubmit",
    prompt,
    ...over,
  };
  return run(input, undefined, { io: h.io, now: () => NOW, env });
}

const fiveWaiting = (): object[] => [typed("please start"), ...closings(5)];

describe("inject-turn-starter acceptance tests", () => {
  test("a worker's report with five messages waiting gets the away note", () => {
    expect(fire(harness(fiveWaiting()), REPORT)?.additionalContext).toBe(AWAY_FIVE);
  });

  test("a background notice gets the away note", () => {
    expect(fire(harness(fiveWaiting()), NOTICE)?.additionalContext).toBe(AWAY_FIVE);
  });

  test("a typed prompt with five messages waiting gets the return note", () => {
    expect(fire(harness(fiveWaiting()), "where are we?")?.additionalContext).toBe(BACK_FIVE);
  });

  test("a typed prompt 40 minutes after Eugene's last message gets the return note", () => {
    const h = harness([typed("please start", minutesAgo(40)), ...closings(5)]);
    expect(fire(h, "where are we?")?.additionalContext).toBe(backNote("40 min", 5));
  });

  test("after 10 minutes five waiting give no note and ten do", () => {
    const five = harness([typed("please start", minutesAgo(10)), ...closings(5)]);
    expect(fire(five, "where are we?")?.additionalContext).toBeUndefined();
    const ten = harness([typed("please start", minutesAgo(10)), ...closings(10)]);
    expect(fire(ten, "where are we?")?.additionalContext).toBe(backNote("10 min", 10));
  });

  test("a typed prompt after one closing message gets no note", () => {
    const h = harness([typed("please start"), closing()]);
    expect(fire(h, "and then?")?.additionalContext).toBeUndefined();
  });

  test("a worker's report while only one closing message waits gets no note", () => {
    const h = harness([typed("please start"), closing()]);
    expect(fire(h, REPORT)?.additionalContext).toBeUndefined();
  });

  test("a report that arrives while Eugene's turn is still running gets no note", () => {
    const h = harness([
      typed("first"),
      ...closings(5),
      typed("second"),
      assistant("tool_use", [{ type: "tool_use", name: "Bash", input: {} }]),
    ]);
    expect(fire(h, REPORT)?.additionalContext).toBeUndefined();
  });

  test("an unreadable transcript gives no note and logs one error", () => {
    const h = harness(new Error("EACCES"));
    const outcome = fire(h, REPORT);
    expect(outcome?.additionalContext).toBeUndefined();
    expect(outcome?.auditLines).toHaveLength(1);
    expect(h.logs).toHaveLength(1);
    expect(h.logs[0]?.["event"]).toBe("transcript-unreadable");
  });

  test("a typed prompt that quotes a worker's report is not a worker's report", () => {
    const quoted = `look at this:\n${REPORT}`;
    expect(classifyPrompt(quoted)).toBe("eugene");
    expect(classifyPrompt(`<pasted_content id="1">\n${REPORT}\n</pasted_content>`)).toBe("eugene");
    expect(fire(harness(fiveWaiting()), quoted)?.additionalContext).toBe(BACK_FIVE);
  });
});

// mt#6425: plain text can carry a human origin even when an app forwarded it.
describe("messages forwarded through the app", () => {
  const prompt = "please send a report";
  const marks = { fromConnector: true, textNotTyped: true };
  const forwardedNotice = "The app forwarded this message.";
  const correction = expect.objectContaining({
    event: MISMATCH_EVENT,
    decided: "eugene",
    origin: "other_chat",
  });
  const forwarded = { ...typed(prompt, minutesAgo(5)), ...marks };

  test("uses the brief note without guessing who is reading when the marks are visible", () => {
    const h = harness([...fiveWaiting(), forwarded]);

    const note = fire(h, prompt)?.additionalContext;

    expect(note).toContain(forwardedNotice);
    expect(note).toContain("Close with one or two short sentences");
    expect(note).not.toContain("Eugene is back");
    expect(h.logs).toEqual([expect.objectContaining({ starter: "machine", waiting: 5 })]);
    expect(h.decisions.get(CONVERSATION_ID)?.kind).toBe("machine");
  });

  test("correction keeps the time and closings since the last direct message", () => {
    const prior = [typed("start", minutesAgo(30 * 60)), ...closings(3)];
    const h = harness(prior);
    expect(fire(h, prompt)?.additionalContext).toBe(backNote("30 h 0 min", 3));
    h.setTranscript([...prior, forwarded, ...closings(2)]);

    const note = fire(h, REPORT)?.additionalContext;

    expect(note).toContain("30 h 0 min ago, and 5 closing messages");
    expect(h.logs.filter((l) => l["event"] === MISMATCH_EVENT)).toEqual([correction]);
    expect(h.logs.filter((l) => l["starter"] === "eugene")).toHaveLength(1);
    expect(JSON.stringify(h.logs)).not.toContain(prompt);
  });

  test("uses marks supplied with the prompt before the transcript catches up", () => {
    const input = { prompt, ...marks };
    const h = harness([typed("start", minutesAgo(1)), ...closings(3)]);
    expect(fire(h, prompt, input)?.additionalContext).toContain(forwardedNotice);
  });

  test("a forwarded queued command keeps the last direct message as the starting point", () => {
    const queuedMessage = { ...queued(prompt, "human", minutesAgo(5)), ...marks };
    const h = harness([...fiveWaiting(), queuedMessage, closing()]);
    expect(fire(h, REPORT)?.additionalContext).toContain("3 h 8 min ago, and 6 closing messages");
  });

  test("a single mark still allows a direct return and resets the count", () => {
    for (const mark of [{ fromConnector: true }, { textNotTyped: true }]) {
      const direct = { ...typed(prompt, minutesAgo(5)), ...mark };
      const h = harness([...fiveWaiting(), direct]);
      expect(fire(h, prompt)?.additionalContext).toBe(BACK_FIVE);
      h.setTranscript([...fiveWaiting(), direct, closing()]);
      expect(fire(h, REPORT)).toBeNull();
    }
  });

  test("a new direct prompt can repeat an answered forwarded message verbatim", () => {
    const h = harness([...fiveWaiting(), forwarded, closing()]);
    expect(fire(h, prompt)?.additionalContext).toBe(backNote("3 h 8 min", 6));
  });

  test("a direct repeat cannot inherit an unanswered forward while its own line is late", () => {
    const prior = [...fiveWaiting(), forwarded];
    const h = harness(prior);
    fire(h, prompt);

    expect(fire(h, prompt)?.additionalContext).toBe(BACK_FIVE);
    expect(h.decisions.get(CONVERSATION_ID)?.kind).toBe("eugene");
    h.setTranscript([...prior, typed(prompt, minutesAgo(1))]);
    expect(fire(h, REPORT)).toBeNull();
    expect(h.logs.filter((l) => l["event"] === MISMATCH_EVENT)).toEqual([]);
  });

  test("a forwarded repeat keeps the unanswered direct message in the count", () => {
    const prior = [...fiveWaiting(), typed(prompt, minutesAgo(1))];
    const h = harness(prior);
    fire(h, prompt);
    const input = { prompt, ...marks };

    expect(fire(h, prompt, input)).toBeNull();
    expect(h.decisions.get(CONVERSATION_ID)?.kind).toBe("machine");
    h.setTranscript([...prior, forwarded]);
    expect(fire(h, REPORT)).toBeNull();
    expect(h.logs.filter((l) => l["event"] === MISMATCH_EVENT)).toEqual([]);
  });

  test("a different prompt id rules out an unanswered identical forward without a decision", () => {
    const h = harness([...fiveWaiting(), { ...forwarded, promptId: "first" }]);
    const input = { prompt, prompt_id: "second" };

    expect(fire(h, prompt, input)?.additionalContext).toBe(BACK_FIVE);
    expect(h.decisions.get(CONVERSATION_ID)?.kind).toBe("eugene");
  });

  test("an exact current id does not settle an earlier missing prompt with the same text", () => {
    const prior = fiveWaiting();
    const h = harness(prior);
    const first = { prompt, prompt_id: "first" };
    const second = { prompt, prompt_id: "second" };
    fire(h, prompt, first);
    h.setTranscript([...prior, { ...forwarded, promptId: second.prompt_id }]);

    expect(fire(h, prompt, second)?.additionalContext).toContain(forwardedNotice);
    expect(h.logs.filter((l) => l["event"] === MISMATCH_EVENT)).toEqual([]);
  });

  test("a replay of the same prompt id can reconcile its newly visible marks", () => {
    const prior = fiveWaiting();
    const h = harness(prior);
    const input = { prompt, prompt_id: "replayed" };
    fire(h, prompt, input);
    h.setTranscript([...prior, { ...forwarded, promptId: input.prompt_id }]);

    fire(h, prompt, input);

    expect(h.logs.filter((l) => l["event"] === MISMATCH_EVENT)).toEqual([correction]);
    expect(h.decisions.get(CONVERSATION_ID)?.kind).toBe("machine");
    expect(JSON.stringify(h.decisions.get(CONVERSATION_ID))).not.toContain(input.prompt_id);
  });

  test("a different stored id cannot contradict a previous missing prompt by text alone", () => {
    const prior = fiveWaiting();
    const h = harness(prior);
    const input = { prompt, prompt_id: "absent" };
    fire(h, prompt, input);
    h.setTranscript([...prior, { ...forwarded, promptId: "unrelated" }, closing()]);

    fire(h, REPORT);

    expect(h.logs.filter((l) => l["event"] === MISMATCH_EVENT)).toEqual([]);
  });

  test("a direct input mark rules out an unanswered forward with the same text", () => {
    for (const mark of [{ fromConnector: true }, { textNotTyped: true }]) {
      const h = harness([...fiveWaiting(), forwarded]);
      expect(fire(h, prompt, { prompt, ...mark })?.additionalContext).toBe(BACK_FIVE);
      expect(h.decisions.get(CONVERSATION_ID)?.kind).toBe("eugene");
    }
  });

  test("a second visible copy can carry different marks without an intervening answer", () => {
    const prior = fiveWaiting();
    const h = harness(prior);
    fire(h, prompt);
    h.setTranscript([...prior, forwarded, typed(prompt, minutesAgo(1))]);

    expect(fire(h, prompt)?.additionalContext).toBe(BACK_FIVE);
    expect(h.logs).toContainEqual(correction);
    expect(h.decisions.get(CONVERSATION_ID)?.kind).toBe("eugene");
  });

  test("reconciliation looks past an already stored direct repeat of the same text", () => {
    const h = harness(fiveWaiting());
    fire(h, prompt);
    h.setTranscript([...fiveWaiting(), forwarded, closing(), typed(prompt)]);

    fire(h, prompt);

    expect(h.logs).toContainEqual(correction);
  });

  test("an older identical forward cannot contradict a direct prompt still missing from disk", () => {
    const h = harness([...fiveWaiting(), forwarded, closing()]);
    fire(h, prompt);

    fire(h, UNKNOWN);

    expect(h.logs.filter((l) => l["event"] === MISMATCH_EVENT)).toEqual([]);
    expect(h.decisions.get(CONVERSATION_ID)?.kind).toBe("eugene");
  });

  test("a repeated hook call corrects the first decision once the forwarded line appears", () => {
    const h = harness(fiveWaiting());
    fire(h, prompt);
    h.setTranscript([...fiveWaiting(), forwarded]);

    fire(h, prompt);

    expect(h.logs.filter((l) => l["starter"] === "eugene")).toHaveLength(1);
    expect(h.logs).toContainEqual(correction);
  });

  test("one line for two submissions corrects the first without a second note", () => {
    const prior = fiveWaiting();
    const h = harness(prior);
    fire(h, prompt);
    h.setTranscript([...prior, forwarded]);

    expect(fire(h, prompt)?.additionalContext).toBeUndefined();
    expect(h.logs.filter((l) => l["event"] === MISMATCH_EVENT)).toEqual([correction]);
    expect(h.decisions.get(CONVERSATION_ID)?.kind).toBe("machine");
  });

  test("a decision saved before the hook recorded transcript positions still reconciles", () => {
    const h = harness(fiveWaiting());
    fire(h, prompt);
    const saved = h.decisions.get(CONVERSATION_ID);
    if (!saved) throw new Error("Missing decision for the submitted prompt");
    h.decisions.set(CONVERSATION_ID, { kind: saved.kind, promptHash: saved.promptHash });
    h.setTranscript([...fiveWaiting(), forwarded, closing()]);

    fire(h, REPORT);

    expect(h.logs).toContainEqual(correction);
  });

  test("an unclassified next turn still corrects the stored decision only once", () => {
    const h = harness(fiveWaiting());
    fire(h, prompt);
    h.setTranscript([...fiveWaiting(), forwarded, closing()]);

    fire(h, UNKNOWN);
    fire(h, UNKNOWN);

    expect(h.decisions.get(CONVERSATION_ID)?.kind).toBe("machine");
    expect(h.logs.filter((l) => l["event"] === MISMATCH_EVENT)).toHaveLength(1);
  });
});

describe("who started the turn", () => {
  test("knows the envelopes, also behind a system-reminder block", () => {
    for (const prompt of [
      REPORT,
      NOTICE,
      'Another Claude session sent a message:\n<cross-session-message from="x">hi',
      "[SYSTEM NOTIFICATION - NOT USER INPUT]\nsomething finished",
      `<system-reminder>\nnote\n</system-reminder>\n\n${NOTICE}`,
    ]) {
      expect(classifyPrompt(prompt)).toBe("machine");
    }
  });

  test("leaves a prompt it cannot place alone", () => {
    for (const prompt of [
      "",
      "<system-reminder>only</system-reminder>",
      "<something-new>x</something-new>",
      "[Artifact comment sent to Claude]\nplease look",
      "The app was quit while you were working. Please continue.",
      "Another Claude session sent a message:\nwith no tag",
    ]) {
      expect(classifyPrompt(prompt)).toBe("unknown");
    }
    expect(fire(harness(fiveWaiting()), "<something-new>x</something-new>")).toBeNull();
  });
});

describe("counting", () => {
  const waiting = (lines: object[]) => fire(harness(lines), REPORT)?.additionalContext;

  test("counts one message split over several lines once", () => {
    const split = [
      assistant("end_turn", [{ type: "thinking", thinking: "x" }], { id: "same" }),
      assistant("end_turn", [{ type: "text", text: "a" }], { id: "same" }),
      assistant("end_turn", [{ type: "text", text: "b" }], { id: "same" }),
    ];
    expect(waiting([typed("go"), ...split, ...closings(1)])).toBeUndefined();
  });

  test("leaves out synthetic lines, sidechains and messages without text", () => {
    const lines = [
      typed("go"),
      ...closings(2),
      assistant("end_turn", [{ type: "text", text: "x" }], { model: "<synthetic>" }),
      assistant("end_turn", [{ type: "thinking", thinking: "x" }]),
      { ...closing(), isSidechain: true },
    ];
    expect(waiting(lines)).toBeUndefined();
  });

  test("a message Eugene typed while the agent worked counts as theirs", () => {
    const lines = [typed("go"), ...closings(5), queued("one more thing", "human"), closing()];
    expect(waiting(lines)).toBeUndefined();
  });

  test("queued notices and machine lines are not from Eugene", () => {
    const lines = [
      typed("go"),
      ...closings(3),
      machine(REPORT),
      queued(NOTICE, "task-notification"),
      ...closings(2),
    ];
    expect(waiting(lines)).toContain("and 5 closing messages are waiting");
  });

  test("a current prompt already in the transcript is not counted as the last one", () => {
    const lines = [...fiveWaiting(), typed("where are we?", "2026-01-02T11:59:59.000Z")];
    expect(fire(harness(lines), "where are we?")?.additionalContext).toBe(BACK_FIVE);
  });

  test("no message from Eugene in the transcript means no note", () => {
    expect(waiting([machine(REPORT), ...closings(5)])).toBeUndefined();
  });
});

describe("when the return note is due", () => {
  const note = (minutes: number, waiting: number, prompt = "hello") =>
    fire(harness([typed("go", minutesAgo(minutes)), ...closings(waiting)]), prompt)
      ?.additionalContext;

  test("holds at exactly 30 minutes and at exactly ten waiting", () => {
    expect(note(29, 9)).toBeUndefined();
    expect(note(30, 3)).toBeDefined();
    expect(note(0, 10)).toBeDefined();
    expect(note(600, 2)).toBeUndefined();
  });

  test("the away note does not wait for 30 minutes", () => {
    expect(note(1, 3, REPORT)).toBeDefined();
  });
});

describe("where it stays silent", () => {
  test("in workers and in runs without a person", () => {
    expect(fire(harness(fiveWaiting()), REPORT, { agent_id: "a1" })).toBeNull();
    expect(fire(harness(fiveWaiting()), REPORT, {}, { CLAUDE_CODE_ENTRYPOINT: "sdk-cli" })).toBe(
      null
    );
  });
});

describe("the log", () => {
  test("a note leaves a line with the starter and the count, without message text", () => {
    const h = harness(fiveWaiting());
    const outcome = fire(h, REPORT);
    expect(h.logs).toEqual([
      {
        timestamp: new Date(NOW).toISOString(),
        event: "note",
        conversationId: CONVERSATION_ID,
        starter: "machine",
        waiting: 5,
      },
    ]);
    expect(JSON.stringify([h.logs, [...h.decisions.values()], outcome?.auditLines])).not.toContain(
      "worker-1"
    );
  });

  test("logs a mismatch when a prompt taken for Eugene's turns out not to be", () => {
    const h = harness(fiveWaiting());
    const changed = "A new envelope says a worker finished";
    fire(h, changed);
    h.setTranscript([...fiveWaiting(), machine(changed), closing()]);
    fire(h, "hello");
    expect(h.logs.filter((l) => l["event"] === MISMATCH_EVENT)).toEqual([
      expect.objectContaining({ decided: "eugene", origin: "peer" }),
    ]);
  });

  test("logs no mismatch when the decision holds", () => {
    const h = harness(fiveWaiting());
    fire(h, REPORT);
    h.setTranscript([...fiveWaiting(), machine(REPORT), closing()]);
    fire(h, NOTICE);
    h.setTranscript([...fiveWaiting(), queued(NOTICE, "task-notification"), closing()]);
    fire(h, "hello");
    expect(h.logs.filter((l) => l["event"] === MISMATCH_EVENT)).toEqual([]);
  });
});

describe("formatDuration", () => {
  test("writes hours and minutes", () => {
    expect(formatDuration(8 * 60_000)).toBe("8 min");
    expect(formatDuration((11 * 60 + 39) * 60_000)).toBe("11 h 39 min");
  });
});
