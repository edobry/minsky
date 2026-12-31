import { describe, expect, test } from "bun:test";
import { codexReadings, isRecentRefill, lastRefill, latestReading } from "./codex-refill";
import { parseCodexPage, type CodexPage } from "./codex-observation";
import { WEEK_MINUTES } from "./reset-use";

const minute = 60_000;
const day = 24 * 60 * minute;
const start = Date.parse("2026-12-30T01:35:00Z");
const oldEnd = Date.parse("2027-01-04T23:33:53Z");
const owner = "a".repeat(64);

/** One reading a minute. An unused week ends seven days after each reading, as the client reports. */
function page(used: readonly (number | null)[], binding = owner): CodexPage {
  return parseCodexPage({
    index: 0,
    prior: null,
    references: [],
    records: used.map((usedPercent, i) => {
      const at = start + i * minute;
      if (usedPercent === null)
        return { kind: "unavailable", binding, checkedAt: at, reason: "client" };
      const resetAt = usedPercent >= 50 ? oldEnd : at + 7 * day - 1000;
      return {
        kind: "observed",
        source: "codex-app-server",
        binding,
        checkedAt: at,
        observedAt: at,
        plan: "promax",
        availableResetCredits: 0,
        windows: [{ durationMinutes: WEEK_MINUTES, usedPercent, resetAt }],
      };
    }),
  });
}
const at = (i: number) => start + i * minute;
const refill = (used: readonly (number | null)[]) => lastRefill(codexReadings([page(used)], owner));

describe("a Codex refill", () => {
  test("counts from the first reading of the new week, once five agree", () => {
    expect(refill([100, 100, 0, 0, 0, 0])).toBeUndefined();
    expect(refill([100, 100, 0, 0, 0, 0, 0])).toBe(at(2));
    expect(refill([100, 100, 0, 0, 1, 2, 2, 3])).toBe(at(2));
  });

  test("the alternating readings of Dec 30 give one refill, when they settle", () => {
    const before = [100, 100, 100, 100, 100, 100];
    const alternating = [0, 100, 0, 100, 0, 0, 100, 100];
    const settled = Array.from({ length: 19 }, () => 0);
    expect(refill([...before, ...alternating])).toBeUndefined();
    expect(refill([...before, ...alternating, ...settled])).toBe(at(14));
  });

  test("failed checks between the readings do not hide it", () => {
    expect(refill([100, null, 0, null, 0, 0, null, 0, 0])).toBe(at(2));
  });

  test.each([
    ["ordinary use", [90, 91, 92, 93, 94, 95, 96]],
    ["a small correction of the meter", [60, 60, 57, 57, 57, 57, 57]],
    ["a return to the old week", [100, 0, 0, 0, 0, 0, 100]],
    ["a first reading that is already low", [0, 0, 0, 0, 0, 0]],
    ["no readings", [null, null]],
  ])("%s is not a refill", (_name, used) => {
    expect(refill(used)).toBeUndefined();
  });

  test("is recent for a day", () => {
    expect(isRecentRefill(at(1), at(1))).toBe(true);
    expect(isRecentRefill(at(1), at(1) + day - 1)).toBe(true);
    expect(isRecentRefill(at(1), at(1) + day)).toBe(false);
    expect(isRecentRefill(at(1), at(1) - 1)).toBe(false);
  });

  test("readings of another account do not count", () => {
    const other = page([100, 0, 0, 0, 0, 0], "b".repeat(64));
    expect(codexReadings([other], owner)).toEqual([]);
    expect(latestReading([other], owner)).toBeUndefined();
  });

  test("the latest reading is the newest one that succeeded", () => {
    expect(latestReading([page([100, 100, null])], owner)?.observedAt).toBe(at(1));
  });

  test("an account change starts over", () => {
    const first = page([100, 100], "b".repeat(64));
    const second = page([0, 0, 0, 0, 0, 0]);
    expect(lastRefill(codexReadings([first, second], owner))).toBeUndefined();
  });
});
