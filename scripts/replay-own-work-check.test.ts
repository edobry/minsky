// Tests for what the replay rebuilds: running work, timers, and task states of the past.
import { describe, expect, test } from "bun:test";
import { Running, World } from "./replay-own-work-check";

const NOW = Date.UTC(2026, 11, 22, 6, 0);
const at = (minutes: number): string => new Date(NOW + minutes * 60_000).toISOString();
const WORKER = "a96988b908a61d5b8";

let useCount = 0;
/** Feeds one tool call and its result to the reconstruction. */
function call(running: Running, name: string, input: object, result: object, minute = 0): void {
  const id = `toolu_${++useCount}`;
  running.read({
    type: "assistant",
    message: { content: [{ type: "tool_use", id, name, input }] },
  });
  running.read({
    type: "user",
    timestamp: at(minute),
    message: {
      content: [{ type: "tool_result", tool_use_id: id, content: JSON.stringify(result) }],
    },
    toolUseResult: { ...result },
  });
}
const notice = (running: Running, minute: number): void =>
  running.read({
    type: "user",
    timestamp: at(minute),
    message: { content: `<task-notification><task-id>${WORKER}</task-id></task-notification>` },
  });
const runningIds = (running: Running): unknown[] =>
  running.at(NOW).background_tasks.map((task) => task["id"]);

describe("running work", () => {
  test("a worker runs from its launch to its notice", () => {
    const running = new Running();
    call(running, "Agent", {}, { status: "async_launched", agentId: WORKER });
    expect(runningIds(running)).toEqual([WORKER]);
    notice(running, 5);
    expect(runningIds(running)).toEqual([]);
  });

  test("a resumed worker keeps running when the notice of its earlier run comes late", () => {
    const running = new Running();
    call(running, "SendMessage", { to: WORKER }, { success: true, message: "Resumed agent" }, 10);
    notice(running, 9);
    expect(runningIds(running)).toEqual([WORKER]);
    notice(running, 20);
    expect(runningIds(running)).toEqual([]);
  });

  test("a stopped command no longer runs", () => {
    const running = new Running();
    call(running, "Bash", { command: "bun run build" }, { backgroundTaskId: "b1" });
    expect(running.at(NOW).background_tasks[0]).toMatchObject({ command: "bun run build" });
    call(running, "TaskStop", {}, { task_id: "b1", message: "Successfully stopped task: b1" });
    expect(runningIds(running)).toEqual([]);
  });
});

test("a one-time timer ends when it fires, a recurring one stays", () => {
  const running = new Running();
  call(running, "CronCreate", {}, { id: "once", nextFireAt: at(5), recurring: false });
  call(running, "CronCreate", {}, { id: "daily", nextFireAt: at(5), recurring: true });
  expect(running.at(NOW).session_crons).toHaveLength(2);
  expect(running.at(NOW + 10 * 60_000).session_crons).toEqual([{ id: "daily" }]);
});

test("a task's state comes from the last change before the stop", () => {
  const world = new World();
  world.tasks.set("mt#1", { id: "mt#1", status: "DONE" });
  world.statusChanges.set("mt#1", [
    { at: NOW, from: "TODO", to: "PLANNING" },
    { at: NOW + 60_000, to: "IN-PROGRESS" },
  ]);
  expect(world.statusAt("mt#1", NOW - 1)).toBe("TODO");
  expect(world.statusAt("mt#1", NOW + 1)).toBe("PLANNING");
  expect(world.statusAt("mt#1", NOW + 60_001)).toBe("IN-PROGRESS");
});
