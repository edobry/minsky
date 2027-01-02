import { describe, expect, test } from "bun:test";
import {
  buildUncheckedUnknownReminder,
  couldHaveLookedUp,
  findUncertaintyPhrases,
  findUncheckedUnknown,
  UNCHECKED_UNKNOWN_INJECTION_ENABLED,
} from "./unchecked-unknown";
import { buildReminder, detectUncheckedUnknown, run } from "./operator-deferral-detector";
import type { TranscriptLine } from "./transcript";
import type { ClaudeHookInput } from "./types";
import { ctxWith } from "./operator-deferral-fixtures";

// The three real cases (mem#1398), shortened. Each keeps the claim as written
// and the order of the tool calls around it in its transcript.
const TIER_CASE =
  "- **What the names mean.** The plan returns astra, sol, terra and luna with no " +
  "descriptions, so I can't say which is the heavy tier and which is the cheap one.";
const TERMS_CASE =
  "I can't tell you why the plan has a 5-hour limit or whether it's supposed to. The plan's " +
  "terms aren't something I can look up, and the docs I can reach cover the developer API, " +
  "not subscription plans. Here are the likely explanations, none of which I've checked:";
const ACCOUNT_CASE =
  "This morning I said the reviewer very likely uses the plan that renews on Monday. That's " +
  "now only a guess: another chat found that the reviewer has its own sign-in, which " +
  "could be a different account.";

function operator(text: string): TranscriptLine {
  return {
    type: "user",
    message: { role: "user", content: text },
    origin: { kind: "human" },
  } as TranscriptLine;
}

function peer(text: string, handback = false): TranscriptLine {
  return {
    type: "user",
    isMeta: true,
    message: { role: "user", content: text },
    origin: { kind: "peer", ...(handback ? { handback: true } : {}) },
  } as TranscriptLine;
}

function notification(): TranscriptLine {
  return {
    type: "user",
    message: { role: "user", content: "<task-notification>done</task-notification>" },
    origin: { kind: "task-notification" },
  } as TranscriptLine;
}

function says(text: string, uuid = "line-1"): TranscriptLine {
  return {
    type: "assistant",
    uuid,
    message: { role: "assistant", content: [{ type: "text", text }] },
  } as TranscriptLine;
}

function calls(name: string, input: Record<string, unknown> = {}): TranscriptLine {
  return {
    type: "assistant",
    message: { role: "assistant", content: [{ type: "tool_use", id: name, name, input }] },
  } as TranscriptLine;
}

/** A conversation the principal opened, judged on everything after his message. */
function judge(...rest: TranscriptLine[]) {
  return findUncheckedUnknown([operator("how does that work?"), ...rest], rest);
}

describe("the three real cases count", () => {
  test("tier names declared unknowable, with no tool call", () => {
    expect(judge(says(TIER_CASE))?.phrase).toBe("I can't say");
  });

  test("plan terms declared impossible to look up, after calls that were not a search", () => {
    const hit = judge(
      calls("Skill", { skill: "explain-usage" }),
      calls("ToolSearch", { query: "select:get_usage" }),
      calls("mcp__ccd_session_mgmt__get_usage"),
      says(TERMS_CASE)
    );
    expect(hit?.phrase).toBe("aren't something I can look up");
    expect(hit?.kind).toBe("lookup");
  });

  test("shared account downgraded to a guess after another chat's message", () => {
    // The turn had run many commands before that message; none of them came after it.
    const turn = [
      calls("Bash", { command: "bun find.ts" }),
      peer("The reviewer has its own sign-in, from file names only."),
      calls("mcp__minsky__tasks_spec_patch"),
      calls("SendMessage"),
      calls("mcp__minsky__memory_patch"),
      calls("mcp__ccd_turn__wrap_up"),
      says(ACCOUNT_CASE, "line-guess"),
      peer("Next report."),
      calls("Bash", { command: "ls" }),
    ];
    expect(judge(...turn)).toEqual({
      kind: "unknown",
      phrase: "only a guess",
      lineUuid: "line-guess",
    });
  });
});

describe("text that must not count", () => {
  const excused: Array<[string, string]> = [
    ["says what was checked", "I haven't seen it run in the app yet; I checked the log only."],
    ["a future unknown", "Whether the pace stays like this is not known."],
    ["a check, then the limit of it", "I checked both files. Which one wins is unknown."],
    ["a search that found nothing", "I searched the docs and I don't know the limit."],
    ["what will happen", "I can't say how long the merge queue will take."],
    ["how it goes later", "It is unknown whether the fix holds under load."],
    ["the principal's wish", "I don't know whether you want the old name kept."],
    ["the principal's preference", "That's a guess about your preference."],
    ["what he would rather", "I can't tell which one you'd rather ship first."],
    ["a quoted phrase", 'The old reply said "only a guess", which was wrong.'],
    ["a phrase in code", "The pattern is `I don't know`, and it lives in the matcher."],
    ["no uncertainty", "Both sign-in files name the same account."],
    ["a hedge of another shape", "The review probably lands within the hour."],
    ["talk about a design", "The reminder could well be a separate hook."],
  ];

  for (const [name, text] of excused) {
    test(name, () => {
      expect(judge(says(text))).toBeUndefined();
    });
  }

  test("a denied check does not excuse the claim", () => {
    expect(findUncertaintyPhrases("I haven't run it. That is only a guess.")).toHaveLength(1);
    expect(
      findUncertaintyPhrases("I don't know the cause, and nothing I checked was run.")
    ).toHaveLength(1);
  });

  test("a read in the same stretch discharges an unknown", () => {
    expect(judge(calls("Read", { file_path: "/a" }), says(ACCOUNT_CASE))).toBeUndefined();
    expect(judge(calls("mcp__ccd_session_mgmt__list_events"), says(TIER_CASE))).toBeUndefined();
  });

  test("a search discharges a claim that it cannot be looked up", () => {
    expect(judge(calls("WebSearch"), says(TERMS_CASE))).toBeUndefined();
    expect(
      judge(calls("Bash", { command: "curl https://example.com/terms" }), says(TERMS_CASE))
    ).toBeUndefined();
  });

  test("Codex lookup tools count the same way as Claude's", () => {
    expect(couldHaveLookedUp({ name: "exec_command", input: { cmd: "ls" } }, "unknown")).toBe(true);
    expect(
      couldHaveLookedUp(
        { name: "exec_command", input: { cmd: "curl https://example.com/terms" } },
        "lookup"
      )
    ).toBe(true);
    expect(couldHaveLookedUp({ name: "exec_command", input: { cmd: "ls" } }, "lookup")).toBe(false);
    expect(couldHaveLookedUp({ name: "web_search", input: { query: "terms" } }, "lookup")).toBe(
      true
    );
    expect(couldHaveLookedUp({ name: "read_file", input: { path: "/a" } }, "unknown")).toBe(true);
    expect(couldHaveLookedUp({ name: "grep_files", input: { pattern: "x" } }, "unknown")).toBe(
      true
    );
    expect(couldHaveLookedUp({ name: "list_dir", input: { path: "." } }, "unknown")).toBe(true);
    expect(couldHaveLookedUp({ name: "apply_patch", input: { patch: "x" } }, "unknown")).toBe(
      false
    );
    expect(couldHaveLookedUp({ name: "request_user_input_async", input: {} }, "unknown")).toBe(
      false
    );
  });

  test("a task notice and a subagent's hand-back do not end the stretch", () => {
    const check = calls("Bash", { command: "cmp a b" });
    expect(judge(check, notification(), says(ACCOUNT_CASE))).toBeUndefined();
    expect(judge(check, peer("report", true), says(ACCOUNT_CASE))).toBeUndefined();
  });

  test("a conversation the principal never typed in", () => {
    const turn = [says(ACCOUNT_CASE)];
    expect(findUncheckedUnknown([peer("go"), ...turn], turn)).toBeUndefined();
  });

  test("text outside the completed turn", () => {
    const lines = [operator("a"), says(ACCOUNT_CASE), operator("b"), says("Done.")];
    expect(findUncheckedUnknown(lines, [lines[3] as TranscriptLine])).toBeUndefined();
  });
});

describe("couldHaveLookedUp", () => {
  test("a write is not a read", () => {
    for (const name of [
      "mcp__minsky__tasks_status_set",
      "mcp__minsky__session_search_replace",
      "mcp__minsky__memory_patch",
      "SendMessage",
      "Edit",
    ]) {
      expect(couldHaveLookedUp({ name, input: {} }, "unknown")).toBe(false);
    }
  });
});

describe("the reminder and the log", () => {
  test("is not shown yet", () => {
    expect(UNCHECKED_UNKNOWN_INJECTION_ENABLED).toBe(false);
  });

  test("asks for the check, and never for the uncertainty to be left out", () => {
    const reminder = buildUncheckedUnknownReminder("only a guess");
    expect(reminder).toContain("Name the check that would settle it and run it");
    expect(reminder).toContain("say why it cannot run");
    expect(reminder).toContain('an honest "not checked" is better than a confident guess');
    expect(reminder).toContain("Do not drop the uncertainty");
  });

  test("the detector's reminder uses that text, without the deferral wording", () => {
    const lines = [operator("a"), says(TIER_CASE)];
    const rendered = buildReminder(detectUncheckedUnknown(lines, lines.slice(1)));
    expect(rendered).toBe(buildUncheckedUnknownReminder("I can't say"));
  });

  test("a run records the matched phrase and no other message text, and shows nothing", async () => {
    const lines = [operator("which tier?"), says(TIER_CASE), operator("thanks")];
    const outcome = await run(
      { session_id: "s", transcript_path: "/t", cwd: "/c" } as ClaudeHookInput,
      ctxWith(lines),
      undefined,
      Number.NaN,
      () => {}
    );

    expect(outcome?.additionalContext).toBeUndefined();
    expect(outcome?.calibration?.["matches"]).toEqual([
      {
        category: "unchecked-unknown",
        phrase: "I can't say",
        context: "I can't say",
        line_uuid: "line-1",
      },
    ]);
  });
});
