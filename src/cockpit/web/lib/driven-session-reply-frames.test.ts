/** What the page makes of the frames of a chat with a process per reply (mt#7117). */
import { describe, expect, test } from "bun:test";
import {
  createInitialDrivenAccumulatorState,
  foldDrivenSessionEvent,
  type DrivenAccumulatorState,
} from "./driven-session-accumulator";

function fold(...frames: Array<Record<string, unknown>>): DrivenAccumulatorState {
  return frames.reduce(foldDrivenSessionEvent, createInitialDrivenAccumulatorState());
}

function texts(state: DrivenAccumulatorState): string[] {
  return state.blocks.map(
    ({ content }) => (content as { content: Array<{ text: string }> }).content[0]?.text ?? ""
  );
}

const ENDED = "minsky_reply_ended";
const ASKED = { type: "minsky_operator_input", text: "do it" };

describe("a reply that ends without a result", () => {
  test("stopped: the chat goes on and the composer opens", () => {
    const state = fold(ASKED, { type: ENDED, how: "stopped" });
    expect(state.interactionState).toBe("awaiting-input");
    expect(["exited", "crashed"]).not.toContain(state.runStatus);
    expect(state.errorMessage).toBeNull();
  });

  test("broken off: it says why, until the next message", () => {
    const error = "Claude ended before its reply was complete.";
    const ended = { type: ENDED, how: "cut-off", error };
    expect(fold(ASKED, ended).errorMessage).toBe(error);
    expect(fold(ASKED, ended).interactionState).toBe("awaiting-input");
    expect(fold(ASKED, ended, ASKED).errorMessage).toBeNull();
  });
});

test("a stop that failed says so, until one works or the reply is done", () => {
  const failed = fold(ASKED, { type: "minsky_stop_failed" });
  expect(failed.errorMessage).toContain("could not be stopped");
  // The reply may run on.
  expect(failed.interactionState).toBe("streaming");
  expect(foldDrivenSessionEvent(failed, { type: ENDED, how: "stopped" }).errorMessage).toBeNull();
  expect(foldDrivenSessionEvent(failed, { type: "result" }).errorMessage).toBeNull();
});

test("a message kept for the next reply, and one not sent, are shown as such", () => {
  const kept = { type: "minsky_input_kept", id: "m1", text: "later" };
  expect(texts(fold(kept))).toEqual(["[Kept, goes out after this reply] later"]);
  // The note is about the future, so it goes when that has come, either way.
  expect(texts(fold(kept, { type: "minsky_input_taken", id: "m1" }))).toEqual([]);
  expect(texts(fold(kept, { type: "minsky_input_taken", id: "m2" }))).toHaveLength(1);
  expect(texts(fold(kept, { type: "minsky_input_refused", id: "m1", text: "later" }))).toEqual([
    "[Not sent] later",
  ]);
  const refused = fold({ type: "minsky_input_refused", text: "never" });
  expect(texts(refused)).toEqual(["[Not sent] never"]);
});
