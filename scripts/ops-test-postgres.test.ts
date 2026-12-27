import { describe, expect, test } from "bun:test";
import { stopAndExit } from "./ops-test-postgres";

function run(stop: () => void) {
  const events: string[] = [];
  stopAndExit(
    stop,
    130,
    (code) => events.push(`exit ${code}`),
    (message) => events.push(message.trim())
  );
  return events;
}

describe("stopAndExit", () => {
  test("says why a container was not removed, then exits with the signal's code", () => {
    const events = run(() => {
      throw new Error("Could not remove container abc123");
    });

    expect(events).toEqual([
      expect.stringContaining("Could not remove container abc123"),
      "exit 130",
    ]);
  });

  test("prints nothing after a clean stop", () => {
    expect(run(() => {})).toEqual(["exit 130"]);
  });
});
