// Tests for the replay of the Stop check on work handed back to the person (mt#5635).
import { describe, expect, test } from "bun:test";
import type { TranscriptLine } from "../.minsky/hooks/transcript";
import { countLiveLog, replayChat } from "./replay-handed-back-work";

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

  test("a stop outside the range is left out", () => {
    const lines = [typed("Install it.", 0), said(A_STEP), stopped(1), said(A_STEP), stopped(9)];
    const stops = replayChat(CHAT, lines, { since: Date.parse(at(5)), until: Infinity });
    expect(stops.map((stop) => stop.at)).toEqual([at(9)]);
  });
});

test("countLiveLog counts the holds, the messages after them, and those that still ask", () => {
  const log = [
    { held: true, matches: [{ family: "step", phrase: "open Terminal" }] },
    { held: false, afterHold: { kind: "step", still: false } },
    { held: true, matches: [{ family: "step", phrase: "open Terminal" }] },
    { held: false, afterHold: { kind: "step", still: true } },
    { held: true, matches: [{ family: "not-checked", phrase: "I haven't checked" }] },
    { held: false, suppressionReasons: ["approval"] },
  ];
  const content = `${log.map((record) => JSON.stringify(record)).join("\n")}\n`;
  expect(countLiveLog(content)).toEqual({ holds: 3, followedUp: 2, still: 1 });
});
