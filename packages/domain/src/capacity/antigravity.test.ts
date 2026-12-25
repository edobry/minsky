import { describe, expect, test } from "bun:test";
import { antigravityPlan } from "@minsky/domain/capacity/antigravity";

const NOW = Date.parse("2026-12-01T00:00:00Z");
const WEEK = "2026-12-05T01:00:00.000Z";
const SHORT = "2026-12-01T03:00:00.000Z";
const PRIVATE = "private-marker";

function bucket(group: string, window: string, left: number, reset: string) {
  return {
    id: `${group}-${window}`,
    window,
    remaining_fraction: left,
    reset_time: reset,
    description: PRIVATE,
  };
}

const weekly = bucket("gemini", "weekly", 0.5, WEEK);
const five = bucket("gemini", "5h", 0.25, SHORT);
const shared = [bucket("3p", "weekly", 0, WEEK), bucket("3p", "5h", 1, SHORT)];

function payload(buckets: unknown[] = [five, weekly], status = "SUCCESS") {
  const groups = [
    { name: PRIVATE, buckets: shared },
    { name: PRIVATE, buckets },
  ];
  return JSON.stringify({
    status,
    response: PRIVATE,
    command: { name: "usage", data: { groups, description: PRIVATE } },
  });
}

describe("Antigravity plan", () => {
  test("keeps both windows for each group by id in either order, excluding free text", () => {
    const row = antigravityPlan(payload(), true, NOW);

    expect(row.plan).toBe("Google AI Pro");
    expect(row.groups).toEqual([
      {
        models: "Gemini",
        availability: "headroom",
        weekly: { remainingFraction: 0.5, resetsAt: WEEK },
        fiveHour: { remainingFraction: 0.25, resetsAt: SHORT },
      },
      {
        models: "Claude and GPT",
        availability: "exhausted",
        weekly: { remainingFraction: 0, resetsAt: WEEK },
        fiveHour: { remainingFraction: 1, resetsAt: SHORT },
      },
    ]);
    expect(row.how).toContain(WEEK);
    expect(row.how).toContain(SHORT);
    expect(JSON.stringify(row)).not.toContain(PRIVATE);
  });

  test("ignores malformed unrelated entries but counts malformed duplicates", () => {
    const mixed = [weekly, { remaining_fraction: 1 }, null, { id: 42 }, five];
    const healthy = antigravityPlan(payload(mixed), true, NOW);
    const duplicate = antigravityPlan(payload([...mixed, { id: five.id }]), true, NOW);

    expect(healthy.groups).toEqual(antigravityPlan(payload(), true, NOW).groups);
    expect(healthy.availability).toBe("headroom");
    expect(duplicate.groups[0]).toMatchObject({ availability: "unknown", fiveHour: null });
    expect(healthy.groups).toHaveLength(2);
    expect(duplicate.groups.slice(1)).toEqual(healthy.groups.slice(1));
  });

  test("a five-hour zero also rules out headroom, even without a known tier", () => {
    const row = antigravityPlan(payload([{ ...five, remaining_fraction: 0 }, weekly]), false, NOW);

    expect(row.plan).toBeNull();
    expect(row.groups[0]?.availability).toBe("exhausted");
  });

  test("a full allowance without a renewal preserves the fraction but cannot certify headroom", () => {
    const other = [
      bucket("3p", "weekly", 0.75, WEEK),
      { id: "3p-5h", window: "5h", remaining_fraction: 1 },
    ];
    const input = JSON.stringify({
      status: "SUCCESS",
      command: { name: "usage", data: { groups: [{ buckets: other }] } },
    });

    const row = antigravityPlan(input, true, NOW);

    expect(row.groups[1]).toMatchObject({
      availability: "unknown",
      weekly: { remainingFraction: 0.75, resetsAt: WEEK },
      fiveHour: { remainingFraction: 1, resetsAt: null },
    });
    expect(row.availability).toBe("unknown");
    expect(row.how).toContain("100% left, renewal not reported");
  });

  test("missing, ambiguous, expired and malformed limits cannot imply headroom", () => {
    for (const buckets of [
      [weekly],
      [weekly, five, five],
      [weekly, { ...five, window: "weekly" }],
      [weekly, { ...five, remaining_fraction: 1.1 }],
      [weekly, { ...five, remaining_fraction: -0.1 }],
      [weekly, { ...five, remaining_fraction: "0" }],
      [weekly, { ...five, reset_time: new Date(NOW).toISOString() }],
      [weekly, { ...five, reset_time: "2027-02-30T01:02:03Z" }],
      [weekly, { ...five, reset_time: PRIVATE }],
    ]) {
      const row = antigravityPlan(payload(buckets), true, NOW);

      expect(row.groups[0]).toMatchObject({ availability: "unknown", fiveHour: null });
      expect(row.groups[1]?.availability).toBe("exhausted");
      expect(JSON.stringify(row)).not.toContain(PRIVATE);
    }
  });

  test("an absent or failed command retains the record but reports no available quota", () => {
    for (const input of [null, "{", PRIVATE, "{}", payload([weekly, five], "ERROR")]) {
      const row = antigravityPlan(input, true, NOW);

      expect(row.plan).toBe("Google AI Pro");
      expect(row.availability).toBe("unavailable");
      expect(row.groups).toEqual([]);
      expect(row.how).toContain("cannot read");
      expect(JSON.stringify(row)).not.toContain(PRIVATE);
    }
  });
});
