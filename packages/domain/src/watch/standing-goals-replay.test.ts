/**
 * Counting the looks of a replay and the exit code of a look (mt#6134): a goal that was not read
 * is counted and named, and never ends in the exit code for "all read". All data is made up.
 */
import { describe, expect, test } from "bun:test";
import { decideGoals, type GoalReading, type StandingGoalsLook } from "./standing-goals";
import {
  countLook,
  EXIT_COULD_NOT_LOOK,
  EXIT_GOAL_NOT_READ,
  exitCodeOfLook,
  exitCodeOfReplay,
  newReplayCount,
  unreadGoals,
} from "./standing-goals-replay";

const HOUR = 3_600_000;
const NOW = Date.parse("2026-12-22T16:00:00Z");
const REACTION = 2 * HOUR;
const TOO_LARGE = "900 tasks below it, too many to read in one look";

function goal(id: string, overrides: Partial<GoalReading> = {}): GoalReading {
  return {
    id,
    title: `Task ${id}`,
    status: "IN-PROGRESS",
    chat: "Area supervisor",
    createdMs: NOW - 48 * HOUR,
    steps: [],
    workerRunning: false,
    lastWorkMs: null,
    lastStepClosedMs: NOW - 5 * HOUR,
    chatRunning: true,
    busyStretches: 12,
    explained: new Map(),
    ...overrides,
  };
}

const unread = (id: string): GoalReading => goal(id, { unreadable: TOO_LARGE });
const lookAt = (goals: GoalReading[], nowMs = NOW): StandingGoalsLook =>
  decideGoals({ ok: true, value: goals }, nowMs);
const failed: StandingGoalsLook = { state: "could-not-look", reason: "connection refused" };

describe("the exit code of one look", () => {
  test("every goal read: 0", () => {
    expect(exitCodeOfLook(lookAt([goal("mt#1")]))).toBe(0);
    expect(exitCodeOfLook(lookAt([]))).toBe(0);
  });

  test("the look failed: its own code", () => {
    expect(exitCodeOfLook(failed)).toBe(EXIT_COULD_NOT_LOOK);
  });

  test("one goal was not read: its own code, not 0 and not that of a failed look", () => {
    const look = lookAt([goal("mt#1"), unread("mt#2")]);
    expect(exitCodeOfLook(look)).toBe(EXIT_GOAL_NOT_READ);
    expect(EXIT_GOAL_NOT_READ).not.toBe(0);
    expect(EXIT_GOAL_NOT_READ).not.toBe(EXIT_COULD_NOT_LOOK);
    expect(unreadGoals(look)).toEqual([{ goal: "mt#2", reason: TOO_LARGE }]);
  });
});

describe("counting a replay", () => {
  test("a goal that was not read is counted and named at every look", () => {
    const count = newReplayCount();
    countLook(count, lookAt([goal("mt#1"), unread("mt#2")]), NOW, REACTION);
    countLook(count, lookAt([goal("mt#1"), unread("mt#2")], NOW + HOUR), NOW + HOUR, REACTION);
    expect(count).toMatchObject({ looks: 2, failed: 0 });
    expect(count.unread).toEqual([
      { atMs: NOW, goal: "mt#2", reason: TOO_LARGE },
      {
        atMs: NOW + HOUR,
        goal: "mt#2",
        reason: TOO_LARGE,
      },
    ]);
    expect(exitCodeOfReplay(count)).toBe(EXIT_GOAL_NOT_READ);
  });

  test("a failed look is counted, and its code comes before that of a goal not read", () => {
    const count = newReplayCount();
    countLook(count, failed, NOW, REACTION);
    countLook(count, lookAt([unread("mt#2")], NOW + HOUR), NOW + HOUR, REACTION);
    expect(count).toMatchObject({ looks: 2, failed: 1 });
    expect(exitCodeOfReplay(count)).toBe(EXIT_COULD_NOT_LOOK);
  });

  test("all read: told once per standstill, on the list after the time to react, code 0", () => {
    const count = newReplayCount();
    for (let hour = 0; hour <= 3; hour++) {
      const nowMs = NOW + hour * HOUR;
      countLook(count, lookAt([goal("mt#1")], nowMs), nowMs, REACTION);
    }
    expect(count.told).toEqual([
      { atMs: NOW, goal: "mt#1", state: "no-open-child", sinceMs: NOW - 5 * HOUR },
    ]);
    expect(count.listed).toEqual([{ atMs: NOW + 2 * HOUR, goal: "mt#1" }]);
    expect(count.unread).toEqual([]);
    expect(exitCodeOfReplay(count)).toBe(0);
  });
});
