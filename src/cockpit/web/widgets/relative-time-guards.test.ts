import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { formatTurnTime } from "./ConversationSearchPanel";
import { formatTimestampAgo } from "./ReviewerBotStatus";

// Pins the null / bad-date strings each widget rendered before it switched to
// the shared lib/format helper (mt#5361).
const NOW = Date.parse("2026-06-15T12:00:00Z");
const ago = (ms: number) => new Date(NOW - ms).toISOString();

beforeEach(() => setSystemTime(new Date(NOW)));
afterEach(() => setSystemTime());

describe("ConversationSearchPanel formatTurnTime", () => {
  test("renders empty string for null and unparseable dates", () => {
    expect(formatTurnTime(null)).toBe("");
    expect(formatTurnTime("not-a-date")).toBe("");
  });

  test("renders the shared relative ladder for a valid date", () => {
    expect(formatTurnTime(ago(5 * 60_000 + 500))).toBe("5m ago");
  });
});

describe("ReviewerBotStatus formatTimestampAgo", () => {
  test("renders an em dash for null and 'unknown' for unparseable dates", () => {
    expect(formatTimestampAgo(null)).toBe("—");
    expect(formatTimestampAgo("not-a-date")).toBe("unknown");
  });

  test("renders the shared relative ladder for a valid date", () => {
    expect(formatTimestampAgo(ago(3 * 3_600_000 + 500))).toBe("3h ago");
  });
});
