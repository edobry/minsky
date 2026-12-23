import { describe, expect, test } from "bun:test";
import type { PriorityReading } from "@minsky/shared/process-priority";
import { createPriorityWatch } from "./priority-watch";

function reading(commandPriority: number): PriorityReading {
  return {
    state: commandPriority < 31 ? "low" : "normal",
    ownPriority: commandPriority,
    commandPriority,
    normalPriority: 31,
    checkedAt: "2026-12-22T19:20:39.000Z",
  };
}

/** A watch that reads the given answers one after another, and the lines it logged. */
function watchOf(...answers: Array<PriorityReading | undefined>) {
  const warnings: string[] = [];
  const watch = createPriorityWatch({
    read: async () => answers.shift(),
    warn: (line) => warnings.push(line),
  });
  return { watch, warnings };
}

describe("createPriorityWatch", () => {
  test("has no reading before the first check", () => {
    expect(watchOf(reading(20)).watch.current()).toBeUndefined();
  });

  test("keeps the last reading", async () => {
    const { watch } = watchOf(reading(20), reading(31));
    await watch.check();
    expect(watch.current()?.state).toBe("low");
    await watch.check();
    expect(watch.current()?.state).toBe("normal");
  });

  test("warns once for a low priority, not on every check", async () => {
    const { watch, warnings } = watchOf(reading(20), reading(20), reading(20));
    for (let i = 0; i < 3; i++) await watch.check();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("priority 20");
  });

  test("says when it is over, and warns again when it comes back", async () => {
    const { watch, warnings } = watchOf(reading(20), reading(31), reading(20));
    for (let i = 0; i < 3; i++) await watch.check();
    expect(warnings).toHaveLength(3);
    expect(warnings[1]).toContain("normal priority");
  });

  test("a server that starts at normal priority logs nothing", async () => {
    const { watch, warnings } = watchOf(reading(31), reading(31));
    await watch.check();
    await watch.check();
    expect(warnings).toEqual([]);
  });

  test("a check without an answer clears the old reading, so /health never shows a stale one", async () => {
    const { watch, warnings } = watchOf(reading(20), undefined);
    await watch.check();
    await watch.check();
    expect(watch.current()).toBeUndefined();
    expect(warnings).toHaveLength(1);
  });

  test("a missing answer in between does not repeat the warning", async () => {
    const { watch, warnings } = watchOf(reading(20), undefined, reading(20));
    for (let i = 0; i < 3; i++) await watch.check();
    expect(warnings).toHaveLength(1);
  });
});
