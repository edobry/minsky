// Tests for the replay of the Stop check on work handed back to the person (mt#5635).
import { describe, expect, test } from "bun:test";
import type { TranscriptLine } from "../.minsky/hooks/transcript";
import { countLiveLog, liveLogPath, replayChat, replayCodexChat } from "./replay-handed-back-work";
import { parseCodexRolloutRecords, codexChatLines } from "../.minsky/hooks/codex-chat";

const CHAT = "11111111-1111-4111-8111-111111111111";
const A_STEP = "Please open Terminal and run the installer.";
const at = (minute: number): string => new Date(Date.UTC(2026, 11, 29, 21, minute)).toISOString();

const typed = (text: string, minute: number) =>
  ({
    type: "user",
    uuid: `typed-${minute}`,
    timestamp: at(minute),
    origin: { kind: "human" },
    message: { role: "user", content: text },
  }) as TranscriptLine;
const typedMeanwhile = (text: string) =>
  ({
    type: "attachment",
    attachment: {
      type: "queued_command",
      commandMode: "prompt",
      origin: { kind: "human" },
      prompt: text,
    },
  }) as TranscriptLine;
const said = (text: string): TranscriptLine => ({
  type: "assistant",
  message: { role: "assistant", content: [{ type: "text", text }] },
});
const stopped = (minute: number) =>
  ({
    type: "system",
    subtype: "stop_hook_summary",
    timestamp: at(minute),
  }) as TranscriptLine;

const ALL = { since: 0, until: Infinity };

describe("replayChat", () => {
  test("decides every recorded stop on the lines before it", () => {
    const stops = replayChat(
      CHAT,
      [
        typed("Install it.", 0),
        said(A_STEP),
        stopped(1),
        said(`Still waiting. ${A_STEP}`),
        stopped(2),
        typed("Try again.", 3),
        said(A_STEP),
        stopped(4),
        typed("Thanks.", 5),
      ],
      ALL
    );
    expect(stops.map((stop) => [stop.at, stop.outcome, stop.kind])).toEqual([
      [at(1), "hold", "step"],
      [at(2), "held-before", "step"],
      [at(4), "hold", "step"],
    ]);
  });

  test("a stop without text of its own is not judged on an earlier turn's text", () => {
    const stops = replayChat(
      CHAT,
      [typed("Install it.", 0), said(A_STEP), stopped(1), typed("Go on.", 2), stopped(3)],
      ALL
    );
    expect(stops.map((stop) => stop.outcome)).toEqual(["hold", "silent"]);
  });

  test.each([
    ["typed", typed("Go on.", 2)],
    ["typed while the agent worked", typedMeanwhile("Go on.")],
  ])("nor when the earlier turn has no recorded stop: a message %s", (_how, next) => {
    const stops = replayChat(CHAT, [typed("Install it.", 0), said(A_STEP), next, stopped(3)], ALL);
    expect(stops.map((stop) => stop.outcome)).toEqual(["silent"]);
  });

  test("a hold before the range is not listed, and counts for the rest of its stretch", () => {
    const lines = [typed("Install it.", 0), said(A_STEP), stopped(1), said(A_STEP), stopped(9)];
    const stops = replayChat(CHAT, lines, { since: Date.parse(at(5)), until: Infinity });
    expect(stops.map((stop) => [stop.at, stop.outcome])).toEqual([[at(9), "held-before"]]);
  });

  test("a stop after the range is left out", () => {
    const lines = [typed("Install it.", 0), said(A_STEP), stopped(1), said(A_STEP), stopped(9)];
    const stops = replayChat(CHAT, lines, { since: 0, until: Date.parse(at(5)) });
    expect(stops.map((stop) => [stop.at, stop.outcome])).toEqual([[at(1), "hold"]]);
  });
});

describe("replayCodexChat", () => {
  const TS = "2026-12-29T18:22:00.000Z";
  const records = (...items: unknown[]) =>
    parseCodexRolloutRecords(
      [{ type: "session_meta", payload: { id: CHAT, source: "vscode" } }, ...items]
        .map((row) => JSON.stringify(row))
        .join("\n")
    );
  const user = (text: string, id: string) => ({
    type: "response_item",
    timestamp: TS,
    payload: {
      type: "message",
      role: "user",
      id,
      content: [{ type: "input_text", text }],
      internal_chat_message_metadata_passthrough: {
        content_item_metadata: [{ provenance: { type: "user" } }],
      },
    },
  });
  const assistant = (text: string) => ({
    type: "response_item",
    timestamp: TS,
    payload: {
      type: "message",
      role: "assistant",
      phase: "final_answer",
      content: [{ type: "output_text", text }],
    },
  });

  test("holds a Codex closing step once per typed stretch", () => {
    const lines = codexChatLines(
      records(
        user("Install it.", "u1"),
        assistant(A_STEP),
        {
          type: "response_item",
          timestamp: TS,
          payload: {
            type: "message",
            role: "assistant",
            phase: "commentary",
            content: [{ type: "output_text", text: A_STEP }],
          },
        },
        assistant(A_STEP),
        user("Try again.", "u2"),
        assistant(A_STEP)
      )
    );
    const stops = replayCodexChat(CHAT, lines, ALL);
    expect(stops.map((stop) => [stop.outcome, stop.kind])).toEqual([
      ["hold", "step"],
      ["held-before", "step"],
      ["hold", "step"],
    ]);
  });
});

describe("countLiveLog", () => {
  const log = [
    { held: true, matches: [{ family: "step", phrase: "open Terminal" }] },
    { held: false, afterHold: { kind: "step", still: false, typedSince: false } },
    { held: true, matches: [{ family: "step", phrase: "open Terminal" }] },
    { held: true, afterHold: { kind: "step", still: true, typedSince: true } },
    { held: false, suppressionReasons: ["approval"] },
  ];
  const content = `${log.map((record) => JSON.stringify(record)).join("\n")}\n`;
  const counted = { holds: 3, followedUp: 2, still: 1, typedSince: 1 };

  test("reads the log that has a line for every closing message", () => {
    expect(liveLogPath()).toEndWith("/handed-back-work-evaluations.jsonl");
  });

  test("counts the holds, the messages after them, and those that still hand work back", () => {
    expect(countLiveLog(content)).toEqual({ ...counted, unreadable: 0 });
  });

  test("a line cut off by an interrupted write is counted as such, and the rest still counts", () => {
    expect(countLiveLog(`${content}{"held":true,"mat`)).toEqual({ ...counted, unreadable: 1 });
  });
});
