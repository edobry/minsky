/**
 * Tests for `pickHeadPushedAt` (mt#5447): reading, from a ref's activity
 * entries, when a commit first became what the ref points at.
 *
 * The entries below are the activity list GitHub returned for PR #3974's head
 * ref, newest first, which is the order the endpoint uses.
 */
import { describe, expect, test } from "bun:test";
import { pickHeadPushedAt, type RefActivityEntry } from "./github-pr-review";

const MERGE_HEAD = "7df8b7f0c68601e42c43d5b0750b2f92fa3aa03a";
const PREVIOUS_HEAD = "730af110815a46108e97ccfadd907368b10bf7f3";
const FIRST_COMMIT = "c2c2749400b8a318a7625c9098869691b9e1b4e3";
const ZERO = "0000000000000000000000000000000000000000";

const activities: RefActivityEntry[] = [
  { activity_type: "branch_deletion", after: ZERO, timestamp: "2026-12-19T03:03:56Z" },
  { activity_type: "push", after: MERGE_HEAD, timestamp: "2026-12-19T03:01:14Z" },
  { activity_type: "push", after: PREVIOUS_HEAD, timestamp: "2026-12-18T17:58:50Z" },
  { activity_type: "branch_creation", after: FIRST_COMMIT, timestamp: "2026-12-18T17:46:03Z" },
];

describe("pickHeadPushedAt", () => {
  test("returns the time of the push that set the ref to the sha", () => {
    expect(pickHeadPushedAt(activities, MERGE_HEAD)).toBe("2026-12-19T03:01:14Z");
    expect(pickHeadPushedAt(activities, PREVIOUS_HEAD)).toBe("2026-12-18T17:58:50Z");
  });

  test("counts the branch's creation as the first commit becoming the head", () => {
    expect(pickHeadPushedAt(activities, FIRST_COMMIT)).toBe("2026-12-18T17:46:03Z");
  });

  test("returns undefined when no entry records the sha", () => {
    expect(pickHeadPushedAt(activities, "b".repeat(40))).toBeUndefined();
    expect(pickHeadPushedAt([], MERGE_HEAD)).toBeUndefined();
  });

  test("compares shas without regard to letter case", () => {
    expect(pickHeadPushedAt(activities, MERGE_HEAD.toUpperCase())).toBe("2026-12-19T03:01:14Z");
  });

  test("returns the EARLIEST time when the sha was the head more than once", () => {
    const pushedTwice: RefActivityEntry[] = [
      { activity_type: "force_push", after: PREVIOUS_HEAD, timestamp: "2026-12-19T05:00:00Z" },
      { activity_type: "push", after: MERGE_HEAD, timestamp: "2026-12-19T03:01:14Z" },
      { activity_type: "push", after: PREVIOUS_HEAD, timestamp: "2026-12-18T17:58:50Z" },
    ];
    expect(pickHeadPushedAt(pushedTwice, PREVIOUS_HEAD)).toBe("2026-12-18T17:58:50Z");
  });

  test("ignores a deletion entry and entries with no usable time", () => {
    const odd: RefActivityEntry[] = [
      { activity_type: "branch_deletion", after: MERGE_HEAD, timestamp: "2026-12-19T04:00:00Z" },
      { activity_type: "push", after: MERGE_HEAD, timestamp: null },
      { activity_type: "push", after: MERGE_HEAD, timestamp: "not-a-time" },
      { activity_type: "push", after: null, timestamp: "2026-12-19T03:00:00Z" },
    ];
    expect(pickHeadPushedAt(odd, MERGE_HEAD)).toBeUndefined();
  });
});
